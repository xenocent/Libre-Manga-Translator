import { DefaultConfig } from "./configs";

/**
 * Per-job execution budgets for heavy work forwarded to the offscreen
 * document (LMT-010 / LMT-027).
 *
 * The numbers live in `DefaultConfig` so they are one grep away; the
 * resolution lives here because it is pure, so the budget can be unit-tested
 * without importing the background service worker (`wxt/browser`).
 */
export interface JobTimeoutInput {
  /** Forwarded message type, without the `OFFSCREEN_` prefix. */
  type: string;
  /** `config.currentMode`: `webgpu` | `gemini` | `api`. */
  mode?: string | null;
  /** Text regions on the page. The API budget scales with this. */
  boxes?: number;
  /** Inpaint method: `quality` runs LaMa once per region. */
  method?: string | null;
}

export function resolveJobTimeout({
  type,
  mode,
  boxes = 0,
  method,
}: JobTimeoutInput): number {
  const regions = Number.isFinite(boxes) ? Math.max(0, Math.floor(boxes)) : 0;

  if (type === "INPAINT_IMAGE") {
    return method === "quality"
      ? Math.max(
          DefaultConfig.timeoutQualityInpaintMs,
          regions * DefaultConfig.timeoutQualityInpaintPerBoxMs,
        )
      : DefaultConfig.timeoutInpaintMs;
  }

  if (type === "TRANSLATE_IMAGE") {
    if (!mode || mode === "webgpu") return DefaultConfig.timeoutLocalTranslateMs;
    if (mode === "api") {
      // A page costs at least one round-trip and at most one correction, each
      // proportional to the number of boxes. Scaling beats a flat page budget
      // that cuts off a 40-box page mid-answer.
      return Math.max(
        DefaultConfig.timeoutApiTranslateMs,
        regions * DefaultConfig.timeoutApiTranslatePerBoxMs,
      );
    }
    return DefaultConfig.timeoutGeminiTranslateMs;
  }

  // DETECT_BBOX gets its own tight budget: detection is a single forward pass
  // that should answer in a few seconds. A page parked here is the "stuck on
  // Detecting text" case, so cap it hard instead of sharing the 90s short-job
  // budget. MAKE_SITE_RULE_AI and other short calls keep the short budget.
  if (type === "DETECT_BBOX") {
    return DefaultConfig.timeoutDetectMs;
  }

  // MAKE_SITE_RULE_AI and every other single short call.
  return DefaultConfig.timeoutShortJobMs;
}

/**
 * Background-side guard. The offscreen document replies (or throws) at
 * `budgetMs`; only a document that died mid-job stays silent past this, which
 * is the one case where freeing the semaphore before the work stopped is safe.
 * Offscreen jobs wait in the shared inference lock before their budget starts,
 * so the guard covers the worst queue: `queueDepth` jobs ahead, one budget each.
 */
export function resolveJobGuardTimeout(budgetMs: number, queueDepth = 1): number {
  return budgetMs * Math.max(1, queueDepth) + DefaultConfig.timeoutGuardGraceMs;
}
