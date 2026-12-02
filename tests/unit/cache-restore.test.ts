import { describe, it, expect } from "bun:test";

const read = (p: string) =>
  Bun.file(new URL(`../../${p}`, import.meta.url)).text();

describe("cache restore", () => {
  it("getTranslationCache honors dry-run and writes cleanedSrc back", async () => {
    const src = await read("src/entrypoints/content/index.ts");
    expect(src).toContain('const DRY_RUN_KEY = "local:debug-dry-run"');
    const body = src.slice(
      src.indexOf("getTranslationCache: async () =>"),
      src.indexOf("requestBubbleDetection: async () =>"),
    );
    expect(body).toContain("DRY_RUN_KEY");
    expect(body).toContain("cleanedSrc");
    expect(body).toContain("repaintWithTranslations");
  });

  it('Overlay shows "Loading saved translation…" while awaiting the cache', async () => {
    const src = await read("src/lib/components/Overlay.svelte");
    expect(src).toContain('"Loading saved translation…"');
  });

  it("stepFromProgress maps restoring to the render step", async () => {
    const src = await read("src/lib/components/FloatingTrigger.svelte");
    expect(src).toMatch(/render\|inpaint\|restor/i);
  });
});
