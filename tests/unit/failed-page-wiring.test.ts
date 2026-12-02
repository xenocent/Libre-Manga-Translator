import { describe, expect, it } from "bun:test";

// Content scripts import browser-extension globals, so assert on their source.
const read = (p: string) => Bun.file(new URL(`../../${p}`, import.meta.url)).text();

describe("failed page wiring", () => {
  it("wires fix-boxes, cache state and the cache prop in index.ts", async () => {
    const src = await read("src/entrypoints/content/index.ts");
    expect(src).toContain('"lmt:fix-boxes"');
    expect(src).toContain("clearPageFailed(");
    expect(src).toContain("isCached:");

    const start = src.indexOf("async function startTranslationPipeline");
    const slice = src.slice(start, start + 2500);
    expect(slice.indexOf('=== "failed"')).toBeGreaterThan(-1);
    // The first back-to-refine belongs to the finished-page branch above; the
    // failed check must come before the one for a still-alive existing overlay.
    expect(slice.indexOf('=== "failed"')).toBeLessThan(
      slice.lastIndexOf("lmt:back-to-refine"),
    );
  });

  it("exposes clearFailed on the queue", async () => {
    const src = await read("src/entrypoints/content/auto-translate.ts");
    const start = src.indexOf("clearFailed(img");
    const slice = src.slice(start);
    expect(slice).toContain("this.failed.delete(img)");
  });
});
