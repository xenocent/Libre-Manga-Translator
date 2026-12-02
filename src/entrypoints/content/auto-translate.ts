import { resolveActiveSiteRule, type SiteRule } from "@/lib/adapters";
import { DefaultConfig } from "@/lib/configs";
import { storage } from "#imports";
import * as Registry from "./translation-registry";
import { queryScopedTargets } from "./auto-translate-targets";
import { getTargetSource } from "./target-source";
import { dlog, shortKey } from "@/lib/debug/timeline";
import type { MangaTargetElement } from "@/lib/canvas";
import {
  allowsHost,
  AUTO_DOMAINS_KEY,
  AUTO_SCOPE_KEY,
  looksLikeReaderPage,
  type AutoScopeState,
} from "./auto-translate-scope";

export type TranslateFn = (img: MangaTargetElement) => Promise<void>;

export const MANUAL_CONCURRENCY = 3;

/**
 * Hard ceiling on how long one dispatch may hold its slot.
 *
 * Every other release path is event-driven: the overlay emits done or idle,
 * or the task rejects. If none of those ever arrives — a pipeline parked in a
 * layout wait, an overlay that never mounted, a promise that resolved after
 * the slot key changed — the slot is held for the life of the tab and, at a
 * concurrency of 1, the rest of the chapter never starts. This timer is the
 * backstop for exactly that, and it fires ONCE: it frees the slot and lets
 * the ordinary rescan retry the page. It is deliberately not a retry loop.
 *
 * The budget is the worst honest case for one page: local translate (480 s)
 * plus a quality inpaint (300 s) plus detection and slack.
 */
export const SLOT_MAX_MS = 15 * 60_000;

/**
 * Auto-translate state on `<html data-lmt-auto>`, readable from DevTools or a
 * page script. Content-script console output is invisible to page tooling, so
 * "why is nothing translating here?" had no answer without this.
 */
function markAutoState(state: string): void {
  const entry = `${state} @${Math.round(performance.now() / 1000)}s`;
  // Keep the last few, newest first: a later scan must not hide how it started.
  const prev = (document.documentElement.dataset.lmtAuto ?? "").split(" | ").filter(Boolean);
  document.documentElement.dataset.lmtAuto = [entry, ...prev].slice(0, 6).join(" | ");
}

export class AutoTranslateQueue {
  private queue: { img: MangaTargetElement; fn: TranslateFn; key: string; cached?: boolean }[] = [];
  // Slots are held for the full pipeline lifetime and released on the
  // registry `lmt:translation-status` done/idle events — NOT when
  // translateFn settles (it resolves right after overlay mount, long
  // before detect/translate/inpaint finish).
  private inFlight = new Set<string>();
  private activeTargets = new WeakSet<MangaTargetElement>();
  private inFlightTargets = new Map<string, MangaTargetElement>();
  /** Per-slot watchdog, so no dispatch can hold a slot forever. */
  private slotTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private concurrency = 1;
  private seenKeys = new Set<string>();
  private lastTranslateFn: TranslateFn | null = null;
  private statusListener: ((e: Event) => void) | null = null;
  /** Set by the orchestrator; when present it reports whether a page is already in the cache. */
  private isPageCached: ((img: MangaTargetElement) => Promise<boolean>) | null = null;

  constructor() {
    this.statusListener = (e: Event) => {
      const detail = (e as CustomEvent<{ src?: string; status?: string }>)
        .detail;
      if (!detail || !detail.src) return;
      if (detail.status !== "done" && detail.status !== "idle") return;
      const k = Registry.srcKeyOf(detail.src);
      if (detail.status === "idle") {
        // Failure/close/error → allow retry via pill or rescan.
        // Must run even when the slot was already released on `done`:
        // done keeps seenKeys (anti-requeue while overlay is open), and the
        // close path fires idle after inFlight was deleted — without this,
        // the pill's second click is silently dropped by seenKeys forever.
        this.seenKeys.delete(k);
      }
      if (!this.inFlight.has(k)) return;
      this.inFlight.delete(k);
      this.clearSlotTimer(k);
      this.releaseTarget(k);
      // done → keep seenKeys so finished pages never requeue.
      if (this.lastTranslateFn) this.drain(this.lastTranslateFn);
    };
    document.addEventListener("lmt:translation-status", this.statusListener);
  }

  private releaseTarget(k: string) {
    this.clearSlotTimer(k);
    const target = this.inFlightTargets.get(k);
    if (!target) return;
    this.inFlightTargets.delete(k);
    this.activeTargets.delete(target);
  }

  private clearSlotTimer(k: string) {
    const timer = this.slotTimers.get(k);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.slotTimers.delete(k);
  }

  /**
   * Arm the backstop for one dispatch. Firing means the page produced no
   * terminal signal at all, so free the slot exactly once and let the reader's
   * rescan re-dispatch it. `markIdle` is what makes that retry possible —
   * without it the registry would keep the page claimed and the guard would
   * drop the rescan.
   */
  private armSlotTimer(k: string, src: string) {
    this.clearSlotTimer(k);
    const timer = setTimeout(() => {
      this.slotTimers.delete(k);
      if (!this.inFlight.has(k)) return;
      dlog("queue", "slot watchdog fired", {
        page: shortKey(k),
        afterMs: SLOT_MAX_MS,
      });
      this.inFlight.delete(k);
      this.releaseTarget(k);
      this.seenKeys.delete(k);
      Registry.markIdle(src);
      if (this.lastTranslateFn) this.drain(this.lastTranslateFn);
      this.publish();
    }, SLOT_MAX_MS);
    // A held Node timer must not keep a test process (or a worker) alive.
    (timer as { unref?: () => void }).unref?.();
    this.slotTimers.set(k, timer);
  }

  destroy() {
    if (this.statusListener) {
      document.removeEventListener(
        "lmt:translation-status",
        this.statusListener,
      );
      this.statusListener = null;
    }
    for (const timer of this.slotTimers.values()) clearTimeout(timer);
    this.slotTimers.clear();
  }

  setConcurrency(n: number) {
    const clamped = Math.min(10, Math.max(1, Math.trunc(n) || 1));
    if (clamped === this.concurrency) return;
    this.concurrency = clamped;
    if (this.lastTranslateFn && this.inFlight.size < this.concurrency && this.queue.length > 0) {
      this.drain(this.lastTranslateFn);
    }
  }

  getConcurrency() {
    return this.concurrency;
  }

  /** The orchestrator supplies the pipeline's cache lookup so cached pages can bypass the cap. */
  setIsPageCached(fn: (img: MangaTargetElement) => Promise<boolean>) {
    this.isPageCached = fn;
  }

  evict(img: MangaTargetElement) {
    const src = getTargetSource(img, true);
    if (!src) return;
    const k = Registry.srcKeyOf(src);
    this.seenKeys.delete(k);
    const wasInFlight = this.inFlight.delete(k);
    if (wasInFlight) this.releaseTarget(k);
    if (wasInFlight && this.lastTranslateFn) {
      this.drain(this.lastTranslateFn);
    } else {
      this.publish();
    }
  }

  private stopped = new WeakSet<MangaTargetElement>();
  // Pages whose detect/translate failed: same semantics as `stopped` (auto
  // paths skip them) but stateOf reports "failed" + the message for the pill.
  private failed = new WeakMap<MangaTargetElement, string>();

  markFailed(img: MangaTargetElement, message: string) {
    this.failed.set(img, message);
    this.publish();
  }

  clearFailed(img: MangaTargetElement) {
    this.failed.delete(img);
    this.publish();
  }

  failureOf(img: MangaTargetElement): string | undefined {
    return this.failed.get(img);
  }

  enqueue(
    img: MangaTargetElement,
    translateFn: (img: MangaTargetElement) => Promise<void>,
  ) {
    const src = getTargetSource(img, true);
    if (!src) return;
    // A page the user stopped stays stopped until they start it (auto rescans,
    // observer and restartAll all come through here).
    if (this.stopped.has(img) || this.failed.has(img)) return;
    const k = Registry.srcKeyOf(src);
    if (
      // Key-level guards: `k` is already derived, and srcKeyOf hashes, so the
      // src-taking guards would probe hash(hash(src)) and never match. That
      // made this "strict block" inert.
      Registry.isPendingKey(k) ||
      this.inFlight.has(k) ||
      Registry.statusOfKey(k) === "done" ||
      this.seenKeys.has(k) ||
      this.queue.some((e) => e.img === img)
    )
      return;
    this.seenKeys.add(k);
    const entry: (typeof this.queue)[number] = { img, fn: translateFn, key: k };
    this.queue.push(entry);
    this.lastTranslateFn = translateFn;
    // Enqueue stays sync; the cache probe is async, so resolve it in the
    // background and flag + re-drain when it lands.
    if (this.isPageCached) {
      void this.isPageCached(img)
        .then((cached) => {
          // Only still-queued entries upgrade; a cancelled/re-dispatched one
          // must not resurrect itself from a stale probe.
          if (cached && this.queue.includes(entry)) {
            entry.cached = true;
            if (this.lastTranslateFn) this.drain(this.lastTranslateFn);
          }
        })
        .catch(() => {});
    }
    dlog("queue", "enqueue", {
      page: shortKey(k),
      queued: this.queue.length,
      active: this.inFlight.size,
    });
    this.drain(translateFn);
  }

  /** Powers the queue readout beside the settings gear. */
  private publish() {
    Registry.setQueueCounts(this.inFlight.size, this.queue.length);
  }
  /**
   * The key the dispatched page ended up with. The pipeline re-reads the
   * target's source at claim time, so a recycled <img> or a redrawn canvas can
   * legitimately land on a different page than the one enqueued. When that
   * happened, move the slot (and its watchdog) onto the live key so the
   * terminal registry event releases it instead of missing a stale entry.
   */
  private slotKeyAfterMount(enqueuedKey: string, img: MangaTargetElement): string {
    if (!document.body.contains(img)) return enqueuedKey;
    const src = getTargetSource(img, false);
    if (!src) return enqueuedKey;
    const live = Registry.srcKeyOf(src);
    if (live === enqueuedKey || !this.inFlight.has(enqueuedKey)) return live;
    this.inFlight.delete(enqueuedKey);
    this.inFlight.add(live);
    this.seenKeys.delete(enqueuedKey);
    this.seenKeys.add(live);
    const timer = this.slotTimers.get(enqueuedKey);
    if (timer !== undefined) {
      this.slotTimers.delete(enqueuedKey);
      this.slotTimers.set(live, timer);
    }
    this.inFlightTargets.delete(enqueuedKey);
    this.inFlightTargets.set(live, img);
    dlog("queue", "slot rekeyed after mount", {
      was: shortKey(enqueuedKey),
      now: shortKey(live),
    });
    return live;
  }

  /**
   * Viewport-first: the queued page closest to the middle of the screen goes
   * next. FIFO made a fast scroll to page 15 wait behind pages 1–14, so the page
   * being read was the last to translate. Cached restores outrank live pages,
   * and when no live slot is free (liveSlot=false) only cached entries compete —
   * they restore locally and hold no concurrency slot.
   */
  private pickNext(liveSlot: boolean): number {
    let best = -1;
    let bestRank = 2;
    let bestDist = Infinity;
    const mid = window.innerHeight / 2;
    this.queue.forEach((item, i) => {
      if (this.activeTargets.has(item.img)) return;
      if (!liveSlot && !item.cached) return;
      const r = item.img.getBoundingClientRect();
      const dist = Math.abs((r.top + r.bottom) / 2 - mid);
      // Cached restores jump the line (rank 0) ahead of live pages.
      const rank = item.cached ? 0 : 1;
      if (rank < bestRank || (rank === bestRank && dist < bestDist)) {
        bestRank = rank;
        bestDist = dist;
        best = i;
      }
    });
    return best;
  }

  private drain(translateFn: (img: MangaTargetElement) => Promise<void>) {
    while (this.queue.length > 0) {
      // Cached pages restore locally (<1s), so they bypass the live concurrency
      // cap instead of waiting behind full detection+LLM+inpaint dispatches.
      const liveSlot = this.inFlight.size < this.concurrency;
      const nextIndex = this.pickNext(liveSlot);
      if (nextIndex < 0) break;
      const [entry] = this.queue.splice(nextIndex, 1);
      const targetImg = entry.img;
      const src = getTargetSource(targetImg, true);
      if (!src || !document.body.contains(targetImg)) {
        // Skip detached images without consuming a slot
        dlog("queue", "skip: detached or sourceless", {
          page: shortKey(entry.key),
          inDom: !!src,
        });
        this.seenKeys.delete(entry.key);
        continue;
      }
      // Strict registry guard at drain time as well (covers race between enqueue and drain)
      const k = Registry.srcKeyOf(src);
      if (k !== entry.key) {
        dlog("queue", "skip: source key changed", {
          was: shortKey(entry.key),
          now: shortKey(k),
        });
        this.seenKeys.delete(entry.key);
        if (this.seenKeys.has(k)) continue;
        this.seenKeys.add(k);
        entry.key = k;
      }
      if (Registry.isPendingKey(k) || this.inFlight.has(k)) {
        dlog("queue", "skip: already claimed", {
          page: shortKey(k),
          pending: Registry.isPendingKey(k),
          inFlight: this.inFlight.has(k),
        });
        this.seenKeys.delete(k);
        continue;
      }
      if (Registry.statusOfKey(k) === "done") {
        dlog("queue", "skip: already done", { page: shortKey(k) });
        this.seenKeys.delete(k);
        continue;
      }

      this.inFlight.add(k);
      this.activeTargets.add(targetImg);
      this.inFlightTargets.set(k, targetImg);
      this.armSlotTimer(k, src);
      dlog("queue", "dispatch", {
        page: shortKey(k),
        active: this.inFlight.size,
        queued: this.queue.length,
        concurrency: this.concurrency,
      });
      // Fire-and-forget: translateFn sets up its own overlay and async
      // flow. Failure or done signals through the registry event above.
      //
      // The pipeline may claim a DIFFERENT key than the one recorded here: a
      // slider reader recycles one <img> and only swaps its src, and a redrawn
      // canvas re-snapshots to a new URL. Both sides would then name different
      // pages, the done/idle event would never match this slot, and the
      // watchdog would be the only thing ever to free it. Re-derive the key
      // once the mount has settled and migrate the slot onto it.
      translateFn(targetImg)
        .then(() => {
          const live = this.slotKeyAfterMount(k, targetImg);
          const pending = Registry.isPendingKey(live);
          const done = Registry.statusOfKey(live) === "done";
          if (pending || done) return; // terminal event will release it
          this.inFlight.delete(live);
          this.releaseTarget(live);
          this.seenKeys.delete(live);
          Registry.markIdle(src);
          if (this.lastTranslateFn) this.drain(this.lastTranslateFn);
        })
        .catch((err) => {
          console.warn("LMT: auto-translate task failed:", err);
          dlog("queue", "task rejected", {
            page: shortKey(k),
            err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          });
          this.inFlight.delete(k);
          this.releaseTarget(k);
          this.seenKeys.delete(k);
          Registry.markIdle(src);
          if (this.lastTranslateFn) this.drain(this.lastTranslateFn);
        });
    }
    this.publish();
  }

  clear() {
    for (const entry of this.queue) {
      this.seenKeys.delete(entry.key);
    }
    this.queue = [];
    this.publish();
  }

  get length() {
    return this.queue.length;
  }

  get activeCount() {
    return this.inFlight.size;
  }

  /**
   * Drops all pending entries and force-releases every in-flight slot, marking
   * each affected page idle in the registry. Used by the pill's "Stop all" —
   * after this nothing is running and every page can be restarted cleanly.
   */
  cancelAll(): void {
    for (const entry of this.queue) {
      this.seenKeys.delete(entry.key);
    }
    this.queue = [];
    // Release in-flight slots and mark those pages idle so the registry stops
    // reporting them as pending. `getTargetSource` may return null for a page
    // whose element detached mid-run; skip those (the 15-minute slot watchdog
    // is their backstop).
    for (const k of Array.from(this.inFlight)) {
      const target = this.inFlightTargets.get(k);
      if (target) {
        const src = getTargetSource(target, true);
        if (src) Registry.markIdle(src);
      }
      this.inFlight.delete(k);
      this.releaseTarget(k);
    }
    for (const timer of this.slotTimers.values()) clearTimeout(timer);
    this.slotTimers.clear();
    this.activeTargets = new WeakSet();
    this.publish();
  }

  cancelQueued(img: MangaTargetElement): boolean {
    const i = this.queue.findIndex((e) => e.img === img);
    if (i < 0) return false;
    const [entry] = this.queue.splice(i, 1);
    this.seenKeys.delete(entry.key);
    this.publish();
    return true;
  }

  cancelActive(img: MangaTargetElement): boolean {
    const src = getTargetSource(img, true);
    if (!src) return false;
    const k = Registry.srcKeyOf(src);
    if (!this.inFlight.has(k)) return false;
    this.inFlight.delete(k);
    this.releaseTarget(k);
    this.seenKeys.delete(k);
    Registry.markIdle(src);
    if (this.lastTranslateFn) this.drain(this.lastTranslateFn);
    this.publish();
    return true;
  }

  /** Stop one page (queued or running) and keep it stopped until started. */
  stop(img: MangaTargetElement): boolean {
    const cancelled = this.cancelQueued(img) || this.cancelActive(img);
    this.stopped.add(img);
    this.publish();
    return cancelled;
  }

  /** Manual start: lift the stopped mark, then queue normally. */
  start(img: MangaTargetElement, fn: (img: MangaTargetElement) => Promise<void>) {
    this.stopped.delete(img);
    this.failed.delete(img);
    this.enqueue(img, fn);
  }

  stateOf(
    img: MangaTargetElement,
  ): "running" | "queued" | "stopped" | "failed" | "idle" {
    if (this.stopped.has(img)) return "stopped";
    if (this.failed.has(img)) return "failed";
    if (this.queue.some((e) => e.img === img)) return "queued";
    const src = getTargetSource(img, true);
    if (src && this.inFlight.has(Registry.srcKeyOf(src))) return "running";
    return "idle";
  }

  restart(img: MangaTargetElement) {
    this.stopped.delete(img);
    this.failed.delete(img);
    const src = getTargetSource(img, true);
    if (!src) return;
    const k = Registry.srcKeyOf(src);
    if (this.inFlight.has(k)) {
      this.inFlight.delete(k);
      this.releaseTarget(k);
    }
    const qi = this.queue.findIndex((e) => e.img === img);
    if (qi >= 0) this.queue.splice(qi, 1);
    this.seenKeys.delete(k);
    Registry.markIdle(src);
    if (this.lastTranslateFn) this.enqueue(img, this.lastTranslateFn);
  }
}

export class AutoTranslateOrchestrator {
  private isEnabled = false;
  private observer: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private queue = new AutoTranslateQueue();
  private observedImages = new WeakSet<MangaTargetElement>();
  private observedSourceKeys = new WeakMap<MangaTargetElement, string>();
  private activeRule: SiteRule | null = null;
  private translateFn: ((img: MangaTargetElement) => Promise<void>) | null = null;
  private unwatchStorage: (() => void) | null = null;
  private unwatchConcurrency: (() => void) | null = null;
  private unwatchScope: (() => void) | null = null;
  private unwatchDomains: (() => void) | null = null;
  private pageRescanTimer: ReturnType<typeof setTimeout> | null = null;
  /** Host decisions; `null` until the first read lands. */
  private scopeState: AutoScopeState | null = null;
  /**
   * Which backend the offscreen document runs on. Created lazily on first use:
   * probing up front made the background spin up the heavy offscreen document on
   * every tab, including ones that never translate a page. Errors resolve to
   * "unknown" (normal caps).
   */
  private backendReady: Promise<"webgpu" | "wasm" | "unknown"> | null = null;

  private probeBackend(): Promise<"webgpu" | "wasm" | "unknown"> {
    if (!this.backendReady) {
      this.backendReady = browser.runtime
        .sendMessage({ type: "GPU_STATUS" })
        .then((r: any) => (r?.backend === "wasm" || r?.backend === "webgpu" ? r.backend : "unknown"))
        .catch(() => "unknown");
    }
    return this.backendReady;
  }

  private scheduleReaderRescan = (event: Event) => {
    if (!this.isEnabled) return;
    const target = event.target;
    if (
      event.type === "keydown" &&
      target instanceof HTMLElement &&
      target.closest("input, textarea, [contenteditable='true']")
    ) {
      return;
    }
    if (this.pageRescanTimer) clearTimeout(this.pageRescanTimer);
    this.pageRescanTimer = setTimeout(() => {
      this.pageRescanTimer = null;
      this.scanAndObserve(true);
    }, 160);
  };

  async init(
    translateFn: (img: MangaTargetElement) => Promise<void>,
    isPageCached?: (img: MangaTargetElement) => Promise<boolean>,
  ) {
    this.translateFn = translateFn;
    // Cached restores jump the concurrency line, so the queue needs the same
    // cache lookup the pipeline uses. start() delegates to enqueue(), so manual
    // pill starts get the same bypass.
    if (isPageCached) this.queue.setIsPageCached(isPageCached);

    await this.applyCap();
    await this.loadScope();
    const initialEnabled =
      await storage.getItem<boolean>("sync:auto-translate");
    if (initialEnabled ?? false) {
      await this.start();
    } else {
      markAutoState("off");
    }

    this.unwatchStorage = storage.watch<boolean>(
      "sync:auto-translate",
      async (newVal) => {
        if (newVal) {
          // Cap first so the rescan drains at the slider value, not stale 3.
          await this.applyCap();
          this.start();
        } else {
          this.stop();
          // Manual-only mode: absolute cap of 3, slider ignored.
          this.queue.setConcurrency(MANUAL_CONCURRENCY);
        }
      },
    );

    this.unwatchConcurrency = storage.watch<number>(
      "sync:auto-translate-concurrency",
      async () => {
        await this.applyCap();
      },
    );

    // A scope change must take effect on open tabs immediately: enabling domain
    // scope on a tab that is already translating has to stop it, and adding the
    // current host has to let it begin.
    this.unwatchScope = storage.watch<AutoScopeState>(AUTO_SCOPE_KEY, (value) => {
      this.scopeState = value ?? this.scopeState;
      this.reevaluateScope();
    });
    this.unwatchDomains = storage.watch<Record<string, boolean>>(
      AUTO_DOMAINS_KEY,
      () => {
        void this.loadScope().then(() => this.reevaluateScope());
      },
    );
  }

  /**
   * Read the scope, and fold the legacy separate domain map into it.
   *
   * The two keys exist so a user can flip global/domain without losing the
   * host list; the legacy key is read but never written from here.
   */
  private async loadScope(): Promise<void> {
    const [scope, domains] = await Promise.all([
      storage.getItem<AutoScopeState["scope"]>(AUTO_SCOPE_KEY),
      storage.getItem<Record<string, boolean>>(AUTO_DOMAINS_KEY),
    ]);
    // Default to "domain" (whitelist) when unset. Coercing an empty read to
    // "global" meant a fresh install auto-translated EVERY tab — Instagram,
    // Twitter, anything with a large image. The safe default is the allowlist:
    // nothing runs until the user adds a site.
    this.scopeState = {
      scope: scope === "global" ? "global" : "domain",
      domains: domains ?? this.scopeState?.domains ?? {},
    };
  }

  /** Start or stop the observer to match the scope for this host. */
  private reevaluateScope(): void {
    const allowed = this.hostAllowed();
    if (allowed && !this.isEnabled) {
      void this.start();
    } else if (!allowed && this.isEnabled) {
      dlog("scope", "host not allowed, stopping", { host: location.hostname });
      this.stop();
    }
  }

  /**
   * Local mode is always allowed: the queue is shared with the manual pill, and
   * the pill must keep working on any site the user chooses to translate by
   * hand. Scope governs only the automatic observer.
   */
  private hostAllowed(): boolean {
    if (!this.scopeState) return true;
    return allowsHost(this.scopeState, location.hostname);
  }

  /** Manual pill path: shares the same queue even when auto is off. */
  enqueueManual(img: MangaTargetElement) {
    if (this.translateFn) {
      this.queue.start(img, this.translateFn);
    }
  }

  stopPage(img: MangaTargetElement): boolean {
    return this.queue.stop(img);
  }

  pageState(img: MangaTargetElement) {
    return this.queue.stateOf(img);
  }

  markPageFailed(img: MangaTargetElement, message: string) {
    this.queue.markFailed(img, message);
  }

  clearPageFailed(img: MangaTargetElement) {
    this.queue.clearFailed(img);
  }

  pageError(img: MangaTargetElement) {
    return this.queue.failureOf(img);
  }

  /** Per-page controls exposed to the pill hover menu. */
  cancelQueued(img: MangaTargetElement): boolean {
    return this.queue.cancelQueued(img);
  }

  cancelActive(img: MangaTargetElement): boolean {
    return this.queue.cancelActive(img);
  }

  restart(img: MangaTargetElement) {
    this.queue.restart(img);
  }

  /**
   * Stop the whole queue and mark every in-flight page idle. Does NOT disable
   * auto-translate — only drains the current run so a wedged chapter releases
   * its slots and the user can restart cleanly.
   */
  stopAll() {
    this.queue.cancelAll();
  }

  /**
   * Re-enqueue every detected page that isn't already done. Used after Stop All,
   * or when the user wants to re-run a chapter from the pill menu. The rescan
   * re-detects pages and re-enqueues them through the normal path.
   */
  restartAll() {
    this.queue.cancelAll();
    // Fresh WeakSet so a restart rescan re-observes pages the observer already
    // unobserved. The rescan re-detects and re-enqueues through the normal path.
    this.observedImages = new WeakSet();
    this.observedSourceKeys = new WeakMap();
    this.scanAndObserve(true);
  }

  /** Unified cap: slider 1..10 when auto ON, absolute 3 when OFF. */
  private async applyCap() {
    const [enabled, slider] = await Promise.all([
      storage.getItem<boolean>("sync:auto-translate"),
      storage.getItem<number>("sync:auto-translate-concurrency"),
    ]);
    // Only the enabled path cares about the backend: manual mode's cap is a
    // fixed 3 regardless, so don't probe (and so don't build the offscreen doc)
    // just to ignore the answer.
    // Never let the probe hold up startup: right after an extension reload the
    // offscreen document took ~55s to answer and auto-translate didn't start
    // until then. Wait 2s at most; if the answer lands later, re-apply the cap.
    let backend: string | null = null;
    if (enabled) {
      const probe = this.probeBackend();
      backend = await Promise.race([
        probe,
        new Promise<null>((r) => setTimeout(() => r(null), 2000)),
      ]);
      if (backend === null) {
        void probe.then((b) => {
          if (b === "wasm") void this.applyCap();
        });
      }
    }
    this.queue.setConcurrency(
      backend === "wasm"
        ? 1
        : enabled
          ? (slider ?? DefaultConfig.autoTranslateConcurrency)
          : MANUAL_CONCURRENCY,
    );
  }

  async start() {
    if (this.isEnabled) return;
    // Scope gates the automatic observer only. A refused host stays untranslated
    // until the user either adds it or translates a page by hand.
    if (!this.hostAllowed()) {
      dlog("scope", "auto-translate refused for host", {
        host: location.hostname,
        scope: this.scopeState?.scope,
      });
      markAutoState("refused");
      return;
    }
    this.isEnabled = true;
    this.activeRule = await resolveActiveSiteRule();
    markAutoState(`started rule=${this.activeRule.id}`);

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (
            entry.isIntersecting &&
            (entry.target instanceof HTMLImageElement || entry.target instanceof HTMLCanvasElement)
          ) {
            const img = entry.target;
            // Enqueue every page the observer reports, not just near-viewport
            // ones. A previous `isNearViewport` gate here DROPPED distant pages
            // on fast scroll (counter showed 0/0/21/25 — nothing running, most
            // pages abandoned, never enqueued). Enqueuing all is safe now: the
            // queue is capped by the parallel limit, dispatches viewport-first,
            // and every stage has a timeout, so a long chapter paces itself.
            this.observer?.unobserve(img);
            if (this.translateFn) {
              this.queue.enqueue(img, this.translateFn);
            }
          }
        }
      },
      {
        root: null,
        rootMargin: "200px",
        threshold: 0,
      },
    );

    this.scanAndObserve();

    this.mutationObserver = new MutationObserver((mutations) => {
      if (!this.isEnabled) return;
      let shouldScan = false;
      let refreshCanvases = false;
      for (const m of mutations) {
        if (m.addedNodes.length > 0) {
          shouldScan = true;
        }
        if (m.type === "attributes") {
          shouldScan = true;
          refreshCanvases ||= m.target instanceof HTMLCanvasElement;
        }
      }
      if (shouldScan) {
        this.scanAndObserve(refreshCanvases);
      }
    });

    this.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "data-src", "data-page", "width", "height"],
    });

    document.addEventListener("click", this.scheduleReaderRescan, true);
    document.addEventListener("keydown", this.scheduleReaderRescan, true);
    document.addEventListener("wheel", this.scheduleReaderRescan, {
      capture: true,
      passive: true,
    });
    document.addEventListener("touchend", this.scheduleReaderRescan, true);
    document.addEventListener("scroll", this.scheduleReaderRescan, {
      capture: true,
      passive: true,
    });
  }

  stop() {
    this.isEnabled = false;
    markAutoState("stopped");
    document.removeEventListener("click", this.scheduleReaderRescan, true);
    document.removeEventListener("keydown", this.scheduleReaderRescan, true);
    document.removeEventListener("wheel", this.scheduleReaderRescan, true);
    document.removeEventListener("touchend", this.scheduleReaderRescan, true);
    document.removeEventListener("scroll", this.scheduleReaderRescan, true);
    if (this.pageRescanTimer) {
      clearTimeout(this.pageRescanTimer);
      this.pageRescanTimer = null;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    this.queue.clear();
    // Fresh WeakSet so a restart rescan re-observes dropped pages.
    // In-flight pipelines keep their registry slots and finish normally.
    this.observedImages = new WeakSet();
    this.observedSourceKeys = new WeakMap();
  }

  destroy() {
    this.stop();
    this.queue.destroy();
    if (this.unwatchStorage) {
      this.unwatchStorage();
      this.unwatchStorage = null;
    }
    if (this.unwatchConcurrency) {
      this.unwatchConcurrency();
      this.unwatchConcurrency = null;
    }
    if (this.unwatchScope) {
      this.unwatchScope();
      this.unwatchScope = null;
    }
    if (this.unwatchDomains) {
      this.unwatchDomains();
      this.unwatchDomains = null;
    }
  }

  private isQualifyingImage(img: MangaTargetElement): boolean {
    if (this.activeRule?.imageSelector) {
      try {
        // The rule's selector is authoritative: a non-match (e.g. rawkuma's
        // chapter cover, 1400px natural / 100px rendered) must not fall through
        // to the shape heuristic below, which reads natural width and admits it.
        if (!img.matches(this.activeRule.imageSelector)) return false;
        // Site selectors are trusted — the maintainer declares "these are
        // pages" via imageSelector, so we only guard against degenerate
        // elements (zero-size placeholders, 1×1 trackers) with a floor, not
        // an aspect-ratio gate. The aspect check I tried here rejected
        // landscape-format canvas readers (manga-one) entirely, returning
        // 0/0/0/0 — the selector is the signal, not the element's shape.
        const clientW = img.clientWidth || img.offsetWidth;
        const clientH = img.clientHeight || img.offsetHeight;
        const natW = "naturalWidth" in img ? img.naturalWidth : clientW;
        const natH = "naturalHeight" in img ? img.naturalHeight : clientH;
        const width = Math.max(natW, clientW);
        const height = Math.max(natH, clientH);
        return width >= 200 && height >= 200;
      } catch {
        // Selector syntax error fallback
      }
    }

    // No rule selector: fall back to shape. Size alone is not enough — catalog
    // covers are routinely larger than 500px in both dimensions, which is how
    // auto-translate used to spend a chapter's budget on a homepage grid. A
    // page spans the reading column; a cover is one cell of it.
    const naturalW = "naturalWidth" in img ? img.naturalWidth : img.width;
    const naturalH = "naturalHeight" in img ? img.naturalHeight : img.height;
    const clientW = img.clientWidth || img.offsetWidth;
    const clientH = img.clientHeight || img.offsetHeight;

    // A hi-res cover shown as a 100px thumbnail has page-sized natural
    // dimensions; once laid out, its on-screen size is what marks it a thumbnail.
    if (clientW > 0 && (clientW < 260 || clientH < 260)) return false;

    const width = naturalW > 0 ? naturalW : clientW;
    const height = naturalH > 0 ? naturalH : clientH;
    if (width <= 0 || height <= 0) return false;

    return looksLikeReaderPage(width, height, document.documentElement.clientWidth);
  }

  private observeImage(img: MangaTargetElement) {
    this.observeImageWithRefresh(img, false);
  }

  private observeImageWithRefresh(
    img: MangaTargetElement,
    refreshCanvas: boolean,
  ) {
    const src = getTargetSource(img, refreshCanvas);
    if (!src) return;
    const k = Registry.srcKeyOf(src);
    const previousKey = this.observedSourceKeys.get(img);
    if (previousKey === k && this.observedImages.has(img)) return;
    if (previousKey && previousKey !== k) {
      this.observer?.unobserve(img);
      this.observedImages.delete(img);
    }

    if (Registry.isPendingKey(k) || Registry.statusOfKey(k) === "done") {
      this.observedSourceKeys.set(img, k);
      this.observedImages.add(img);
      return;
    }

    const isReady =
      img instanceof HTMLCanvasElement
        ? img.width > 0 && img.height > 0
        : img.complete && img.naturalWidth > 0;

    if (isReady) {
      this.observedSourceKeys.set(img, k);
      this.observedImages.add(img);
      if (this.isQualifyingImage(img)) {
        this.observer?.observe(img);
      }
    } else if (img instanceof HTMLImageElement) {
      if (previousKey === k) return;
      this.observedSourceKeys.set(img, k);
      const onLoad = () => {
        img.removeEventListener("load", onLoad);
        if (!this.isEnabled) return;
        this.observedSourceKeys.delete(img);
        this.observedImages.delete(img);
        this.observeImage(img);
      };
      img.addEventListener("load", onLoad, { once: true });
    } else if (img instanceof HTMLCanvasElement) {
      // Canvas dimensions can lag the scroll: a fast-scroll observes a canvas
      // whose width/height are still 0 (the reader hasn't painted that page
      // yet). Without a recheck the canvas is skipped and never enqueued — the
      // "fast scroll misses pages" race. Poll briefly for readiness; the
      // IntersectionObserver picks it up once dimensions land. No viewport gate
      // here: an off-screen canvas still has to be observed so it enqueues when
      // ready (a previous gate dropped it forever).
      this.observedSourceKeys.set(img, k);
      this.waitForCanvasReady(img, k);
    }
  }

  /**
   * Re-checks a not-yet-rendered canvas a few times before giving up. Bounded:
   * gives up after ~2s so a permanently blank canvas doesn't hold a poll slot.
   * Key is re-derived on each attempt because the reader may swap the canvas src
   * mid-wait, which changes its identity.
   */
  private waitForCanvasReady(img: HTMLCanvasElement, enqueuedKey: string, attempt = 0): void {
    if (!this.isEnabled || attempt >= 20) return; // ~2s at 100ms
    if (!document.body.contains(img)) return;
    if (img.width > 0 && img.height > 0) {
      // Ready now — re-run the observe path so the IntersectionObserver picks
      // it up. The key may have changed if the reader recycled the element.
      this.observedSourceKeys.delete(img);
      this.observedImages.delete(img);
      this.observeImageWithRefresh(img, false);
      return;
    }
    setTimeout(() => {
      this.waitForCanvasReady(img, enqueuedKey, attempt + 1);
    }, 100);
  }

  private isNearViewport(img: MangaTargetElement): boolean {
    const rect = img.getBoundingClientRect();
    const margin = 200;
    return (
      rect.bottom >= -margin &&
      rect.right >= -margin &&
      rect.top <= window.innerHeight + margin &&
      rect.left <= window.innerWidth + margin
    );
  }

  private scanAndObserve(refreshVisibleCanvases = false) {
    if (!this.isEnabled) return;

    if (this.activeRule?.imageSelector) {
      const raw = queryScopedTargets(
        document,
        this.activeRule.containerSelector,
        this.activeRule.imageSelector,
      );
      const matchingImgs = raw.filter(
        (img): img is MangaTargetElement =>
          img instanceof HTMLImageElement || img instanceof HTMLCanvasElement,
      );
      markAutoState(`query raw=${raw.length} roots=${document.querySelectorAll(this.activeRule.containerSelector ?? "body").length}`);
      matchingImgs.forEach((img) =>
        this.observeImageWithRefresh(
          img,
          refreshVisibleCanvases &&
            img instanceof HTMLCanvasElement &&
            this.isNearViewport(img),
        ),
      );
      markAutoState(`scan rule=${this.activeRule.id} matched=${matchingImgs.length}`);
      if (matchingImgs.length > 0) {
        // Site rule already scoped the page: everything it matched is a page.
        Registry.setDetectedCount(matchingImgs.length);
        return;
      }
    }

    // Fallback scan across all document images & canvases.
    //
    // `detected` counts only qualifying pages here. A raw `img, canvas` count
    // includes icons, logos and spacer canvases, which would inflate the
    // readout and make a finished chapter look permanently incomplete.
    const allImages = document.querySelectorAll<MangaTargetElement>("img, canvas");
    let qualifying = 0;
    allImages.forEach((img) => {
      if (this.isQualifyingImage(img)) qualifying++;
      this.observeImageWithRefresh(
        img,
        refreshVisibleCanvases &&
          img instanceof HTMLCanvasElement &&
          this.isNearViewport(img),
      );
    });
    Registry.setDetectedCount(qualifying);
    markAutoState(
      `scan fallback rule=${this.activeRule?.id ?? "none"} sel=${this.activeRule?.imageSelector ?? "-"} qualifying=${qualifying}`,
    );
  }
}
