import { describe, expect, it } from "bun:test";

const source = await Bun.file(
  new URL("../../src/lib/inpaint/lama.ts", import.meta.url),
).text();

function bodyOf(name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  let i = source.indexOf("{", start);
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  return source.slice(start, i + 1);
}

describe("lama lock", () => {
  it("fallbackLamaToWasm releases without re-acquiring the lock", () => {
    const body = bodyOf("fallbackLamaToWasm");
    expect(body).toContain("releaseLamaUnlocked(");
    expect(body).not.toContain("releaseLama(");
  });

  it("releaseLama wraps releaseLamaUnlocked in runExclusive", () => {
    const body = bodyOf("releaseLama");
    expect(body).toContain("runExclusive(");
    expect(body).toContain("releaseLamaUnlocked(");
  });
});
