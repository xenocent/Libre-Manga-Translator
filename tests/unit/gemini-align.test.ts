import { describe, expect, it } from "bun:test";
import { alignByBox } from "../../src/lib/gemini/align";

describe("alignByBox", () => {
  it("drops extra items beyond the box count and orders by box", () => {
    const items = [
      ...Array.from({ length: 11 }, (_, i) => ({
        box: i + 1,
        source: `s${i + 1}`,
        translation: `t${i + 1}`,
      })),
      { box: 12, source: "ONE PIECE", translation: "ONE PIECE" },
      { box: 13, source: "Chapter 1200", translation: "Chapter 1200" },
      { box: 14, source: "x", translation: "x" },
      { box: 15, source: "y", translation: "y" },
    ];
    const result = alignByBox({ items }, 11);
    expect(result).not.toBeNull();
    expect(result!.translations).toHaveLength(11);
    expect(result!.translations[0]).toBe("t1");
    expect(result!.translations[10]).toBe("t11");
    expect(result!.sourceTexts[0]).toBe("s1");
  });

  it("places items by box number regardless of order", () => {
    const result = alignByBox(
      {
        items: [
          { box: 2, source: "s2", translation: "t2" },
          { box: 1, source: "s1", translation: "t1" },
        ],
      },
      2,
    );
    expect(result!.translations).toEqual(["t1", "t2"]);
  });

  it("fills a missing box with an empty string", () => {
    const result = alignByBox({ items: [{ box: 1, source: "s1", translation: "t1" }] }, 3);
    expect(result!.translations).toEqual(["t1", "", ""]);
  });

  it("keeps the first item on a duplicate box", () => {
    const result = alignByBox(
      {
        items: [
          { box: 1, source: "first", translation: "first" },
          { box: 1, source: "second", translation: "second" },
        ],
      },
      2,
    );
    expect(result!.translations[0]).toBe("first");
  });

  it("passes through the legacy positional shape when lengths match", () => {
    const data = { translations: ["a", "b"], sourceTexts: ["sa", "sb"] };
    expect(alignByBox(data, 2)).toEqual({
      translations: ["a", "b"],
      sourceTexts: ["sa", "sb"],
    });
  });

  it("ignores a legacy shape of the wrong length", () => {
    expect(alignByBox({ translations: ["a", "b"] }, 3)).toBeNull();
  });

  it("returns null on garbage", () => {
    expect(alignByBox(null, 3)).toBeNull();
    expect(alignByBox("nope", 3)).toBeNull();
    expect(alignByBox({}, 3)).toBeNull();
    expect(alignByBox({ items: "not an array" }, 3)).toBeNull();
  });

  it("passes context through unchanged", () => {
    const context = { summary: "a summary", dictionary: "None" };
    const result = alignByBox({ items: [], context }, 1);
    expect(result!.context).toBe(context);
  });
});
