import { describe, expect, it } from "bun:test";
import { friendlyPageError } from "../../src/lib/page-error";

describe("friendlyPageError", () => {
  it("condenses a bubble-count mismatch", () => {
    expect(
      friendlyPageError("Expected 11 items to match bubbles, received 15"),
    ).toBe("Translation returned 15 items for 11 boxes");
  });

  it("maps a detection timeout", () => {
    expect(friendlyPageError("Timed out after 30s: DETECT_TEXT_BUBBLES")).toBe(
      "Detection timed out",
    );
  });

  it("maps a Gemini quota error to the rate-limit hint", () => {
    expect(
      friendlyPageError("Gemini API Error: You exceeded your current quota"),
    ).toBe("Gemini rate limit, try again in a minute");
  });

  it("falls back for empty / undefined input", () => {
    expect(friendlyPageError(undefined)).toBe("Translation failed");
    expect(friendlyPageError("")).toBe("Translation failed");
  });

  it("truncates a long unknown message to 58 chars ending in an ellipsis", () => {
    const long = "x".repeat(100);
    const out = friendlyPageError(long);
    expect(out.length).toBe(58);
    expect(out.endsWith("…")).toBe(true);
  });
});
