import { describe, it, expect } from "bun:test";

const read = (p: string) => Bun.file(new URL(`../../${p}`, import.meta.url)).text();

describe("dry-run debug mode", () => {
  it("content script reads the dry-run flag and fills ABCDE", async () => {
    const src = await read("src/entrypoints/content/index.ts");
    expect(src).toContain("local:debug-dry-run");
    expect(src).toContain('"ABCDE"');
  });

  it("DebugPanel exposes a dry-run toggle", async () => {
    const src = await read("src/lib/components/settings/DebugPanel.svelte");
    expect(src).toContain("local:debug-dry-run");
  });
});
