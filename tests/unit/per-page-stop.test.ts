import { describe, expect, it } from "bun:test";

// auto-translate.ts imports `#imports`, so assert on source instead.
const read = (p: string) => Bun.file(p).text();
const body = (src: string, sig: string) => {
  const i = src.indexOf(sig);
  expect(i).toBeGreaterThan(-1);
  return src.slice(i, i + 700);
};

describe("per-page stop", () => {
  it("auto enqueue skips stopped pages; manual start and restart clear the mark", async () => {
    const src = await read("src/entrypoints/content/auto-translate.ts");
    expect(body(src, "  enqueue(")).toContain("this.stopped.has(img)");
    expect(body(src, "  start(img")).toContain("this.stopped.delete(img)");
    expect(body(src, "  restart(img")).toContain("this.stopped.delete(img)");
    expect(body(src, "  enqueueManual(")).toContain("this.queue.start(");
  });

  it("readout no longer carries queue-control buttons", async () => {
    expect(await read("src/lib/components/Sidebar.svelte")).not.toContain("lmt:queue-control");
    expect(await read("src/entrypoints/content/index.ts")).not.toContain("lmt:queue-control");
  });
});
