import { describe, expect, it } from "bun:test";

// Source-assertion style: content modules import `#imports`, which has no
// side-effect-free runtime in bun, so we assert on the shipped text.
const read = (p: string) => Bun.file(p).text();
const body = (src: string, sig: string) => {
  const i = src.indexOf(sig);
  expect(i).toBeGreaterThan(-1);
  return src.slice(i, i + 1500);
};

describe("CPU mode", () => {
  it("offscreen reports its backend on request", async () => {
    const src = await read("src/entrypoints/offscreen/main.ts");
    expect(body(src, 'msg.type === "OFFSCREEN_GPU_STATUS"')).toContain("detectBackend()");
  });

  it("background forwards GPU_STATUS to the offscreen document", async () => {
    const src = await read("src/entrypoints/background/index.ts");
    expect(body(src, 'msg.type === "GPU_STATUS"')).toContain(
      'sendMessage({ type: "OFFSCREEN_GPU_STATUS" })',
    );
  });

  it("applyCap forces concurrency 1 when the backend is wasm", async () => {
    const src = await read("src/entrypoints/content/auto-translate.ts");
    expect(body(src, "private async applyCap")).toMatch(/===\s*"wasm"\s*\?\s*1/s);
  });

  it("readout warns the user when running on CPU", async () => {
    const src = await read("src/lib/components/Sidebar.svelte");
    expect(src).toContain("CPU mode — GPU unavailable, slow");
  });
});
