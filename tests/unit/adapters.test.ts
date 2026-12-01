import { describe, it, expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { COMMUNITY_RULES } from "../../src/lib/adapters";

describe("COMMUNITY_RULES integrity", () => {
  it("includes trusted core rules", () => {
    const ids = COMMUNITY_RULES.map((r) => r.id);
    expect(ids).toContain("mangadex");
    expect(ids).toContain("nhentai");
  });

  it("ensures all regex patterns are syntactically valid", () => {
    for (const rule of COMMUNITY_RULES) {
      expect(() => new RegExp(rule.seriesName.regex)).not.toThrow();
      expect(() => new RegExp(rule.chapterId.regex)).not.toThrow();
      expect(() => new RegExp(rule.pageIndex.regex)).not.toThrow();
    }
  });

  it("correctly extracts metadata using mangadex rule", () => {
    const rule = COMMUNITY_RULES.find((r) => r.id === "mangadex");
    expect(rule).toBeDefined();

    const title = "Chapter 1 - Frieren at the Funeral - MangaDex";
    const path = "/chapter/abc-123-def/4";

    const titleMatch = title.match(new RegExp(rule!.seriesName.regex));
    expect(titleMatch).not.toBeNull();
    expect(titleMatch![1]?.trim()).toBe("Frieren at the Funeral");

    const chapterMatch = path.match(new RegExp(rule!.chapterId.regex));
    expect(chapterMatch).not.toBeNull();
    expect(chapterMatch![1]).toBe("abc-123-def");

    const pageMatch = path.match(new RegExp(rule!.pageIndex.regex));
    expect(pageMatch).not.toBeNull();
    expect(pageMatch![1]).toBe("4");
  });
});

describe("adapter registration", () => {
  const dir = join(import.meta.dir, "../../src/lib/adapters");

  it("registers rawkuma.net and manga-one.com", () => {
    const domains = COMMUNITY_RULES.map((r) => r.domain);
    expect(domains).toContain("rawkuma.net");
    expect(domains).toContain("manga-one.com");
  });

  it("index.ts imports every adapter file", () => {
    const src = readFileSync(join(dir, "index.ts"), "utf8");
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".ts") || f.startsWith("_") || f === "index.ts") continue;
      const base = f.slice(0, -3);
      if (!src.includes(`"./${base}"`)) throw new Error(`adapter not in index.ts: ${f}`);
    }
  });

  it("pins live-verified selectors", () => {
    const get = (d: string) => COMMUNITY_RULES.find((r) => r.domain === d)!;
    expect(get("manga-one.com").imageSelector).toContain('img[alt^="page_"]');
    expect(get("rawkuma.net").imageSelector).toBe("[data-image-data] img");
  });
});
