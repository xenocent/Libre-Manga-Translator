import { describe, expect, it } from "bun:test";

// Components import Svelte / `#imports`, so assert on their source.
const read = (p: string) => Bun.file(new URL(`../../${p}`, import.meta.url)).text();

describe("failed page UI", () => {
  it("Overlay keeps the detected boxes and offers a fix-boxes path", async () => {
    const src = await read("src/lib/components/Overlay.svelte");
    expect(src).toContain('| "failed"');
    expect(src).toContain('"lmt:fix-boxes"');
    expect(src).toContain('failAutoPage("No text found on this page")');
    const start = src.indexOf("async function failAutoPage");
    const fn = src.slice(start, src.indexOf("async function handleErrorDismiss", start));
    expect(fn).toContain('mode = "failed"');
    expect(fn).not.toContain("onClose()");
  });

  it("FloatingTrigger treats a saved restore as a single full bar", async () => {
    const src = await read("src/lib/components/FloatingTrigger.svelte");
    expect(src.indexOf("/saved|restor/i")).toBeGreaterThan(-1);
    expect(src.indexOf("/saved|restor/i")).toBeLessThan(src.indexOf("/translat/i"));
    expect(src).toContain("isSavedRestore");
    expect(src).toContain("canFixBoxes");
  });
});
