import { describe, it, expect } from "bun:test";

const source = await Bun.file(
  new URL("../../src/lib/components/FloatingTrigger.svelte", import.meta.url),
).text();

describe("FloatingTrigger pill", () => {
  it("no longer anchors to the viewport's top-right (aggregate mode removed)", () => {
    expect(source).not.toContain("right: 16px");
    expect(source).not.toMatch(/aggOnly/);
  });

  it("only renders the pill when a page target exists", () => {
    const pillVisible = source.match(/let pillVisible = \$derived\(([\s\S]*?)\);/);
    expect(pillVisible).toBeTruthy();
    expect(pillVisible![1]).toContain("displayTarget");
  });

  it("clamps the per-page y position against the page's bottom edge", () => {
    const updatePosition = source.match(
      /function updatePosition\(\)[\s\S]*?\n  \}/,
    );
    expect(updatePosition).toBeTruthy();
    expect(updatePosition![0]).toContain("rect.bottom");
    expect(updatePosition![0]).toContain("clampY");
  });
});
