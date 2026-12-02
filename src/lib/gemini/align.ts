/**
 * Aligns a Gemini answer to the detected boxes by box number.
 *
 * The model is asked for `{ items: [{ box, source, translation }] }` so an
 * answer carries its own slot. This drops extra items (text outside any box,
 * e.g. titles and credits the model transcribed anyway) and places each
 * remaining item at `box - 1`, instead of trusting array position. It still
 * accepts the legacy positional `{ translations, sourceTexts }` shape when its
 * length matches, so older behaviour keeps working.
 */

export interface AlignedByBox {
  translations: string[];
  sourceTexts: string[];
  context?: unknown;
}

/**
 * Pure, no browser imports so it is unit-testable in bun.
 *
 * Returns null when neither the `items` shape nor a legacy array of the exact
 * `boxCount` length is present; callers then validate the raw data as before.
 */
export function alignByBox(
  data: unknown,
  boxCount: number,
): AlignedByBox | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  const obj = data as Record<string, unknown>;
  const context =
    obj.context && typeof obj.context === "object" ? obj.context : undefined;

  if (Array.isArray(obj.items)) {
    return alignItems(obj.items, boxCount, context);
  }

  // Legacy positional shape: only trust it when it matches exactly.
  if (Array.isArray(obj.translations) && obj.translations.length === boxCount) {
    return {
      translations: obj.translations.map((t) =>
        typeof t === "string" ? t : t == null ? "" : String(t),
      ),
      sourceTexts: readSourceTexts(obj.sourceTexts, boxCount),
      ...(context !== undefined ? { context } : {}),
    };
  }

  return null;
}

function alignItems(
  items: unknown[],
  boxCount: number,
  context: unknown,
): AlignedByBox {
  const translations = new Array<string>(boxCount).fill("");
  const sources = new Array<string>(boxCount).fill("");
  const seen = new Set<number>();

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const box = (item as Record<string, unknown>).box;
    const index = toBoxIndex(box, boxCount);
    // Out-of-range boxes (text outside any bubble) are dropped.
    if (index === -1 || seen.has(index)) continue;
    seen.add(index);
    translations[index] = readString((item as Record<string, unknown>).translation);
    sources[index] = readString((item as Record<string, unknown>).source);
  }

  return {
    translations,
    sourceTexts: sources,
    ...(context !== undefined ? { context } : {}),
  };
}

/** 1-based box number to 0-based index, or -1 when out of range / non-integer. */
function toBoxIndex(raw: unknown, boxCount: number): number {
  // LLMs sometimes quote the number ("3").
  const box = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof box !== "number" || !Number.isInteger(box)) return -1;
  if (box < 1 || box > boxCount) return -1;
  return box - 1;
}

function readString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return String(value);
}

function readSourceTexts(value: unknown, boxCount: number): string[] {
  if (!Array.isArray(value)) return new Array<string>(boxCount).fill("");
  const out = value.slice(0, boxCount).map(readString);
  while (out.length < boxCount) out.push("");
  return out;
}
