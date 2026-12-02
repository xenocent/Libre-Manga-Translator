import { describe, expect, it } from "bun:test";

// Modules import `#imports` / Svelte, so assert on source.
const read = (p: string) => Bun.file(new URL(`../../${p}`, import.meta.url)).text();
const body = (src: string, sig: string, n = 700) => {
  const i = src.indexOf(sig);
  expect(i).toBeGreaterThan(-1);
  return src.slice(i, i + n);
};

describe("page failure handling", () => {
  it("auto enqueue skips failed pages; manual start/restart clear the mark", async () => {
    const src = await read("src/entrypoints/content/auto-translate.ts");
    expect(body(src, "  enqueue(")).toContain("this.failed.has(img)");
    expect(body(src, "  start(img")).toContain("this.failed.delete(img)");
    expect(body(src, "  restart(img")).toContain("this.failed.delete(img)");
    expect(body(src, "  stateOf(", 400)).toContain('return "failed"');
  });

  it("detection-failure branch reports lmt:page-error instead of opening the editor in auto/skip mode", async () => {
    const src = await read("src/lib/components/Overlay.svelte");
    expect(body(src, "async function failAutoPage", 1500)).toContain("lmt:page-error");
    const branch = body(src, "if (!Array.isArray(rawBboxes))", 1500);
    expect(branch.indexOf("failAutoPage(")).toBeGreaterThan(-1);
    expect(branch.indexOf("failAutoPage(")).toBeLessThan(branch.indexOf('mode = "refining"'));
  });

  it("index wires lmt:page-error to the queue and pill shows the failed state", async () => {
    expect(await read("src/entrypoints/content/index.ts")).toContain("lmt:page-error");
    const pill = await read("src/lib/components/FloatingTrigger.svelte");
    expect(pill).toContain("Fix boxes");
    expect(pill).toContain("friendlyPageError(");
  });
});
