import { UNKNOWN_DETECTION_MODEL_MESSAGE, detectTextBubble, releaseDetection } from "@/lib/detections/main";
import { makeSiteRuleWithGemini, translateWithGemini, translateTextWithGemini } from "@/lib/gemini/main";
import "@/assets/app.css";
import { releaseOcrEngines, textRecognise } from "@/lib/ocr/main";
import {
  makeSiteRuleWithServer,
  translateWithServer,
} from "@/lib/server/main";
import { diagnosticsFromError } from "@/lib/server/validator";
import { deleteModelAllInfoInCache, hasModelInCache } from "@mlc-ai/web-llm";
import { makeSiteRuleLocal, translateLocal } from "@/lib/webllm";
import { releaseLocalLlmIdle, applyMode } from "@/lib/webllm";
import { ensureGpuState, gpuEnabledFor, refreshGpuState } from "@/lib/gpu-runtime";
import { inpaintImageAuto, inpaintImageQuality } from "@/lib/inpaint/ladder";
import { getCachedSegmentation } from "@/lib/detections/segmentation";
import { checkWebGPUHighPerf, ensureWasmPaths } from "@/lib/hardware";
import { releaseGate } from "@/lib/gate/osd";
import { releaseLama } from "@/lib/inpaint/lama";
import {
  deferDeadlineStart,
  downloadArtifactHF,
  isArtifactCached,
  yieldToMain,
} from "@/lib/utils";
import { DefaultConfig, SUPPORTED_LANG_GROUPS, normalizeDetectionModel, resolveLangGroup } from "@/lib/configs";
import { env } from "@/lib/env";

async function detectBackend(): Promise<"webgpu" | "wasm"> {
  try {
    if ("gpu" in navigator) {
      const adapter = await (navigator.gpu as any).requestAdapter({ powerPreference: "high-performance" });
      if (adapter) return "webgpu";
    }
  } catch {
    // fall through to wasm
  }
  return "wasm";
}

/**
 * WebLLM reply for a mode that needs the local engine while the Translation
 * GPU toggle is off. Fail loud with the switch to flip instead of silently
 * loading 3-6 GB of weights the user explicitly disabled (LMT-028).
 */
const LLM_GPU_DISABLED_MESSAGE =
  "GPU acceleration for Translation is off. Enable Settings → GPU acceleration → Translation, or switch to Gemini / API mode.";

function serverConfig(config: Record<string, any>) {
  return {
    serverHost: config.serverHost,
    serverSchema: config.serverSchema,
    serverModel: config.serverModel,
    useServerApiKey: config.useServerApiKey,
    serverApiKey: config.serverApiKey,
    temperature: config.llmTemperature,
  };
}

/**
 * Failure replies keep the run facts the backend stamped on the error
 * (LMT-032). Without this, a truncated or unparseable answer reached the Debug
 * panel as a bare message, which is the one case where the raw response is the
 * whole diagnosis.
 *
 * Only the run fields are sent: a failed page has no expected/received count,
 * and inventing zeros would read like a validation measurement.
 */
function errorResponse(err: unknown) {
  const run = diagnosticsFromError(err);
  return {
    error: (err as Error).message,
    ...(run ? { diagnostics: run } : {}),
  };
}

/**
 * Per-job execution deadline, owned by the context that actually runs the
 * request (LMT-010).
 *
 * The background service worker cannot cancel a `fetch` living in this
 * document, so it only forwards the budget and keeps a later last-resort guard
 * for the case where this document died. Aborting here is what closes the
 * socket / ends the decode loop while the slot is still held.
 */
function jobDeadline(
  timeoutMs: unknown,
  stage: string,
  /**
   * Start the clock at the job's first inference-lock acquisition, not now:
   * time queued behind other pages' model runs is not this job's work. Only
   * for paths that always pass `signal` into the lock; otherwise it never starts.
   */
  deferred = false,
): { signal?: AbortSignal; start: () => void; dispose: () => void } {
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) {
    return { start: () => {}, dispose: () => {} };
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    timer ??= setTimeout(() => {
      controller.abort(
        new DOMException(
          `Timed out after ${Math.round(timeoutMs / 1000)}s: ${stage}`,
          "AbortError",
        ),
      );
    }, timeoutMs);
  };
  if (deferred) deferDeadlineStart(controller.signal, start);
  else start();
  return {
    signal: controller.signal,
    start,
    dispose: () => clearTimeout(timer),
  };
}

function stageName(type: unknown): string {
  return String(type ?? "JOB").replace(/^OFFSCREEN_/, "");
}

/**
 * Per-stage timing + error accumulator, attached to the DebugEntry as
 * `stages` (observability only — never changes inference).
 *
 * The job internally runs several stages (detect / ocr / translate / inpaint),
 * but a bare `timing` object only survives the SUCCESS return path. When a
 * stage throws, the timing was abandoned and the export showed nothing about
 * where it broke. This tracker records each stage's duration and, on failure,
 * the stage-local error, so a timed-out page still shows how far it got.
 *
 * `detail` is truncated by the writers so the export stays openable.
 */
interface StageRun {
  ms?: number;
  error?: string;
  detail?: Record<string, unknown>;
}

type StageKey = "detect" | "ocr" | "translate" | "inpaint";

function createStageTracker() {
  const stages: Partial<Record<StageKey, StageRun>> = {};
  return {
    stages,
    /** Wraps one stage's promise, recording its duration and any error. */
    async run<T>(key: StageKey, fn: () => Promise<T>): Promise<T> {
      const entry: StageRun = {};
      stages[key] = entry;
      const t0 = performance.now();
      try {
        const result = await fn();
        entry.ms = performance.now() - t0;
        return result;
      } catch (err) {
        entry.ms = performance.now() - t0;
        entry.error = (err as Error)?.message ?? String(err);
        // A failed translate round-trip carries its raw req/resp on the error's
        // diagnostics (LMT-032 / plan §2). Pull it into the stage detail so the
        // export shows the proxy/schema mismatch that caused the throw.
        const run = diagnosticsFromError(err);
        if (run?.rawRequest) {
          entry.detail = { rawRequest: run.rawRequest };
        }
        throw err;
      }
    },
  };
}

/** Truncate a string for storage so the export stays openable (plan §6). */
function trunc(s: string, max = 1000): string {
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max})` : s;
}

/**
 * `fetch` and WebLLM reject with their own generic abort text ("The user
 * aborted a request"), which drops the stage name. When the deadline is what
 * fired, rewrite the error so the user sees the same "Timed out after Ns:
 * STAGE" line the background guard produces.
 *
 * The raw answer and call count a backend already attached (LMT-032) must
 * survive the rewrite, or a timed-out page loses the very facts that explain
 * it.
 */
function timedOutError(
  err: unknown,
  signal: AbortSignal | undefined,
  timeoutMs: unknown,
  stage: string,
): unknown {
  const isAbort = (err as Error | undefined)?.name === "AbortError";
  if (!signal?.aborted || !isAbort) return err;
  if (typeof timeoutMs !== "number") return err;
  const timeout = new DOMException(
    `Timed out after ${Math.round(timeoutMs / 1000)}s: ${stage}`,
    "AbortError",
  );
  const run = (err as { lmtDiagnostics?: unknown }).lmtDiagnostics;
  if (run !== undefined) {
    Object.defineProperty(timeout, "lmtDiagnostics", {
      value: run,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return timeout;
}

/**
 * Answers at the deadline for stages whose work cannot be interrupted.
 *
 * Detection, OCR and inpaint run on ONNX sessions that expose no abort hook,
 * so `jobDeadline`'s signal alone cannot stop them: the promise simply never
 * settles, `sendResponse` is never called, and the content script waits on a
 * reply that will not come (the stalled job also holds its subsystem's tail,
 * so every later run of that same subsystem queues behind it). Racing the work
 * at least turns an unbounded hang into the bounded, visible error the budget
 * was written to produce.
 */
function untilDeadline<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: unknown,
  stage: string,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const settle = (fn: () => void) => {
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () =>
      settle(() =>
        reject(
          new DOMException(
            `Timed out after ${Math.round(Number(timeoutMs) / 1000)}s: ${stage}`,
            "AbortError",
          ),
        ),
      );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort);
    work.then(
      (value) => settle(() => resolve(value)),
      (err) => settle(() => reject(err)),
    );
  });
}

browser.runtime.onMessage.addListener((msg, _, sendResponse) => {
  if (msg.type === "OFFSCREEN_DETECT_BBOX") {
    const { detectionModel, detectionMinConfidence } = msg.config;
    const stage = stageName(msg.type);
    const deadline = jobDeadline(msg.timeoutMs, stage, true); // detectTextBubble always locks with this signal

    const detection = (async () => {
      // The toggles are read here, not only on GPU_STATE_CHANGED: a page
      // translated before the user ever opens Settings must already honour
      // them (LMT-028).
      await ensureGpuState();
      await yieldToMain();
      return detectTextBubble(
        msg.data,
        detectionMinConfidence,
        detectionModel,
        deadline.signal,
      );
    })();

    untilDeadline(detection, deadline.signal, msg.timeoutMs, stage)
      .then((res) => {
        deadline.dispose();
        sendResponse(res);
      })
      .catch((err) =>
        sendResponse(
          errorResponse(
            timedOutError(err, deadline.signal, msg.timeoutMs, stage),
          ),
        ),
      );

    return true;
  }

  if (msg.type === "OFFSCREEN_TRANSLATE_IMAGE") {
    const {
      currentMode,
      targetLang,
      sourceLang,
      geminiKey,
      geminiModel,
      ocrMinConfidence,
      ocrEngine,
      llmModel,
      llmTemperature,
      serverHost,
      serverSchema,
      serverModel,
      useServerApiKey,
      serverApiKey,
      scriptGate,
      gateForce,
    } = msg.config;
    const { src, bboxes, seriesContext, rawText } = msg.data;
    const gateOptions = {
      enabled: scriptGate ?? true,
      force: gateForce ?? false,
    };

    /**
     * The persisted GPU toggles are read once per job: a page translated right
     * after a settings change — or before Settings was ever opened — must
     * agree with what the panel shows (LMT-028).
     */
    const gpuStateReady = ensureGpuState();

    /** WebLLM is only allowed when the Translation GPU toggle is on. */
    const localLlmBlocked = async (): Promise<{ error: string } | null> => {
      await gpuStateReady;
      return gpuEnabledFor("llm") ? null : { error: LLM_GPU_DISABLED_MESSAGE };
    };

    /**
     * Per-job stage tracker: records detect/ocr/translate/inpaint timing and,
     * on failure, the stage-local error, so the DebugEntry `stages` field shows
     * how far a failed page got (plan §2). Attached to BOTH responses below.
     */
    const tracker = createStageTracker();

    /**
     * Runs one translate branch under the forwarded deadline and replies with
     * exactly one response. The signal reaches the backend that owns the
     * request, so the deadline actually closes the socket / interrupts
     * generation instead of only abandoning the promise (LMT-010).
     */
    const runTranslation = (
      stage: string,
      task: (signal?: AbortSignal, start?: () => void) => Promise<unknown>,
      deferred = false,
    ) => {
      const deadline = jobDeadline(msg.timeoutMs, stage, deferred);
      const withStages = (res: Record<string, unknown>) => ({
        ...res,
        stages: { ...tracker.stages },
      });
      task(deadline.signal, deadline.start)
        .then((res) => sendResponse(withStages(res as Record<string, unknown>)))
        .catch((err) =>
          sendResponse(
            withStages(
              errorResponse(
                timedOutError(err, deadline.signal, msg.timeoutMs, stage),
              ) as Record<string, unknown>,
            ),
          ),
        )
        .finally(deadline.dispose);
    };

    if (typeof rawText === "string") {
      if (currentMode === "webgpu") {
        runTranslation(stageName(msg.type), async (signal) => {
          await yieldToMain();
          const blocked = await localLlmBlocked();
          if (blocked) return blocked;
          const tTrans = performance.now();
          const backend = await detectBackend();
          if (backend === "wasm") {
            return {
              error:
                "Local AI requires WebGPU — not available in this context. Check chrome://gpu or switch to Gemini / API mode.",
            };
          }
          const res = await translateLocal(
            [rawText],
            targetLang,
            sourceLang,
            seriesContext,
            llmModel,
            llmTemperature,
            undefined,
            signal,
          );
          return {
            ...res,
            sourceTexts: [rawText],
            gateSkip: [null],
            timing: { translate: performance.now() - tTrans },
            backend,
          };
        });
      } else if (currentMode === "api") {
        runTranslation(stageName(msg.type), async (signal) => {
          await yieldToMain();
          const tTrans = performance.now();
          const res = await translateWithServer(
            [rawText],
            targetLang,
            sourceLang,
            seriesContext,
            serverConfig(msg.config),
            undefined,
            signal,
          );
          return {
            ...res,
            sourceTexts: [rawText],
            gateSkip: [null],
            timing: { translate: performance.now() - tTrans },
          };
        });
      } else {
        runTranslation(stageName(msg.type), async (signal) => {
          await yieldToMain();
          const tTrans = performance.now();
          const res = await translateTextWithGemini(
            rawText,
            geminiKey,
            targetLang,
            sourceLang,
            seriesContext,
            geminiModel,
            llmTemperature,
            undefined,
            signal,
          );
          return {
            ...res,
            sourceTexts: [rawText],
            gateSkip: [null],
            gate: { mode: "off", checked: 0, skipped: 0, unavailable: false },
            timing: { translate: performance.now() - tTrans },
          };
        });
      }
      return true;
    }

    if (currentMode === "webgpu") {
      runTranslation(stageName(msg.type), async (signal, start) => {
        await yieldToMain();
        const blocked = await localLlmBlocked();
        if (blocked) return blocked;
        const ocrOut = await tracker.run("ocr", () =>
          textRecognise(
            src,
            bboxes,
            sourceLang,
            ocrMinConfidence,
            undefined,
            undefined,
            gateOptions,
            ocrEngine,
            signal,
          ),
        );
        start?.(); // OCR ended: guarantee the clock runs for the LLM step even if no lock took the signal
        const ocrResults = ocrOut.results;
        await yieldToMain();
        const backend = await detectBackend();
        if (backend === "wasm") {
          return {
            error:
              "Local AI requires WebGPU — not available in this context. Check chrome://gpu or switch to Gemini / API mode.",
          };
        }
        const res = await tracker.run("translate", () =>
          translateLocal(
            ocrResults.map((r) => (r.gateSkip ? "" : r.text)),
            targetLang,
            sourceLang,
            seriesContext,
            llmModel,
            llmTemperature,
            // Auto-Detect: tell the LLM which script the OCR gate settled on
            // instead of letting it guess the input language (LMT-030).
            ocrOut.gate?.label || undefined,
            signal,
          ),
        );
        return {
          ...res,
          sourceTexts: ocrResults.map((r) => r.text),
          gateSkip: ocrResults.map((r) => r.gateSkip ?? null),
          gate: ocrOut.gate,
          backend,
        };
      }, true);
    } else if (currentMode === "api") {
      runTranslation(stageName(msg.type), async (signal, start) => {
        await yieldToMain();
        const ocrOut = await tracker.run("ocr", () =>
          textRecognise(
            src,
            bboxes,
            sourceLang,
            ocrMinConfidence,
            undefined,
            undefined,
            gateOptions,
            ocrEngine,
            signal,
          ),
        );
        start?.();
        const ocrResults = ocrOut.results;
        await yieldToMain();
        const res = await tracker.run("translate", () =>
          translateWithServer(
            ocrResults.map((r) => (r.gateSkip ? "" : r.text)),
            targetLang,
            sourceLang,
            seriesContext,
            serverConfig(msg.config),
            // Auto-Detect: the prompt names the script the gate settled on
            // instead of omitting the source language entirely (LMT-030).
            ocrOut.gate?.label || undefined,
            signal,
          ),
        );
        return {
          ...res,
          sourceTexts: ocrResults.map((r) => r.text),
          gateSkip: ocrResults.map((r) => r.gateSkip ?? null),
          gate: ocrOut.gate,
        };
      }, true);
    } else {
      runTranslation(stageName(msg.type), async (signal) => {
        await yieldToMain();
        const res = await tracker.run("translate", () =>
          translateWithGemini(
            src,
            bboxes,
            geminiKey,
            targetLang,
            sourceLang,
            seriesContext,
            geminiModel,
            llmTemperature,
            undefined,
            signal,
          ),
        );
        // Match the webgpu/api response contract so content debug + cache
        // never see undefined sourceTexts/gate/timing on the Gemini path
        // (Gemini skips OCR: sourceTexts come from the validator, gate empty).
        return {
          ...res,
          sourceTexts: res.sourceTexts ?? new Array(bboxes.length).fill(""),
          gateSkip: new Array(bboxes.length).fill(null),
          gate: { mode: "off", checked: 0, skipped: 0, unavailable: false },
          backend: await detectBackend(),
        };
      });
    }

    return true;
  }

  if (msg.type === "OFFSCREEN_MAKE_SITE_RULE_AI") {
    const {
      currentMode,
      geminiKey,
      geminiModel,
      llmModel,
      llmTemperature,
      serverHost,
      serverSchema,
      serverModel,
      useServerApiKey,
      serverApiKey,
    } = msg.config;
    const { title, path } = msg.data;

    const deadline = jobDeadline(msg.timeoutMs, stageName(msg.type));
    const run = async (): Promise<unknown> => {
      if (currentMode === "webgpu") {
        await ensureGpuState();
        if (!gpuEnabledFor("llm")) return { error: LLM_GPU_DISABLED_MESSAGE };
        const backend = await detectBackend();
        if (backend === "wasm") {
          return {
            error:
              "Local AI requires WebGPU — not available in this context. Check chrome://gpu or switch to Gemini / API mode.",
          };
        }
        return makeSiteRuleLocal(
          title,
          path,
          llmModel,
          llmTemperature,
          deadline.signal,
        );
      }
      if (currentMode === "api") {
        return makeSiteRuleWithServer(
          title,
          path,
          serverConfig(msg.config),
          deadline.signal,
        );
      }
      return makeSiteRuleWithGemini(
        title,
        path,
        geminiKey,
        geminiModel,
        llmTemperature,
        deadline.signal,
      );
    };

    run()
      .then(sendResponse)
      .catch((err) =>
        sendResponse(
          errorResponse(
            timedOutError(
              err,
              deadline.signal,
              msg.timeoutMs,
              stageName(msg.type),
            ),
          ),
        ),
      )
      .finally(deadline.dispose);

    return true;
  }

  if (msg.type === "OFFSCREEN_INPAINT_IMAGE") {
    const { src, bboxes, method, alwaysInpaint } = msg.data;
    const segmentation = getCachedSegmentation(src);

    // "quality": standalone LaMa-first pass with Fast fallback per region.
    // Anything else normalizes to the Fast ladder (no model rung).
    const stage = stageName(msg.type);
    // Only the LaMa (quality) path takes the inference lock with this signal;
    // the Fast ladder is model-free and keeps an immediate deadline.
    const deadline = jobDeadline(msg.timeoutMs, stage, method === "quality");

    const inpaint = (async () => {
      const opts = { segmentation, alwaysInpaint, signal: deadline.signal };
      // LaMa is the only model on the Quality path; its GPU toggle is read
      // inside `ensureLama()`, but the persisted state must be loaded before
      // that call can resolve it (LMT-028).
      await Promise.all([yieldToMain(), ensureGpuState()]);
      if (method === "quality") {
        // Pre-validate weights BEFORE touching LaMa: a missing/incomplete
        // download must not trigger a silent ~207 MB re-fetch at translate
        // time, and must never surface as an error — run the Fast ladder
        // (Telea rung included) and switch the stored option back to fast.
        let lamaCached = false;
        try {
          lamaCached = await isArtifactCached(
            DefaultConfig.lamaRepo,
            DefaultConfig.lamaModelPath,
          );
        } catch {
          lamaCached = false;
        }
        if (!lamaCached) {
          console.warn(
            "[inpaint] LaMa weights not cached — quality requested without a complete download; running Fast ladder and switching option back to fast.",
          );
          try {
            await storage.setItem("sync:inpaint-method", "fast");
          } catch {}
          deadline.start(); // Fast ladder takes no lock, so nothing else would start the clock
          return inpaintImageAuto(src, bboxes, opts);
        }
      }
      return method === "quality"
        ? inpaintImageQuality(src, bboxes, opts)
        : inpaintImageAuto(src, bboxes, opts);
    })();

    untilDeadline(inpaint, deadline.signal, msg.timeoutMs, stage)
      .then((res) => {
        deadline.dispose();
        sendResponse(res);
      })
      .catch((err) =>
        sendResponse(
          errorResponse(
            timedOutError(err, deadline.signal, msg.timeoutMs, stage),
          ),
        ),
      );

    return true;
  }

  if (msg.type === "OFFSCREEN_DELETE_LLM_CACHE") {
    deleteModelAllInfoInCache(msg.data.modelId)
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ error: err.message }));

    return true;
  }

  if (msg.type === "OFFSCREEN_GPU_STATUS") {
    detectBackend()
      .then((backend) => sendResponse({ backend }))
      .catch(() => sendResponse({ backend: "unknown" }));
    return true;
  }

  if (msg.type === "OFFSCREEN_CHECK_WEBGPU_SUPPORT") {
    ensureWasmPaths();
    checkWebGPUHighPerf()
      .then((supported) => sendResponse({ supported }))
      .catch((err) => sendResponse({ supported: false, error: (err as Error).message }));
    return true;
  }

  if (msg.type === "OFFSCREEN_GPU_STATE_CHANGED") {
    // Provider flip (wasm↔webgpu): adopt the new toggles first, then drop every
    // hardware-bound session so the next inference recreates it with the new
    // provider list instead of reusing a stale one (LMT-028). The local LLM is
    // not ORT: it is only released when its own toggle actually went off, and
    // deferred if a page is mid-translation (LMT-029).
    const task = (async () => {
      await ensureGpuState();
      const before = gpuEnabledFor("llm");
      await refreshGpuState(msg.data);
      await Promise.allSettled([
        releaseDetection(),
        releaseOcrEngines(),
        releaseGate(),
        releaseLama(),
      ]);
      const llmStillOn = gpuEnabledFor("llm");
      if (before && !llmStillOn) await releaseLocalLlmIdle();
      return { success: true };
    })();
    task.then(sendResponse).catch((err) => sendResponse({ success: false, error: (err as Error).message }));
    return true;
  }

  if (msg.type === "OFFSCREEN_MODE_CHANGED") {
    // The mode lives in `sync:current-mode`; switching away from Local has to
    // free 1–3 GB of WebLLM VRAM instead of waiting for the document to die
    // (LMT-029). `applyMode` is a no-op for Gemini ↔ API.
    const mode = (msg.data as { mode?: string } | undefined)?.mode;
    ensureGpuState()
      .then(() => applyMode(mode))
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: (err as Error).message }));
    return true;
  }

  if (msg.type === "OFFSCREEN_PREFETCH_MODEL") {
    const { type, data } = msg.data ?? {};
    const task = (async () => {
      ensureWasmPaths();
      if (type === "inpaint") {
        await downloadArtifactHF(DefaultConfig.lamaRepo, DefaultConfig.lamaModelPath, true);
      } else if (type === "ocr") {
        if (data === "manga-ocr") {
          await Promise.all([
            downloadArtifactHF(DefaultConfig.mangaOcrRepo, "encoder_model.onnx", true),
            downloadArtifactHF(DefaultConfig.mangaOcrRepo, "decoder_model.onnx", true),
            downloadArtifactHF(DefaultConfig.mangaOcrRepo, "vocab.txt", true),
          ]);
        } else if (data === "ppocrv6-manga") {
          await downloadArtifactHF(env.ppocrv6MangaRepo, "ppocr-rec-v6-small-manga.onnx", true);
        } else if (data === "pororo") {
          await Promise.all([
            downloadArtifactHF(env.pororoModelRepo, "brainocr.onnx", true),
            downloadArtifactHF(env.pororoModelRepo, "ocr-opt.txt", true),
          ]);
        } else {
          const raw = data && data !== "paddle" ? String(data) : "";
          const lang = !raw ? "chinese" : (SUPPORTED_LANG_GROUPS as readonly string[]).includes(raw) ? raw : resolveLangGroup(raw).group;
          await downloadArtifactHF(DefaultConfig.ocrRepo, DefaultConfig.ocrModelPath(lang), true);
          await downloadArtifactHF(DefaultConfig.ocrRepo, DefaultConfig.ocrDictPath(lang), true);
        }
      } else if (type === "detection") {
        const detId = normalizeDetectionModel(data);
        if (detId === "comic-bubble") await downloadArtifactHF(DefaultConfig.rtdetrModelRepo, "detector-v4-s_int8.onnx", true);
        else if (detId === "comic-text-detector") await downloadArtifactHF("direct-model-cache", DefaultConfig.comicTextDetectorUrl, true);
        else throw new Error(UNKNOWN_DETECTION_MODEL_MESSAGE(detId));
      }
      return { success: true };
    })();
    task.then(sendResponse).catch((err) => sendResponse({ error: (err as Error).message }));
    return true;
  }

  if (msg.type === "OFFSCREEN_LLM_CACHE_STATUS") {
    const ids: string[] = Array.isArray(msg.data?.modelIds) ? msg.data.modelIds : [];
    const task = (async () => {
      const statuses: Record<string, boolean> = {};
      await Promise.all(
        ids.map(async (id) => {
          try {
            statuses[id] = await hasModelInCache(id);
          } catch {
            statuses[id] = false;
          }
        }),
      );
      return { statuses };
    })();
    task.then(sendResponse).catch((err) => sendResponse({ error: (err as Error).message }));
    return true;
  }

  if (msg.type === "OFFSCREEN_GET_MODEL_STATUSES") {
    // Best-effort: report empty but success so background can fallback to local probes.
    sendResponse({ statuses: {}, downloads: {} });
    return true;
  }

  if (msg.type === "OFFSCREEN_GET_ACTIVE_DOWNLOADS") {
    sendResponse({ downloads: {} });
    return true;
  }
});
