import * as ort from "onnxruntime-web/all";
import { resolveExecutionProvidersForModel } from "./hardware";
import { getExpectedSha256, verifyBufferSha256 } from "./manifests/hashes";

export function sniffMime(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return "image/png";
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)
    return "image/gif";
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  )
    return "image/avif";
  return "image/jpeg";
}

export async function fetchAsImageBitmap(
  url: string,
  signal?: AbortSignal,
): Promise<ImageBitmap> {
  throwIfAborted(signal, "image fetch");
  const response = await fetch(url, signal ? { signal } : undefined);
  const arrayBuffer = await response.arrayBuffer();
  throwIfAborted(signal, "image decode");
  const bytes = new Uint8Array(arrayBuffer);
  const mime = sniffMime(bytes);
  const blob = new Blob([arrayBuffer], { type: mime });
  const bitmap = await createImageBitmap(blob);
  if (signal?.aborted) {
    bitmap.close();
    throwIfAborted(signal, "image decode");
  }
  return bitmap;
}

export function arrayBufferToBase64DataUrl(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const mime = sniffMime(bytes);
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export async function fetchAsBase64(url: string) {
  const res = await fetch(url);
  const blob = await res.blob();
  const mimeType = blob.type || "image/jpeg";
  const arrayBuffer = await blob.arrayBuffer();
  const uint8 = new Uint8Array(arrayBuffer);
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < uint8.length; i += chunkSize) {
    binary += String.fromCharCode(...uint8.subarray(i, i + chunkSize));
  }
  const base64 = btoa(binary);
  return `data:${mimeType};base64,${base64}`;
}

// Store in-flight requests to prevent duplicate network calls
const inFlightRequests = new Map<
  string,
  Promise<ort.InferenceSession | Response | undefined>
>();

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export function downloadArtifactHF(
  repoID: string,
  path: `${string}.onnx`,
  noReturn?: boolean,
  options?: { gpu?: boolean; signal?: AbortSignal },
): Promise<ort.InferenceSession>;

export function downloadArtifactHF(
  repoID: string,
  path: string,
  noReturn?: boolean,
  options?: { gpu?: boolean; signal?: AbortSignal },
): Promise<Response>;

export async function downloadArtifactHF(
  repoID: string,
  path: string,
  noReturn?: boolean,
  options?: { gpu?: boolean; signal?: AbortSignal },
): Promise<ort.InferenceSession | Response | undefined> {
  const signal = options?.signal;
  throwIfAborted(signal, "model download");
  const isDirectUrl =
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    repoID.startsWith("http://") ||
    repoID.startsWith("https://");

  const url = isDirectUrl
    ? path.startsWith("http://") || path.startsWith("https://")
      ? path
      : `${repoID}/${path}`
    : `https://huggingface.co/${repoID}/resolve/main/${path}`;

  const cacheName = isDirectUrl ? "direct-model-cache" : repoID;

  if (inFlightRequests.has(url)) {
    const result = await awaitWithAbort(inFlightRequests.get(url)!, signal);
    return result instanceof Response ? result.clone() : result;
  }

  const requestPromise = (async () => {
    const cache = await awaitWithAbort(caches.open(cacheName), signal);

    // Cache-first: silent per-load update checks were removed. Updates are
    // manual via CHECK_MODEL_UPDATES / UPDATE_CACHED_MODEL (updates.ts).
    let response = await awaitWithAbort(cache.match(url), signal);

    if (!response) {
      const fetched = await awaitWithAbort(
        fetch(url, signal ? { signal } : undefined),
        signal,
      );
      throwIfAborted(signal, "model download");
      if (!fetched.ok) throw new Error(`Failed to download model from ${url} (${fetched.status} ${fetched.statusText})`);
      const buffer = await awaitWithAbort(fetched.arrayBuffer(), signal);

      const expectedSha256 = getExpectedSha256(path, url);
      if (expectedSha256) {
        const isValid = await awaitWithAbort(
          verifyBufferSha256(buffer, expectedSha256),
          signal,
        );
        throwIfAborted(signal, "model integrity check");
        if (!isValid) {
          await cache.delete(url).catch(() => {});
          throw new Error(`Integrity check failed: SHA-256 mismatch for ${path}`);
        }
      }

      response = new Response(buffer, {
        headers: fetched.headers,
        status: fetched.status,
        statusText: fetched.statusText,
      });
      await awaitWithAbort(cache.put(url, response.clone()), signal);
    }

    throwIfAborted(signal, "model load");
    if (noReturn) return;

    if (path.endsWith(".onnx") || url.endsWith(".onnx") || url.includes(".onnx?")) {
      const modelIdentifier = path || url;
      const providers = resolveExecutionProvidersForModel(modelIdentifier, options?.gpu);
      // Copy bytes per attempt: a failed create() may neuter the buffer,
      // so the WASM retry gets fresh bytes, not a detached view.
      const modelBytes = new Uint8Array(
        await awaitWithAbort(response.arrayBuffer(), signal),
      );
      // One session created at a time, app-wide. Parallel pages each create
      // detector/OCR sessions; concurrent creates race ORT's one-time WASM init
      // and throw "multiple calls to 'initWasm()' detected", which dropped those
      // pages into the manual box editor. Only creation is serialized — runs
      // stay parallel across subsystems.
      // Own tail: creation runs inside inference tasks (lazy model load), so
      // sharing the inference tail would deadlock.
      const lockCreate = (sessionCreateLock ??= createRunLock(
        "ort-session-create",
        "ort-session-create",
        180_000, // big-model creation can legitimately take minutes
      ));
      try {
        const session = await lockCreate(() =>
          ort.InferenceSession.create(modelBytes.slice().buffer, {
            executionProviders: providers,
          }),
        );
        if (signal?.aborted) {
          await session.release().catch(() => undefined);
          throwIfAborted(signal, "model session create");
        }
        // One line per session is the only place the effective provider is
        // visible: the toggles are spread over four loaders, and ORT exposes
        // no public `.providers` to read it back afterwards (LMT-028).
        console.info(`[ort] ${modelIdentifier} → ${providers.join("+")}`);
        return session;
      } catch (err: any) {
        throwIfAborted(signal, "model session create");
        if (providers.includes("webgpu")) {
          console.warn(`[ort] WebGPU session creation failed for ${modelIdentifier}, falling back to WASM:`, err?.message);
          console.info(`[ort] ${modelIdentifier} → wasm (webgpu create failed)`);
          const fallbackSession = await lockCreate(() =>
            ort.InferenceSession.create(modelBytes.slice().buffer, {
              executionProviders: ["wasm"],
            }),
          );
          if (signal?.aborted) {
            await fallbackSession.release().catch(() => undefined);
            throwIfAborted(signal, "WASM fallback session create");
          }
          return fallbackSession;
        }
        throw err;
      }
    } else {
      return response.clone();
    }
  })();

  inFlightRequests.set(url, requestPromise);

  try {
    const result = await requestPromise;
    return result instanceof Response ? result.clone() : result;
  } finally {
    inFlightRequests.delete(url);
  }
}

export async function downloadArtifactFromUrl(
  url: string,
  cacheKey: string = "direct-model-cache",
  options?: { gpu?: boolean; signal?: AbortSignal },
): Promise<ort.InferenceSession> {
  const res = await downloadArtifactHF(cacheKey, url, false, options);
  return res as unknown as ort.InferenceSession;
}

export async function openSetupTab(modelId?: string, clean?: boolean) {
  await browser.runtime.sendMessage({
    type: "OPEN_SETUP_TAB",
    data: { modelId, clean },
  });
}

/**
 * Probe the extension-side CacheStorage via the background service worker.
 * Direct `caches.open()` from a content-world context (sidebar/overlay
 * shadow UIs) reads the page's partition — not the partition the popup,
 * setup tab, offscreen doc, and service worker share. Routing through the
 * background guarantees every UI reads the same partition.
 * Falls back to a local probe if the background is unreachable.
 */
export async function probeArtifactsCached(
  entries: { repo: string; path: string }[],
): Promise<boolean[]> {
  try {
    const res = (await browser.runtime.sendMessage({
      type: "IS_MODEL_CACHED",
      data: { entries },
    })) as { results?: boolean[] };
    if (Array.isArray(res?.results) && res.results.length === entries.length) {
      return res.results;
    }
  } catch {
    // fall through to local probe
  }
  return Promise.all(
    entries.map((e) => isArtifactCached(e.repo, e.path)),
  );
}

/**
 * Intersect `local:cached-llms` (stale-prone: written once at setup
 * download) with real WebLLM weight presence via offscreen
 * `hasModelInCache`. Returns the verified-cached ids; prunes stale
 * entries from storage as a side effect (self-heal).
 */
export async function probeLlmsCached(modelIds: string[]): Promise<string[]> {
  let statuses: Record<string, boolean> | null = null;
  try {
    const res = (await browser.runtime.sendMessage({
      type: "LLM_CACHE_STATUS",
      data: { modelIds },
    })) as { success?: boolean; statuses?: Record<string, boolean> };
    // Only trust an explicit success: a failed probe must not wipe the list.
    if (res?.success && res.statuses) statuses = res.statuses;
  } catch {
    // fall through: probe unavailable, keep existing list
  }
  if (!statuses) return [...modelIds];
  const verified = modelIds.filter((id) => statuses[id] === true);
  // Self-heal: drop ids the probe says are missing, keep newly verified ones.
  try {
    const items = await storage.getItems(["local:cached-llms"]);
    const listed = (items[0]?.value as string[]) || [];
    const merged = [
      ...new Set([
        ...listed.filter((id) => (statuses && id in statuses ? statuses[id] : true)),
        ...verified,
      ]),
    ];
    if (merged.length !== listed.length || merged.some((id, i) => id !== listed[i])) {
      await storage.setItem("local:cached-llms", merged);
    }
  } catch {
    // storage prune is best-effort
  }
  return verified;
}

/**
 * Check if a specific artifact exists in CacheStorage with a valid (> 1KB) body.
 */
export async function isArtifactCached(
  repoID: string,
  path: string,
): Promise<boolean> {
  try {
    const isDirectUrl =
      path.startsWith("http://") ||
      path.startsWith("https://") ||
      repoID.startsWith("http://") ||
      repoID.startsWith("https://");

    const url = isDirectUrl
      ? path.startsWith("http://") || path.startsWith("https://")
        ? path
        : `${repoID}/${path}`
      : `https://huggingface.co/${repoID}/resolve/main/${path}`;

    const cacheName = isDirectUrl ? "direct-model-cache" : repoID;
    const cache = await caches.open(cacheName);
    const matched = await cache.match(url);
    if (!matched || !matched.ok) return false;
    const blob = await matched.blob();
    return blob.size > 1024;
  } catch {
    return false;
  }
}

/**
 * In-memory chunks retained after a Pause (abort). Keyed by resolved URL.
 * Deliberately not persisted — a killed worker or closed page drops partials
 * (completed files stay in CacheStorage and are skipped on restart).
 * Lives in module scope so every caller in this JS context (page, worker)
 * shares one store; cross-context sharing goes through the background
 * download manager, which holds its own store in the worker heap.
 */
const partialDownloads = new Map<string, { chunks: Uint8Array[]; loaded: number; total: number }>();

/** Resolve a repo/path pair to its download URL + CacheStorage name. */
export function resolveArtifactUrl(repoID: string, path: string): { url: string; cacheName: string } {
  const isDirectUrl =
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    repoID.startsWith("http://") ||
    repoID.startsWith("https://");

  const url = isDirectUrl
    ? path.startsWith("http://") || path.startsWith("https://")
      ? path
      : `${repoID}/${path}`
    : `https://huggingface.co/${repoID}/resolve/main/${path}`;

  return { url, cacheName: isDirectUrl ? "direct-model-cache" : repoID };
}

/**
 * Stream a resolved artifact URL into CacheStorage with progress reporting.
 *
 * Supports user-controlled Pause / Resume / Stop via `opts.signal`:
 * - Pause: abort the fetch with an AbortController; received chunks are kept
 *   in the in-memory partial store keyed by URL.
 * - Resume: call again (same URL); a `Range: bytes=<loaded>-` request
 *   continues where the previous attempt left off (server must honor Range;
 *   otherwise the file restarts from scratch).
 * - Stop: abort, then call `clearPartialByUrl(url)` to discard
 *   the retained chunks.
 * Callers must swallow abort errors (see `isAbortError`) instead of
 * surfacing them as failures. A stream that ends short of the advertised
 * length is never cached — it keeps its partial and throws a resumable error.
 */
export async function streamArtifactToCache(
  url: string,
  cacheName: string,
  opts?: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void },
): Promise<void> {
  const onProgress = opts?.onProgress;
  const cache = await caches.open(cacheName);

  // If already cached and valid, notify 100% and finish
  const existing = await cache.match(url);
  if (existing && existing.ok) {
    const blob = await existing.blob();
    if (blob.size > 1024) {
      if (onProgress) onProgress(blob.size, blob.size);
      return;
    }
    await cache.delete(url);
  }

  const signal = opts?.signal;
  if (signal?.aborted) throw new DOMException("Download aborted", "AbortError");

  // Resume from a previously paused attempt (chunks retained in memory).
  let partial = partialDownloads.get(url);
  let startByte = partial?.loaded ?? 0;

  const doFetch = async (from: number): Promise<Response> => {
    const headers = from > 0 ? { Range: `bytes=${from}-` } : undefined;
    return fetch(url, { signal, headers });
  };

  let res = await doFetch(startByte);
  // Unsatisfiable range (file completed elsewhere) — drop partial, restart fresh.
  if (res.status === 416) {
    partialDownloads.delete(url);
    partial = undefined;
    startByte = 0;
    res = await doFetch(0);
  }
  if (!res.ok && res.status !== 206)
    throw new Error(`Download failed: HTTP ${res.status} (${res.statusText})`);

  const isPartial = res.status === 206;
  if (!isPartial && startByte > 0) {
    // Server ignored Range — restart this file from scratch.
    partialDownloads.delete(url);
    partial = undefined;
    startByte = 0;
  }

  const contentLength = res.headers.get("content-length");
  const contentRangeTotal = res.headers.get("content-range")?.match(/\/(\d+)\s*$/)?.[1];
  const total = contentRangeTotal
    ? parseInt(contentRangeTotal, 10)
    : contentLength
      ? (isPartial ? startByte : 0) + parseInt(contentLength, 10)
      : (partial?.total ?? 0);

  if (!res.body) {
    const blob = await res.blob();
    if (signal?.aborted) throw new DOMException("Download aborted", "AbortError");
    // Small non-streaming bodies can't resume mid-file — cache whole blob.
    if (startByte === 0) {
      await cache.put(url, new Response(blob, { headers: res.headers }));
    }
    if (onProgress) onProgress(blob.size, blob.size);
    return;
  }

  const entry = partial ?? { chunks: [] as Uint8Array[], loaded: 0, total };
  entry.total = total || entry.total;
  // Retain chunks before streaming so an abort keeps what arrived so far.
  partialDownloads.set(url, entry);
  const chunks = entry.chunks;
  let loaded = startByte > 0 ? entry.loaded : 0;
  if (startByte === 0 && chunks.length > 0) {
    chunks.length = 0;
    loaded = 0;
  }

  const reader = res.body.getReader();
  const onAbort = () => {
    try {
      reader.cancel();
    } catch {
      // ignore — abort path rethrows below
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("Download aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.length;
        entry.loaded = loaded;
        entry.total = total || entry.total;
        if (onProgress) onProgress(loaded, total);
      }
    }
  } catch (err) {
    // Keep partial chunks for Resume; Stop callers clear via clearPartialDownload.
    entry.loaded = loaded;
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  // reader.cancel() on abort resolves the pending read() with done:true, so
  // the loop above can exit "normally" on a truncated stream. Never cache
  // that as complete — Pause keeps the partial for Resume, anything else fails.
  if (signal?.aborted) throw new DOMException("Download aborted", "AbortError");
  if (total > 0 && loaded !== total) {
    entry.loaded = loaded;
    throw new Error(
      `Download incomplete: received ${(loaded / 1024 / 1024).toFixed(1)} MB of ${(total / 1024 / 1024).toFixed(1)} MB. Resume to continue.`,
    );
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  const finalResponse = new Response(combined, {
    status: 200,
    statusText: "OK",
    headers: res.headers,
  });

  await cache.put(url, finalResponse);
  partialDownloads.delete(url);
}

/**
 * Download an artifact with streaming progress reporting and store in CacheStorage.
 * Thin wrapper over `streamArtifactToCache` — same Pause/Resume/Stop contract
 * (see above). Prefer the background download manager for UI downloads so
 * pause/resume works across setup tab, popup, and sidebar.
 */
export async function fetchAndCacheWithProgress(
  repoID: string,
  path: string,
  onProgress?: (loaded: number, total: number) => void,
  options?: { signal?: AbortSignal },
): Promise<void> {
  const { url, cacheName } = resolveArtifactUrl(repoID, path);
  return streamArtifactToCache(url, cacheName, { signal: options?.signal, onProgress });
}

/** Discard retained partial chunks (Stop). Completed cache entries are kept. */
export function clearPartialDownload(repoID: string, path: string): void {
  partialDownloads.delete(resolveArtifactUrl(repoID, path).url);
}

/** Same as `clearPartialDownload` for callers that already resolved the URL. */
export function clearPartialByUrl(url: string): void {
  partialDownloads.delete(url);
}

/** Discard ALL retained partial chunks (e.g. Clear All in storage manager). */
export function clearAllPartialDownloads(): void {
  partialDownloads.clear();
}

/** True for user-initiated Pause/Stop aborts (fetch + WebLLM reload). */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  if (name === "AbortError") return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === "string" && /abort/i.test(msg);
}

/**
 * Cancellation point for loops that drive non-abortable work (ONNX runs,
 * per-region inpaint). A job whose budget expired must stop taking slices
 * immediately, otherwise its remaining pages sit at the head of the shared
 * inference queue and starve every later page behind a result nobody wants.
 */
export function throwIfAborted(
  signal: AbortSignal | undefined,
  where: string,
): void {
  if (signal?.aborted) {
    throw new DOMException(`Cancelled at ${where}`, "AbortError");
  }
}

/**
 * Cooperative time-slicing. Yields event loop to pending UI tasks (e.g. extension popup clicks).
 * Uses native `scheduler.yield()` when available (Chromium 115+), falling back to `setTimeout(0)`.
 */
export async function yieldToMain(): Promise<void> {
  if (typeof (globalThis as any).scheduler?.yield === "function") {
    return (globalThis as any).scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export interface RunLock {
  <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  getDeadLetterCount(): number;
  getStuckCount(): number;
  reset(): void;
}

/**
 * Per-subsystem execution tails for ONNX Runtime locks.
 *
 * ONNX Runtime Web's WASM backend is non-reentrant across sessions in the
 * same thread ("Session already started" is raised by the per-worker `$c`
 * guard). That constraint is *per model runtime*, not per JS context: two
 * different models (detection, OCR, gate, LaMa) are independent sessions and
 * can run concurrently, while two runs of the *same* session must serialize.
 *
 * In practice the WebGPU (JSEP) backend is shared by every session and is not
 * reentrant ("Session already started"), so all inference locks now share one
 * tail (`createRunLock`'s `tailKey`). Parallel pages still overlap their
 * network/LLM work; only on-device model runs take turns.
 *
 * `reset()` on any lock clears only that subsystem's tail, so a recovery hook
 * cannot stall an unrelated stage.
 */
const ortTails = new Map<string, Promise<unknown>>();
/** Global session-creation lock (lazy: `ortTails` must exist first). */
let sessionCreateLock: RunLock | undefined;

/**
 * Deadline starters keyed by job signal. Queue wait behind other pages' model
 * runs must not count against a job's budget, so a deadline can ask to start
 * only when its task first acquires the inference lock.
 */
const deadlineStarters = new WeakMap<AbortSignal, () => void>();

export function deferDeadlineStart(signal: AbortSignal, start: () => void): void {
  deadlineStarters.set(signal, start);
}

function tailFor(subsystem: string): Promise<unknown> {
  return ortTails.get(subsystem) ?? Promise.resolve();
}

/** Max time one task may own the tail before the next may start. */
export const LOCK_HOLD_MAX_MS = 90_000;

/**
 * FIFO promise serializer with dead-letter isolation.
 * Prevents concurrent inference runs on non-reentrant ONNX sessions.
 * One task rejection never breaks or stalls subsequent tasks in chain.
 */
export function createRunLock(
  subsystem = "core",
  // All inference shares ONE tail. ORT's WebGPU (JSEP) backend is global and
  // throws "Session already started" when any two sessions run at once — the
  // per-model tails above let page B's detection overlap page A's OCR once
  // pages ran in parallel. `subsystem` stays for logs; a lock whose tasks
  // are called from inside inference tasks (session creation) must pass its
  // own key or it deadlocks.
  tailKey = "ort-run",
  holdMaxMs = LOCK_HOLD_MAX_MS,
): RunLock {
  let deadLetters = 0;
  let stuck = 0;

  const lock = function runExclusive<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    // Resolved by the watchdog; raced against the task so the tail can move on.
    let fire!: () => void;
    const watchdog = new Promise<void>((r) => (fire = r));
    // ponytail: unbounded queue; upgrade to bounded semaphore if memory spikes under burst.
    const run = () => {
      // A job whose deadline already fired must not START. ONNX Web offers no
      // abort hook for a run in progress, so this pre-flight check is the only
      // cancellation available - and it is what stops an abandoned page from
      // spending inference that every later page then queues behind.
      if (signal?.aborted) {
        throw new DOMException(`Cancelled before start (${subsystem})`, "AbortError");
      }
      const start = signal && deadlineStarters.get(signal);
      if (start) {
        deadlineStarters.delete(signal);
        start(); // first acquisition wins
      }
      const t0 = Date.now();
      // An ORT run cannot be aborted; a hung one must not own the tail forever.
      const timer = setTimeout(() => {
        stuck++;
        console.error(
          `[lock:${subsystem}] task still running after ${Math.round((Date.now() - t0) / 1000)}s — releasing the inference lock so other pages can proceed (the hung run continues in the background)`,
        );
        fire();
      }, holdMaxMs);
      const p = task();
      const done = () => clearTimeout(timer);
      p.then(done, done);
      return p;
    };
    const tail = tailFor(tailKey);
    const result = tail.then(run, run);
    ortTails.set(
      tailKey,
      Promise.race([result, watchdog]).catch((err) => {
        // Cancellation is an expected outcome of a bounded job, not a fault.
        if ((err as Error | undefined)?.name === "AbortError") return;
        deadLetters++;
        console.error(`[dead-letter:${subsystem}] (#${deadLetters}) Task rejected:`, err);
      }),
    );
    return result;
  } as RunLock;

  lock.getDeadLetterCount = () => deadLetters;
  lock.getStuckCount = () => stuck;
  lock.reset = () => {
    ortTails.delete(tailKey);
    deadLetters = 0;
    stuck = 0;
  };

  return lock;
}
