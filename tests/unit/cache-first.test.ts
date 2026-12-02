import { describe, it, expect } from "bun:test";

const read = (p: string) => Bun.file(new URL(`../../${p}`, import.meta.url)).text();

describe("cache-first queue bypass", () => {
  it("index.ts exposes isPageCached that bails under the dry-run flag", async () => {
    const src = await read("src/entrypoints/content/index.ts");
    expect(src).toContain("async function isPageCached");
    // Dry run must not treat cached real text as a cache hit.
    expect(src).toContain("if (await storage.getItem<boolean>(DRY_RUN_KEY)) return false;");
    // It reads the same cache record the pipeline uses.
    expect(src).toContain("storage.getItem<PageCache>(cacheKey)");
    // Wired into the orchestrator.
    expect(src).toContain("autoTranslator.init(startTranslationPipeline, isPageCached)");
  });

  it("drain lets cached entries bypass the concurrency check", async () => {
    const src = await read("src/entrypoints/content/auto-translate.ts");
    // Drain no longer gates the whole loop on a free slot.
    expect(src).toContain("while (this.queue.length > 0) {");
    expect(src).toContain("const liveSlot = this.inFlight.size < this.concurrency;");
    // Live pages still need a free slot; cached ones do not.
    expect(src).toContain("if (!liveSlot && !item.cached) return;");
  });

  it("pickNext prefers cached entries first", async () => {
    const src = await read("src/entrypoints/content/auto-translate.ts");
    expect(src).toContain("private pickNext(liveSlot: boolean)");
    // Cached outranks live regardless of viewport distance.
    expect(src).toContain("const rank = item.cached ? 0 : 1;");
    expect(src).toContain("if (rank < bestRank || (rank === bestRank && dist < bestDist)) {");
  });
});
