import Overlay from "@/lib/components/Overlay.svelte";
import Sidebar from "@/lib/components/Sidebar.svelte";
import FloatingTrigger from "@/lib/components/FloatingTrigger.svelte";
import { AutoTranslateOrchestrator } from "./auto-translate";
import { initHudGate, setManualHud } from "./hud-gate";
import * as Registry from "./translation-registry";
import { mount, unmount } from "svelte";
import { ShadowRootContentScriptUi, storage } from "#imports";
import { getSiteRule, resolveActiveSiteRule } from "@/lib/adapters";
import { DefaultConfig, normalizeDetectionModel, resolveLangGroup } from "@/lib/configs";
import { logDebugEntry, updateDebugEntry } from "./debug";
import { installTimelineLogger, recordTimeline } from "./timeline-logger";
import { recordProviderUsage } from "./provider-usage";
import {
  createImageObservers,
  imageToBase64,
  repaintWithTranslations,
  inpaintImage,
  drawTranslations,
  exportCanvasToJpeg,
  quickHash,
  resolveImagePageIndex,
  fetchAsImageBitmap,
  inpaintBbox,
  type MangaTargetElement,
} from "./utils";
import { getTargetSource } from "./target-source";
import { maskUntranslated } from "@/lib/server/validator";
import {
  isCleanResult,
  seriesContextFromStored,
} from "@/lib/series-context";
import {
  localHistoryKey,
  syncContextKey,
  updateSeriesContext,
} from "@/lib/series-context-store";
import "@/assets/app.css";

const srcKey = (src: string) =>
  src.startsWith("data:") ? quickHash(src) : src;

/** Dry-run debug mode: fill bubbles with "ABCDE" and skip OCR/translation entirely. */
const DRY_RUN_KEY = "local:debug-dry-run";
const DRY_RUN_PLACEHOLDER = "ABCDE";

/**
 * Copy the run-level diagnostic facts onto a `DebugEntry` (LMT-032).
 *
 * The validator already clips `rawResponse`; passing `undefined` for every
 * absent field keeps the stored entry honest instead of writing zeros that
 * look like measurements.
 */
function runDiagnosticFields(d?: TranslationDiagnostics) {
  return {
    rawResponse: d?.rawResponse,
    llmCalls: d?.llmCalls,
    usage: d?.usage,
    finishReason: d?.finishReason,
    promptChars: d?.promptChars,
    padded: d?.padded,
    truncated: d?.truncated,
  };
}

/**
 * Merge the raw HTTP request/response the backend captured (plan
 * debug-observability) into the translate stage's detail. The offscreen tracker
 * records `ms`/`error`; this folds in the `rawRequest` (present for cloud
 * backends on both success and failure). Secrets are never stored here — the
 * request body is the JSON payload; the Authorization header is not captured.
 */
function mergeTranslateStageDetail(
  translateStage: DebugStageInfo | undefined,
  rawRequest: TranslationDiagnostics["rawRequest"],
): { translate: DebugStageInfo } | Record<string, never> {
  if (!rawRequest) {
    return translateStage ? { translate: translateStage } : {};
  }
  return {
    translate: {
      ...translateStage,
      detail: { ...translateStage?.detail, rawRequest },
    },
  };
}

// Wait until the image has a real layout (loaded + non-zero rendered box).
// Measuring a hidden/not-yet-loaded image freezes the wrapper at 0×0 and
// misplaces the whole overlay on revisit.
//
// The deadline is a real timer, NOT requestAnimationFrame. rAF is suspended
// in a backgrounded/occluded tab, so a loop that only re-checks its budget
// after a rAF callback parks forever there — the pipeline kept the registry
// claim and the queue slot, the pill stayed on "translating", and page after
// page never advanced. A timer fires regardless of frame delivery; the rAF
// tick is only a pacing hint that is raced against it.
async function waitForLaidOutImage(
  img: MangaTargetElement,
  timeoutMs = 3000,
): Promise<boolean> {
  const ready = () => {
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    const rect = img.getBoundingClientRect();
    const inViewport =
      rect.right > 4 &&
      rect.bottom > 4 &&
      rect.left < window.innerWidth - 4 &&
      rect.top < window.innerHeight - 4;
    return (
      document.body.contains(img) &&
      ("complete" in img ? img.complete : true) &&
      naturalW > 0 &&
      naturalH > 0 &&
      rect.width > 0 &&
      rect.height > 0 &&
      (img instanceof HTMLCanvasElement ? inViewport : true)
    );
  };
  if (ready()) return true;

  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (!document.body.contains(img)) return false;
    // Whichever comes first: the next frame, or a short timer. In a visible
    // tab the frame wins and this stays frame-aligned; in a hidden one the
    // timer keeps the deadline reachable instead of hanging on a paused rAF.
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(finish, 100);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        finish();
      });
    });
    if (ready()) return true;
  }
  return ready();
}

async function captureTaintedCanvas(
  canvasEl: HTMLCanvasElement,
): Promise<string | null> {
  try {
    const rect = canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (
      rect.right <= 0 ||
      rect.bottom <= 0 ||
      rect.left >= window.innerWidth ||
      rect.top >= window.innerHeight
    ) {
      return null;
    }

    const floatingHosts = document.querySelectorAll<HTMLElement>(
      "lmt-floating-trigger, lmt-sidebar",
    );
    const prevVisibility: string[] = [];
    floatingHosts.forEach((h, i) => {
      prevVisibility[i] = h.style.visibility;
      h.style.visibility = "hidden";
    });

    await new Promise<void>((r) =>
      requestAnimationFrame(() => requestAnimationFrame(() => r())),
    );

    let res: { dataUrl?: string; error?: string } | undefined;
    try {
      res = await browser.runtime.sendMessage({
        type: "CAPTURE_VISIBLE_TAB",
      });
    } finally {
      floatingHosts.forEach((h, i) => {
        h.style.visibility = prevVisibility[i] || "";
      });
    }

    if (!res?.dataUrl) return null;

    const bitmap = await fetchAsImageBitmap(res.dataUrl);
    try {
      const dpr = window.devicePixelRatio || 1;
      const sx = Math.max(0, Math.round(rect.left * dpr));
      const sy = Math.max(0, Math.round(rect.top * dpr));
      const sw = Math.min(bitmap.width - sx, Math.round(rect.width * dpr));
      const sh = Math.min(bitmap.height - sy, Math.round(rect.height * dpr));
      if (sw <= 0 || sh <= 0) return null;

      const outW = canvasEl.width || Math.round(rect.width);
      const outH = canvasEl.height || Math.round(rect.height);
      const outCanvas = document.createElement("canvas");
      outCanvas.width = outW;
      outCanvas.height = outH;
      const ctx = outCanvas.getContext("2d");
      if (!ctx) return null;

      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
      return outCanvas.toDataURL("image/jpeg", 0.95);
    } finally {
      bitmap.close?.();
    }
  } catch (err) {
    console.warn("LMT: captureTaintedCanvas failed:", err);
    return null;
  }
}

export default defineContentScript({
  matches: ["<all_urls>"],
  cssInjectionMode: "ui",

  async main(ctx) {
    // Start the diagnostic timeline before anything else can transition, so a
    // page that hangs on its first dispatch is still explained by the log.
    void installTimelineLogger();

    // Version stamp so a stale reload is obvious from the extension logging —
    // otherwise yesterday's build looks identical to the new one.
    console.info(
      "[LMT] loaded",
      browser.runtime.getManifest().version_name ?? browser.runtime.getManifest().version,
    );

    // HUD gate: pill/readout/gear only on saved sites, auto+"Every site", or
    // after the popup's "Show translation bar on this page" (see hud-gate.ts).
    ctx.onInvalidated(
      initHudGate(),
    );

    const translatedSrcMap = new Map<string, string>();
    const inpaintedSrcCache = new Map<
      string,
      { url: string; boxesKey: string }
    >(); // inpainted base images, keyed to the exact set of painted boxes
    const debugEntryIdBySrc = new Map<string, string>(); // src → last debug entry id
    const overlays = new Map<
      string,
      { ui: ShadowRootContentScriptUi<any>; wrapper: HTMLElement }
    >();
    let lastDetectMs: number | undefined = undefined;

    /**
     * Tears down the overlay for a src via `ui.remove()`, which fires the
     * mount's onRemove cleanup (restore wrapper, mark idle, clear caches). Used
     * by the pill's "Stop this page" so a running pipeline actually stops
     * rendering — cancelling the queue slot alone left the overlay on screen.
     * Returns true if an overlay existed and was removed.
     */
    function closeOverlayForSrc(rawSrc: string): boolean {
      const originalSrc = translatedSrcMap.get(srcKey(rawSrc)) ?? rawSrc;
      const overlay = overlays.get(originalSrc);
      if (!overlay) return false;
      try {
        overlay.ui.remove(); // triggers onRemove: deletes map entry, restores wrapper
      } catch (err) {
        console.warn("LMT: overlay stop cleanup failed:", err);
        overlays.delete(originalSrc);
      }
      return true;
    }

    // Mount independent sidebar shadow UI
    createShadowRootUi(ctx, {
      name: "lmt-sidebar",
      position: "inline",
      anchor: "body",
      append: "last",
      onMount: (uiContainer) =>
        mount(Sidebar, {
          target: uiContainer,
        }),
      onRemove: (app) => {
        if (app) unmount(app);
      },
    }).then((ui) => {
      ui.mount();
    });

    async function startTranslationPipeline(imgElement: MangaTargetElement) {
      if (!imgElement || !document.body.contains(imgElement)) return;
      const rawSrc = getTargetSource(imgElement, true);
      if (!rawSrc) return;
      const clicked = srcKey(rawSrc);
      const originalSrc = (clicked && translatedSrcMap.get(clicked)) ?? rawSrc;
      if (!originalSrc) return;

      // ── Strict early registry guard (LMT-only, no page-world exposure) ──
      // Key-level lookups: `syncK` is already a derived key, and srcKeyOf
      // hashes, so isPending(syncK) would probe hash(hash(src)) and never
      // match. That left this guard dead and let a second pipeline claim an
      // image already in flight (it stole the <img> out of the live overlay,
      // leaving the first one spinning on "Translating…" forever).
      const syncK = Registry.srcKeyOf(originalSrc);
      if (Registry.isPendingKey(syncK)) return;
      if (Registry.statusOfKey(syncK) === "done" && overlays.has(originalSrc)) {
        const existingDone = overlays.get(originalSrc)!;
        if (document.body.contains(existingDone.wrapper)) {
          existingDone.wrapper.dispatchEvent(
            new CustomEvent("lmt:back-to-refine"),
          );
          return;
        }
        // Overlay was done but wrapper detached — clear stale done so cache-restore can run
        Registry.markIdle(originalSrc);
      }

      // If overlay already exists (idle/refining state), bring it back to refine mode
      if (overlays.has(originalSrc)) {
        const existing = overlays.get(originalSrc)!;

        // A failed page keeps its overlay only to show boxes; a retry starts clean.
        if (
          !document.body.contains(existing.wrapper) ||
          existing.wrapper.getAttribute("data-lmt-mode") === "failed"
        ) {
          existing.ui.remove();
          overlays.delete(originalSrc);
        } else {
          // It is still alive on the page, just bring it back to refine mode
          existing.wrapper.dispatchEvent(
            new CustomEvent("lmt:back-to-refine"),
          );
          return;
        }
      }

      // Don't claim the pipeline while the image has no layout yet (hidden
      // page, not-yet-loaded). Geometry captured now would freeze the wrapper
      // at 0×0. Nothing is claimed yet, so a plain return is safe — the queue
      // releases the slot and rescan retries when the page is visible.
      if (!(await waitForLaidOutImage(imgElement))) return;

      // Claim the pipeline SYNCHRONOUSLY and atomically. The earlier guard
      // above ran before `waitForLaidOutImage`, which awaits up to 3 s, so two
      // dispatches could both get past it; tryMarkPending is the point that
      // actually decides ownership. Losing it means the page is already
      // claimed, and the winner releases it — so return without writing.
      if (!Registry.tryMarkPending(originalSrc)) return;
      recordTimeline("pipeline", "claimed for translation", {
        page: srcKey(originalSrc).slice(0, 20),
        imgsize: imgElement instanceof HTMLCanvasElement
          ? `${imgElement.width}x${imgElement.height}`
          : undefined,
      });

      // Resolve the full cache key and attach it to OUR claim. This used to
      // read the cache-key status and call markIdle(originalSrc) on "pending",
      // which destroyed the other run's bySrc claim (and swept its cache-key
      // claim) while owning neither — so a third dispatch got in and the page
      // was paid for twice. claimCacheKey only writes when the key is free.
      let pendingCacheKey: string | undefined;
      try {
        pendingCacheKey = await Registry.resolveCacheKey(originalSrc);
        if (!Registry.claimCacheKey(originalSrc, pendingCacheKey)) {
          // Another run owns this page's cache key; it also owns the release.
          Registry.markIdle(originalSrc);
          return;
        }
      } catch {
        console.warn("LMT: cache-key resolve failed; continuing without dedupe guard");
      }

      // Yield the main thread immediately so the user's click handler returns
      // and the browser can process the next UI event (e.g. opening the popup
      // via the action icon) before we start blocking the page on heavy work.
      // Without this, a popup mount triggered right after click is queued
      // behind our synchronous canvas.encode + DOM mutations and never paints
      // until the pipeline advances to its first await point.
      await new Promise<void>((r) => setTimeout(r, 0));

      // Use base64 when offscreen fetch would fail:
      //   - blob: URLs are page-scoped - offscreen cannot fetch them
      //   - cross-origin images may lack CORS headers - offscreen fetch is blocked
      // imageToBase64 runs in the content script (page context) so both cases succeed.
      // Same-origin https images use the raw URL to avoid JPEG re-encode and the
      // MaxPool ceil() shape error it causes in PaddleOCR.
      // Falls back to background proxy fetch with Referer header rewriting when canvas is tainted.
      let src = originalSrc;
      if (!originalSrc.startsWith("data:")) {
        const dataUrl = imageToBase64(imgElement);
        if (dataUrl) {
          src = dataUrl;
        } else if (imgElement instanceof HTMLCanvasElement) {
          const captured = await captureTaintedCanvas(imgElement);
          if (captured) {
            src = captured;
          } else {
            Registry.markIdle(originalSrc);
            return;
          }
        } else {
          try {
            const res = await browser.runtime.sendMessage({
              type: "PROXY_IMAGE",
              data: { url: originalSrc, referer: window.location.href },
            });
            if (res?.dataUrl) {
              src = res.dataUrl;
            }
          } catch (err) {
            console.warn("LMT: Background image proxy failed:", err);
          }
        }
      }

        // One implementation of page identity, shared with the registry's
        // in-flight claim, so the cache and the guard agree on "this page".
        const translationKey = () => Registry.resolveCacheKey(originalSrc);

        const rect = imgElement.getBoundingClientRect();
        const naturalW = "naturalWidth" in imgElement ? imgElement.naturalWidth : imgElement.width;
        const naturalH = "naturalHeight" in imgElement ? imgElement.naturalHeight : imgElement.height;
        const scaleX = rect.width / (naturalW || 1);
        const scaleY = rect.height / (naturalH || 1);

        // Slider readers recycle ONE <img> element and only change its src, so
        // a second pipeline can start while the previous page's overlay still
        // wraps that same element. Wrapping it again steals the live image out
        // of the running overlay, and that overlay's cleanup steals it back —
        // which is why a painted page disappeared after two or three slides.
        // Close the stale overlay first: onRemove unwraps the image and
        // releases the registry claim it was holding.
        const recycled = imgElement.parentElement;
        if (recycled?.dataset.lmtWrapper === "1") {
          for (const [staleSrc, entry] of overlays) {
            if (entry.wrapper !== recycled) continue;
            console.warn(
              "LMT: reader recycled the image element; closing the previous overlay for",
              staleSrc.slice(0, 120),
            );
            try {
              entry.ui.remove();
            } catch (err) {
              console.warn("LMT: stale overlay cleanup failed:", err);
              overlays.delete(staleSrc);
            }
            break;
          }
        }

        const wrapper = document.createElement("div");
        wrapper.dataset.lmtWrapper = "1";
        wrapper.style.cssText = `position:relative;display:inline-block;width:${rect.width}px;height:${rect.height}px;`;
        imgElement.insertAdjacentElement("beforebegin", wrapper);
        wrapper.appendChild(imgElement);

        const { styleObserver, domObserver, sizeObserver } =
          createImageObservers(originalSrc, wrapper);

        // Yield once more before mounting the Overlay Svelte component. The
        // overlay runs several synchronous $effects on mount (cache lookup,
        // reading-direction read, etc.) and the page main thread is otherwise
        // starved from running the popup's mount handler.
        await new Promise<void>((r) => setTimeout(r, 0));

        createShadowRootUi(ctx, {
          name: "lmt-overlay",
          position: "inline",
          anchor: wrapper,
          append: "last",

          onMount: (uiContainer) =>
            mount(Overlay, {
              target: uiContainer,
              props: {
                wrapper,
                targetImageRect: rect,
                scaleX,
                scaleY,
                originalSrc,
                rawImageUrl: src,
                isCached: () => isPageCached(imgElement),

                getTranslationCache: async () => {
                  // A dry run replaces translations with "ABCDE" and must not
                  // show or reinforce cached real text, so ignore the cache.
                  if (await storage.getItem<boolean>(DRY_RUN_KEY)) return;
                  const cacheKey = await translationKey();
                  let cache = await storage.getItem<PageCache>(cacheKey);
                  if (!cache) {
                    // Same page under a key this build no longer produces
                    // (older formats carried an ordinal page index). Copy it
                    // forward once so paid-for text is reachable again.
                    const legacy = await Registry.findLegacyPageCache(originalSrc);
                    if (legacy) {
                      cache = legacy;
                      await storage
                        .setItem<PageCache>(cacheKey, legacy)
                        .catch((err) =>
                          console.warn("LMT: cache adoption failed:", err),
                        );
                      console.log(
                        "LMT: adopted a page cache left under an older key",
                      );
                    }
                  }
                  if (!cache) return;
                  // cleanedSrc is this very page already inpainted. Painting
                  // over the raw src instead made every cache restore pay for a
                  // full LaMa run, which is what a scroll-back felt like a
                  // re-translation.
                  let cleanedSrc = cache.cleanedSrc;
                  let translatedSrc: string;
                  if (cleanedSrc) {
                    translatedSrc = await drawTranslations(
                      cleanedSrc,
                      cache.bboxes,
                      cache.translations,
                    );
                  } else {
                    // Repainted without a saved inpainted base. Save the
                    // inpaint result so the next visit skips LaMa entirely.
                    const repainted = await repaintWithTranslations(
                      src,
                      cache.bboxes,
                      cache.translations,
                    );
                    translatedSrc = repainted.url;
                    cleanedSrc = repainted.cleanedUrl;
                    try {
                      await storage.setItem<PageCache>(cacheKey, {
                        ...cache,
                        cleanedSrc,
                      });
                    } catch (err) {
                      console.warn("LMT: cache write failed:", err);
                    }
                  }
                  translatedSrcMap.set(srcKey(translatedSrc), originalSrc);
                  return {
                    bboxes: cache.bboxes,
                    translatedSrc,
                    translations: cache.translations,
                    sourceTexts: cache.sourceTexts,
                    cleanedSrc,
                  };
                },

                requestBubbleDetection: async () => {
                  const tStart = performance.now();
                  const detModel = normalizeDetectionModel(
                    (await storage.getItem<string>("sync:detection-model")) ?? DefaultConfig.detectionModels[0].id,
                  );
                  recordTimeline("detect", "request sent", {
                    page: srcKey(originalSrc).slice(0, 20),
                    model: detModel,
                  });
                  const res = await browser.runtime.sendMessage({
                    type: "DETECT_BBOX",
                    data: src,
                    config: {
                      detectionModel: detModel,
                      detectionMinConfidence: await storage.getItem<number>(
                        "sync:detection-min-confidence",
                      ),
                    },
                  });
                  lastDetectMs = performance.now() - tStart;
                  recordTimeline("detect", "response", {
                    ms: Math.round(lastDetectMs),
                    boxes: Array.isArray(res?.bboxes) ? res.bboxes.length : 0,
                    error: res?.error,
                  });
                  return res;
                },

                requestTextTranslation: async (
                  bboxes: Bbox[],
                  isManuallySorted: boolean,
                  opts?: {
                    gateForce?: boolean;
                    transient?: boolean;
                    rawText?: string;
                  },
                ) => {
                  const t0 = performance.now();
                  const { seriesName, chapterId, pageIndex } =
                    await getSiteRule();
                  const resolvedPage = resolveImagePageIndex(
                    imgElement,
                    originalSrc,
                    pageIndex,
                  );

                  // ── Batch all config storage reads into one round-trip ──
                  // Sequential `storage.getItem` calls each pay the SW hop cost
                  // and serialize behind popup reads. Reading them in bulk
                  // removes 13 sequential async hops from the hot path.
                  const cfgItems = await storage.getItems([
                    syncContextKey(seriesName),
                    localHistoryKey(seriesName),
                    "sync:current-mode",
                    "sync:source-lang",
                    "sync:target-lang",
                    "local:active-device",
                    "sync:ocr-min-confidence",
                    "sync:detection-min-confidence",
                    "sync:llm-temperature",
                    "local:server-schema",
                    "sync:gemini-model",
                    "sync:detection-model",
                    "sync:llm-model",
                    "local:server-model",
                  ]);
                  const cfg = Object.fromEntries(
                    cfgItems.map((i) => [i.key, i.value]),
                  );

                  const seriesContext = seriesContextFromStored(
                    cfg[syncContextKey(seriesName)],
                    cfg[localHistoryKey(seriesName)],
                    seriesName,
                  );

                  // Continuity is computed here, outside the update path, so a
                  // dirty page (which must not append history) still advances
                  // the stored position instead of forcing a reset next time.
                  const isContinuous =
                    seriesContext.lastChapterId === chapterId &&
                    seriesContext.lastPageIndex !== null &&
                    resolvedPage === seriesContext.lastPageIndex + 1;

                  const curMode =
                    (cfg["sync:current-mode"] as string | undefined) ??
                    DefaultConfig.currentMode;
                  const srcLang =
                    (cfg["sync:source-lang"] as string | undefined) ??
                    DefaultConfig.sourceLang;
                  const tgtLang =
                    (cfg["sync:target-lang"] as string | undefined) ??
                    DefaultConfig.targetLang;
                  const debugCtx = {
                    version: (browser.runtime.getManifest() as any).version_name || browser.runtime.getManifest().version,
                    device: (cfg["local:active-device"] as string | undefined) ?? undefined,
                    langGroup: resolveLangGroup(srcLang).group,
                    ocrMinConfidence: (cfg["sync:ocr-min-confidence"] as number | undefined) ?? DefaultConfig.ocrMinConfidence,
                    detectionMinConfidence: (cfg["sync:detection-min-confidence"] as number | undefined) ?? DefaultConfig.detectionMinConfidence,
                    temperature: (cfg["sync:llm-temperature"] as number | undefined) ?? DefaultConfig.llmTemperature,
                    serverSchema: (cfg["local:server-schema"] as string | undefined) ?? DefaultConfig.serverSchema,
                    geminiModel: (cfg["sync:gemini-model"] as string | undefined) ?? DefaultConfig.geminiModels[4].id,
                    ocrModel: DefaultConfig.ocrModelPath(
                      resolveLangGroup(srcLang).group,
                    ),
                    detectionModel: normalizeDetectionModel(
                      (cfg["sync:detection-model"] as string | undefined) ?? DefaultConfig.detectionModels[0].id,
                    ),
                    llmModel: (cfg["sync:llm-model"] as string | undefined) ?? undefined,
                    serverModel: (cfg["local:server-model"] as string | undefined) ?? undefined,
                  };

                  // ── Batch the remaining runtime keys for the message payload ──
                  const runtimeItems = await storage.getItems([
                    "local:gemini-key",
                    "sync:gemini-model",
                    "sync:ocr-min-confidence",
                    "sync:ocr-engine",
                    "sync:llm-model",
                    "sync:llm-temperature",
                    "local:server-host",
                    "local:server-schema",
                    "local:server-model",
                    "local:use-server-api-key",
                    "local:server-api-key",
                    "sync:script-gate",
                    DRY_RUN_KEY,
                  ]);
                  const runtime = Object.fromEntries(
                    runtimeItems.map((i) => [i.key, i.value]),
                  );

                  recordTimeline("translate", "request sent", {
                    page: srcKey(originalSrc).slice(0, 20),
                    mode: curMode,
                    boxes: bboxes.length,
                  });

                  // Dry run: a real raw-text retranslate still hits the model so
                  // the editor stays usable; only the automatic page pipeline is
                  // stubbed.
                  const dryRun = !opts?.rawText && !!runtime[DRY_RUN_KEY];

                  const resp: any = dryRun
                    ? {
                        translations: bboxes.map(() => DRY_RUN_PLACEHOLDER),
                        sourceTexts: bboxes.map(() => ""),
                        gateSkip: bboxes.map(() => null),
                        gate: { mode: "off", checked: 0, skipped: 0, unavailable: false },
                        timing: { translate: 0 },
                      }
                    : await browser.runtime.sendMessage({
                    type: "TRANSLATE_IMAGE",
                    data: {
                      src: src,
                      bboxes,
                      seriesContext,
                      rawText: opts?.rawText,
                    },
                    config: {
                      currentMode: curMode,
                      targetLang: tgtLang,
                      sourceLang: srcLang,
                      geminiKey: runtime["local:gemini-key"] as string | undefined,
                      geminiModel: runtime["sync:gemini-model"] as string | undefined,
                      ocrMinConfidence: runtime["sync:ocr-min-confidence"] as number | undefined,
                      ocrEngine:
                        (runtime["sync:ocr-engine"] as string | undefined) ??
                        DefaultConfig.ocrEngine,
                      llmModel: runtime["sync:llm-model"] as string | undefined,
                      llmTemperature: runtime["sync:llm-temperature"] as number | undefined,
                      serverHost: runtime["local:server-host"] as string | undefined,
                      serverSchema: runtime["local:server-schema"] as string | undefined,
                      serverModel: runtime["local:server-model"] as string | undefined,
                      useServerApiKey: runtime["local:use-server-api-key"] as boolean | undefined,
                      serverApiKey: runtime["local:server-api-key"] as string | undefined,
                      scriptGate:
                        (runtime["sync:script-gate"] as boolean | undefined) ??
                        DefaultConfig.scriptGate,
                      gateForce: opts?.gateForce ?? false,
                    },
                  });

                  const duration = performance.now() - t0;

                  recordTimeline("translate", "response", {
                    page: srcKey(originalSrc).slice(0, 20),
                    ms: Math.round(duration),
                    error: resp?.error ? String(resp.error).slice(0, 120) : undefined,
                    translations: Array.isArray(resp?.translations)
                      ? resp.translations.length
                      : 0,
                    usage: resp?.diagnostics?.usage,
                    calls: resp?.diagnostics?.llmCalls,
                  });

                  // Dry-run stubs carry no provider diagnostics, so passing them
                  // would book the placeholder page against the real provider's
                  // usage counters.
                  void recordProviderUsage(
                    curMode,
                    dryRun ? undefined : resp?.diagnostics,
                    curMode === "gemini" ? debugCtx.geminiModel : debugCtx.serverModel,
                  ).catch((err) =>
                    console.warn("LMT: usage counter write failed:", err),
                  );

                  if (resp?.error) {
                    if (!opts?.transient) {

                      // Fire-and-forget debug log so a slow storage write never
                      // blocks the next pipeline stage or the popup from opening.
                      logDebugEntry({
                        id: crypto.randomUUID(),
                        timestamp: Date.now(),
                        success: false,
                        mode: curMode,
                        version: debugCtx.version,
                        device: debugCtx.device,
                        sourceLang: srcLang,
                        targetLang: tgtLang,
                        langGroup: debugCtx.langGroup,
                        langGroupFallback: resolveLangGroup(srcLang).fellBack,
                        bboxCount: bboxes.length,
                        timing: {
                          total: duration,
                          detect: lastDetectMs,
                          ocr: resp.stages?.ocr?.ms,
                          translate: resp.stages?.translate?.ms,
                        },

                        ocrMinConfidence: debugCtx.ocrMinConfidence,
                        detectionMinConfidence: debugCtx.detectionMinConfidence,
                        temperature: debugCtx.temperature,
                        serverSchema: debugCtx.serverSchema,
                        geminiModel:

                          curMode === "gemini" ? debugCtx.geminiModel : undefined,
                        models: {

                          detection: debugCtx.detectionModel,
                          ocr: debugCtx.ocrModel,

                          llm: curMode === "webgpu" ? debugCtx.llmModel : undefined,
                          server: curMode === "api" ? debugCtx.serverModel : undefined,
                        },
                        // A failed page is where the raw answer matters most
                        // (truncated JSON, wrong shape) — the backend stamps
                        // these onto the error and the offscreen relay forwards
                        // them (LMT-032).
                        ...runDiagnosticFields(resp.diagnostics),
                        // Per-stage timing + errors from the offscreen tracker,
                        // so a failed page names the stage that broke (plan §2).
                        // Fold the raw req/resp the backend captured into the
                        // translate stage detail (API/Gemini only; Local has none).
                        ...(resp.stages || resp.diagnostics?.rawRequest
                          ? {
                              stages: {
                                ...resp.stages,
                                ...mergeTranslateStageDetail(
                                  resp.stages?.translate,
                                  resp.diagnostics?.rawRequest,
                                ),
                              },
                            }
                          : {}),
                        error: resp.error,
                      })

                        .then((entryId) => debugEntryIdBySrc.set(src, entryId))
                        .catch((err) => console.warn("LMT: debug-log write failed:", err));
                    }
                    return resp;
                  }

                  const { translations, context, sourceTexts, gateSkip, gate, diagnostics } =
                    resp;
                  // Echoed boxes keep the original pixels: masking them to ""
                  // means the renderer neither inpaints nor paints them.
                  const visibleTranslations = maskUntranslated(
                    translations,
                    diagnostics?.untranslated,
                  );
                  const timing = {
                    total: duration,
                    detect: lastDetectMs,
                    // Offscreen now reports stage times in `stages`; `timing` is
                    // what the Debug panel line ("OCR: …s Translate: …s") reads.
                    ocr: resp?.timing?.ocr ?? resp?.stages?.ocr?.ms,
                    translate: resp?.timing?.translate ?? resp?.stages?.translate?.ms,
                  };
                  const backend = resp?.backend;

                  if (!opts?.transient) {
                    // Fire-and-forget: success debug log, page cache, and series
                    // context updates. None of these need to block the popup.
                    const successEntryPromise = logDebugEntry({
                      id: crypto.randomUUID(),
                      timestamp: Date.now(),
                      success: true,
                      mode: dryRun ? "dry-run" : curMode,
                      version: debugCtx.version,
                      device: debugCtx.device,
                      backend: curMode === "webgpu" ? backend : undefined,
                      gate: gate
                        ? {
                            mode: gate.mode,
                            checked: gate.checked,
                            skipped: gate.skipped,
                            group: gate.group,
                            unavailable: gate.unavailable,
                            label: gate.label,
                            groupSource: gate.groupSource,
                          }
                        : undefined,
                      sourceLang: srcLang,
                      targetLang: tgtLang,
                      // Prefer the gate's resolved pack: `debugCtx.langGroup` is
                      // the pre-OCR `resolveLangGroup` guess, so under
                      // Auto-Detect it says "latin" even when the gate picked
                      // chinese (LMT-030).
                      langGroup: gate?.group ?? debugCtx.langGroup,
                      // Was `langGroup` a silent assumption rather than a
                      // resolved pack? The gate's own source is authoritative;
                      // otherwise fall back to what the config resolver says.
                      langGroupFallback: gate?.groupSource
                        ? gate.groupSource === "fallback"
                        : resolveLangGroup(srcLang).fellBack,
                      bboxCount: bboxes.length,
                      sourceTexts,
                      translations,
                      untranslated: diagnostics?.untranslated,
                      ...runDiagnosticFields(diagnostics),
                    timing,
                    // Per-stage detail from the offscreen tracker, merged with
                    // the raw req/resp the backend captured (plan §2).
                    ...(resp.stages || diagnostics?.rawRequest
                      ? {
                          stages: {
                            ...resp.stages,
                            ...mergeTranslateStageDetail(
                              resp.stages?.translate,
                              diagnostics?.rawRequest,
                            ),
                          },
                        }
                      : {}),
                    ocrMinConfidence: debugCtx.ocrMinConfidence,
                    detectionMinConfidence: debugCtx.detectionMinConfidence,
                    temperature: debugCtx.temperature,
                    serverSchema: debugCtx.serverSchema,
                    geminiModel:
                      curMode === "gemini" ? debugCtx.geminiModel : undefined,
                    models: {
                      detection: debugCtx.detectionModel,
                      // The pack actually loaded: `debugCtx.ocrModel` is the
                      // pre-OCR guess, which under Auto-Detect always says latin
                      // (LMT-030).
                      ocr: gate?.group
                        ? DefaultConfig.ocrModelPath(gate.group)
                        : debugCtx.ocrModel,
                      llm: curMode === "webgpu" ? debugCtx.llmModel : undefined,
                      server: curMode === "api" ? debugCtx.serverModel : undefined,
                    },
                  })
                    .then((entryId) => {
                      debugEntryIdBySrc.set(src, entryId);
                    })
                    .catch((err) => console.warn("LMT: debug-log write failed:", err));

                  // The page cache records what the model actually answered
                  // for these pixels, echoed boxes blanked. Writing it whenever
                  // a page got a response is what keeps a refresh from paying
                  // for the same request again; only the *series context* stays
                  // gated, because that is the part an echoed page can poison
                  // for the next chapter (LMT-026). A dry-run page is never
                  // cached: "ABCDE" is a placeholder, not an answer.
                  if (!dryRun) {
                  const cacheKey = await translationKey();
                  try {
                    await storage.setItem<PageCache>(cacheKey, {
                      bboxes,
                      // Persist the paintable set so a cache hit cannot
                      // resurrect an echoed source line.
                      translations: visibleTranslations,
                      sourceTexts,
                    });
                  } catch (err) {
                    console.warn("LMT: page-cache persist failed:", err);
                  }
                  // Awaited on purpose: renderTranslations re-reads this key
                  // to merge in `cleanedSrc`. Left floating, that read often
                  // found nothing, so the inpainted page was never persisted
                  // and every later visit re-ran LaMa instead of only
                  // drawing text.

                  if (isCleanResult(diagnostics)) {
                    updateSeriesContext(
                      seriesName,
                      chapterId,
                      resolvedPage,
                      // Never feed an echoed source line into the next prompt.
                      visibleTranslations,
                      context,
                      { resetHistory: !isContinuous, diagnostics },
                    ).catch((err) => console.warn("LMT: series-context update failed:", err));
                  } else {
                    console.warn(
                      `LMT: ${diagnostics?.untranslated?.length ?? 0} untranslated box(es) on ${
                        seriesName ? `"${seriesName}" ` : ""
                      }page ${resolvedPage}; painted as far as the model answered, series context not updated.`,
                    );
                  }
                  }
                  }

                  return { translations: visibleTranslations, sourceTexts, context, gateSkip, gate, diagnostics };
                },

                // Re-render translations on top of the (cached) inpainted base.
                // Used by the edit panel: Apply → repaint with edited text + persist cache.
                renderTranslations: async (
                  translations: Translations,
                  bboxes: Bbox[],
                ) => {
                  // Only regions we actually paint get inpainted: a gate-skipped
                  // or empty region keeps its original text untouched (erasing
                  // without painting was a latent defect for failed OCR too).
                  const paintable = bboxes.filter((_, i) => translations[i]);
                  const boxesKey = JSON.stringify(
                    paintable.map((b) => [
                      Math.round(b.x1),
                      Math.round(b.y1),
                      Math.round(b.x2),
                      Math.round(b.y2),
                    ]),
                  );
                  let cached = inpaintedSrcCache.get(src);
                  let inpaintMethod:
                    | "fast"
                    | "quality"
                    | "fallback"
                    | undefined;
                  let inpaintMs: number | undefined;
                  if (!cached || cached.boxesKey !== boxesKey) {
                    const tInpaint = performance.now();
                    const res = await inpaintImage(src, paintable);
                    inpaintMs = performance.now() - tInpaint;
                    cached = { url: res.url, boxesKey };
                    inpaintedSrcCache.set(src, cached);
                    inpaintMethod = res.method;

                    if (res.regions) {
                      // Bind by the record's own index, not by array position:
                      // `index` is the contract the ladder guarantees against
                      // the bbox array it was handed (`paintable`).
                      res.regions.forEach((r) => {
                        const target = paintable[r.index];
                        if (r.method === "declined" && target) {
                          target.inpaintDeclined = true;
                        }
                      });
                    }

                    const inpaintStats = res.regions
                      ? {
                          fill: res.regions.filter(
                            (r) => r.method === "fill",
                          ).length,
                          denoise: res.regions.filter(
                            (r) => r.method === "denoise",
                          ).length,
                          lama: res.regions.filter(
                            (r) => r.method === "lama",
                          ).length,
                          telea: res.regions.filter(
                            (r) => r.method === "telea",
                          ).length,
                          rectTelea: res.regions.filter(
                            (r) => r.method === "rect-telea",
                          ).length,
                          declined: res.regions.filter(
                            (r) => r.method === "declined",
                          ).length,
                          skipped: res.regions.filter(
                            (r) => r.method === "skipped",
                          ).length,
                        }
                      : undefined;

                    // Attach inpainting details to the translate debug entry (same src).
                    const debugId = debugEntryIdBySrc.get(src);
                    if (debugId) {
                      // A size skip carries an explanatory note in lamaError; it is
                      // not a model failure, so it must not mask (or fake) one.
                      const inpaintLamaError = res.regions
                        ?.filter((r) => r.lamaStage !== "skipped-size")
                        .map((r) => r.lamaError)
                        .find((e): e is string => !!e);
                      // Only the Quality path stamps lamaStage, so a Fast run logs none.
                      const lamaStages = res.regions?.some((r) => r.lamaStage)
                        ? {
                            painted: res.regions.filter(
                              (r) => r.lamaStage === "painted",
                            ).length,
                            skippedSize: res.regions.filter(
                              (r) => r.lamaStage === "skipped-size",
                            ).length,
                            failed: res.regions.filter(
                              (r) => r.lamaStage === "failed",
                            ).length,
                            notAttempted: res.regions.filter(
                              (r) => r.lamaStage === "not-attempted",
                            ).length,
                          }
                        : undefined;
                      await updateDebugEntry(debugId, {
                        inpaintMethod,
                        inpaintStats,
                        inpaintError: res.error,
                        inpaintLamaError,
                        lamaStages,
                        timing: { inpaint: inpaintMs },
                      });
                    }
                  }

                  // Paint step: the last thing before the translated image
                  // reaches the overlay. A failure or hang here is invisible to
                  // every other log — Gemini returned, translate answered, but
                  // nothing ever renders. Record it explicitly.
                  recordTimeline("render", "paint start", {
                    page: srcKey(originalSrc).slice(0, 20),
                    boxes: bboxes.length,
                  });
                  let translatedSrc: string;
                  try {
                    translatedSrc = await drawTranslations(
                      cached.url,
                      bboxes,
                      translations,
                    );
                  } catch (err) {
                    recordTimeline("render", "paint FAILED", {
                      page: srcKey(originalSrc).slice(0, 20),
                      err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
                    });
                    throw err;
                  }
                  recordTimeline("render", "paint done", {
                    page: srcKey(originalSrc).slice(0, 20),
                    hasUrl: !!translatedSrc,
                  });
                  translatedSrcMap.set(srcKey(translatedSrc), originalSrc);

                  // Persist edited translations and bboxes so cache re-open shows
                  // them — but never for a dry-run page: its "ABCDE" is a
                  // placeholder, so persisting would poison a later real run.
                  // The flag is re-read here because this callback runs after the
                  // translate request and may not share its closure.
                  if (!(await storage.getItem<boolean>(DRY_RUN_KEY))) {
                  const cacheKey = await translationKey();
                  const cache = await storage.getItem<PageCache>(cacheKey);
                  // Written even when the read came back empty: `cleanedSrc` is
                  // the only record of the inpainted base, and without it the
                  // next visit must run LaMa over this page again.
                  await storage.setItem<PageCache>(cacheKey, {
                    ...cache,
                    bboxes,
                    translations,
                    sourceTexts: cache?.sourceTexts,
                    cleanedSrc: cached?.url,
                  });
                  }

                  return translatedSrc;
                },

                getCleanedSrc: async (currentBboxes?: Bbox[]) => {
                  let cached = inpaintedSrcCache.get(src);
                  if (cached?.url) return cached.url;
                  const boxes = currentBboxes ?? [];
                  const res = await inpaintImage(src, boxes);
                  cached = { url: res.url, boxesKey: "" };
                  inpaintedSrcCache.set(src, cached);
                  return res.url;
                },

                applyInpaintPatches: async (
                  baseCleanedSrc: string,
                  addedPatches: Bbox[],
                  removedPatches: Bbox[],
                ) => {
                  const bitmap = await fetchAsImageBitmap(baseCleanedSrc);
                  const canvas = document.createElement("canvas");
                  canvas.width = bitmap.width;
                  canvas.height = bitmap.height;
                  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
                  ctx.drawImage(bitmap, 0, 0);
                  bitmap.close();

                  // 1. Restore raw pixels for removed areas
                  if (removedPatches.length > 0) {
                    const rawBitmap = await fetchAsImageBitmap(src);
                    for (const p of removedPatches) {
                      const x = Math.max(0, Math.round(p.x1));
                      const y = Math.max(0, Math.round(p.y1));
                      const w = Math.min(canvas.width - x, Math.round(p.x2 - p.x1));
                      const h = Math.min(canvas.height - y, Math.round(p.y2 - p.y1));
                      if (w > 0 && h > 0) {
                        ctx.drawImage(rawBitmap, x, y, w, h, x, y, w, h);
                      }
                    }
                    rawBitmap.close();
                  }

                  let currentDataUrl = canvas.toDataURL("image/png");

                  // 2. Inpaint added areas
                  if (addedPatches.length > 0) {
                    try {
                      const res = await inpaintImage(currentDataUrl, addedPatches);
                      currentDataUrl = res.url;
                    } catch (err) {
                      console.warn("LMT: Patch inpaint via offscreen failed, using local fallback", err);
                      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                      for (const p of addedPatches) inpaintBbox(imgData, p);
                      ctx.putImageData(imgData, 0, 0);
                      currentDataUrl = canvas.toDataURL("image/png");
                    }
                  }

                  // Update cache
                  inpaintedSrcCache.set(src, { url: currentDataUrl, boxesKey: "" });
                  return currentDataUrl;
                },

                exportCanvasToJpeg,

                onBackToRefine: () => {
                  inpaintedSrcCache.delete(src);
                },

                onClose: () => overlays.get(originalSrc)?.ui?.remove(),
              },
            }),

          onRemove: (app) => {
            if (app) unmount(app);

            overlays.delete(originalSrc);
            inpaintedSrcCache.delete(src); // Clear inpainted cache when overlay closes
            for (const [key, value] of translatedSrcMap) {
              if (value === originalSrc) translatedSrcMap.delete(key);
            }
            // LMT-only registry: idle so pill/queue can retrigger after close/error
            // Use pendingCacheKey if known, else just bySrc
            try {
              Registry.markIdle(originalSrc, pendingCacheKey);
            } catch {
              Registry.markIdle(originalSrc);
            }

            document.dispatchEvent(new CustomEvent("lmt:mode-change"));

            styleObserver.disconnect();
            domObserver.disconnect();
            sizeObserver.disconnect();

            if (wrapper.contains(imgElement)) wrapper.replaceWith(imgElement);
            else wrapper.remove();
          },
        }).then((ui) => {
          overlays.set(originalSrc, { ui, wrapper });
          wrapper.addEventListener("lmt:page-error", (e) => {
            const message =
              (e as CustomEvent<{ message?: string }>).detail?.message ?? "Failed";
            autoTranslator.markPageFailed(imgElement as MangaTargetElement, message);
          });
          ui.mount();
          recordTimeline("pipeline", "overlay mounted", {
            page: srcKey(originalSrc).slice(0, 20),
          });

          styleObserver.observe(imgElement, {
            attributes: true,
            attributeFilter: ["style"],
          });
          domObserver.observe(wrapper.parentElement ?? document.body, {
            childList: true,
            subtree: true,
          });
        }).catch((err: unknown) => {
          recordTimeline("pipeline", "overlay setup FAILED", {
            page: srcKey(originalSrc).slice(0, 20),
            err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          });
          // The pipeline claimed the registry at markPending above and the
          // queue holds a slot until it sees done/idle. If the UI never mounts
          // there is no Overlay to emit either, so release it here or the
          // queue stops dispatching pages for the rest of the tab's life.
          console.error("LMT: overlay setup failed:", err);
          const partial = overlays.get(originalSrc);
          if (partial) {
            try {
              // onRemove unwraps the image and marks idle itself.
              partial.ui.remove();
              return;
            } catch (cleanupErr) {
              console.warn("LMT: partial overlay cleanup failed:", cleanupErr);
              overlays.delete(originalSrc);
            }
          }
          styleObserver.disconnect();
          domObserver.disconnect();
          sizeObserver.disconnect();
          if (wrapper.contains(imgElement)) wrapper.replaceWith(imgElement);
          else if (wrapper.isConnected) wrapper.remove();
          try {
            Registry.markIdle(originalSrc, pendingCacheKey);
          } catch {
            Registry.markIdle(originalSrc);
          }
        });
    }

    /**
     * Cheap async check: does this image already have a finished translation in
     * storage? The queue uses it to restore cached pages immediately instead of
     * making them wait for a concurrency slot behind full live work.
     */
    async function isPageCached(img: MangaTargetElement): Promise<boolean> {
      // Dry run replaces translations with "ABCDE" and must not treat cached
      // real text as a hit, matching getTranslationCache.
      if (await storage.getItem<boolean>(DRY_RUN_KEY)) return false;
      const rawSrc = getTargetSource(img, true);
      if (!rawSrc) return false;
      const clicked = srcKey(rawSrc);
      const originalSrc = (clicked && translatedSrcMap.get(clicked)) ?? rawSrc;
      // Size probe, not a read: a page record holds multi-MB image data URLs.
      // Probe both the bare key (how WXT stores "local:x") and the prefixed form.
      const cacheKey = await Registry.resolveCacheKey(originalSrc);
      const bytes = await browser.storage.local.getBytesInUse([
        cacheKey.replace(/^local:/, ""),
        cacheKey,
      ]);
      return bytes > 0;
    }

    // ── Auto-Translate Engine (owns the unified queue) ────────────────────
    // Created before the pill so manual clicks enqueue through the same
    // limiter: slider cap when auto is ON, absolute 3 when OFF.
    const autoTranslator = new AutoTranslateOrchestrator();
    autoTranslator.init(startTranslationPipeline, isPageCached);
    ctx.onInvalidated(() => autoTranslator.destroy());

    // ── Floating Hover Trigger ──────────────────────────────────────────
    // Indirect hover mapping (descendant / beneath-cursor) is gated on the
    // active rule's reader container so episode cards and nav chrome on list
    // pages never summon the pill.
    const pillRule = await resolveActiveSiteRule();

    // Stop every queued/running page. Finished pages keep their translation;
    // only in-progress overlays are closed so nothing keeps rendering.
    const stopAllPages = () => {
      autoTranslator.stopAll();
      for (const [originalSrc, o] of Array.from(overlays)) {
        if (o.wrapper.getAttribute("data-lmt-mode") !== "results") {
          closeOverlayForSrc(originalSrc);
        }
      }
    };
    // Restart = stop the wedged run, then re-enqueue every page not yet done.
    const restartAllPages = () => {
      stopAllPages();
      autoTranslator.restartAll();
    };

    // A failed overlay stays in the DOM to show its boxes; "Fix boxes" asks it
    // to re-run detection. Same lookup the other pill props use.
    const failedOverlayFor = (img: MangaTargetElement) => {
      const raw = getTargetSource(img, true);
      const o = overlays.get(translatedSrcMap.get(srcKey(raw)) ?? raw);
      return o?.wrapper.getAttribute("data-lmt-mode") === "failed" ? o : undefined;
    };

    createShadowRootUi(ctx, {
      name: "lmt-floating-trigger",
      position: "inline",
      anchor: "body",
      append: "last",
      onMount: (uiContainer) =>
        mount(FloatingTrigger, {
          target: uiContainer,
          props: {
            onTranslate: (img: MangaTargetElement) => {
              autoTranslator.enqueueManual(img);
            },
            onStopPage: (img: MangaTargetElement) => {
              // Close the overlay first so a running pipeline stops rendering.
              const raw = getTargetSource(img, true);
              if (raw) closeOverlayForSrc(raw);
              // Then cancel queued/active and keep the page stopped.
              autoTranslator.stopPage(img);
            },
            getPageState: (img: MangaTargetElement) => autoTranslator.pageState(img),
            getPageError: (img: MangaTargetElement) => autoTranslator.pageError(img),
            canFixBoxes: (img: MangaTargetElement) => !!failedOverlayFor(img),
            onFixBoxes: (img: MangaTargetElement) => {
              const o = failedOverlayFor(img);
              if (!o) return;
              autoTranslator.clearPageFailed(img);
              o.wrapper.dispatchEvent(new CustomEvent("lmt:fix-boxes"));
            },
            onRestartPage: (img: MangaTargetElement) => {
              autoTranslator.restart(img);
            },
            onStopAll: stopAllPages,
            onRestartAll: restartAllPages,
            getOverlayMode: (img: MangaTargetElement) => {
              const raw = getTargetSource(img, true);
              const originalSrc = translatedSrcMap.get(srcKey(raw)) ?? raw;
              const overlay = overlays.get(originalSrc);
              if (!overlay) return "idle";
              const mode = overlay.wrapper.getAttribute("data-lmt-mode");
              if (mode === "results") return "translated";
              if (mode === "loading") return "translating";
              return "idle";
            },
            getOverlayProgress: (img: MangaTargetElement) => {
              const raw = getTargetSource(img, true);
              const originalSrc = translatedSrcMap.get(srcKey(raw)) ?? raw;
              const overlay = overlays.get(originalSrc);
              return (
                overlay?.wrapper.getAttribute("data-lmt-progress") ??
                "Translating…"
              );
            },
            isSameSource: (img: MangaTargetElement, src: string) => {
              const raw = getTargetSource(img, true);
              const originalSrc = translatedSrcMap.get(srcKey(raw)) ?? raw;
              return originalSrc === src || raw === src;
            },
            readerContainerSelector: pillRule.containerSelector ?? null,
            pillPosition: pillRule.pillPosition,
          },
        }),
      onRemove: (app) => {
        if (app) unmount(app);
      },
    }).then((ui) => {
      ui.mount();
    });

    browser.runtime.onMessage.addListener(async (msg, _, sendResponse) => {
      // Test Regex from popup settings to show live result
      if (msg.type === "TEST_REGEX_RULE") {
        getSiteRule([msg.data.rule]).then((result) =>
          sendResponse({
            context: result,
            raw: { title: document.title, path: window.location.pathname },
          }),
        );

        return true;
      }
      // Per-tab manual HUD toggle from the popup toolbar. The bar always shows
      // now, so this is a no-op — kept so the popup control still works and
      // the message contract is unchanged.
      if (msg.type === "LMT_SET_MANUAL_HUD") {
        setManualHud(Boolean(msg.value));
        sendResponse({ ok: true });
      }
    });
  },
});
