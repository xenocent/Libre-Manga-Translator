import { describe, expect, it } from "bun:test";
import { retryWaitMs } from "../../src/lib/server/main";

/** Guard the Gemini retry policy without importing gemini/main (pulls onnxruntime). */
const geminiSource = await Bun.file(
  new URL("../../src/lib/gemini/main.ts", import.meta.url),
).text();
const configsSource = await Bun.file(
  new URL("../../src/lib/configs.ts", import.meta.url),
).text();

describe("retryWaitMs", () => {
  it("falls back to base·2^attempt without a provider hint", () => {
    expect(retryWaitMs(0, undefined, 2000)).toBe(2000);
    expect(retryWaitMs(2, undefined, 2000)).toBe(8000);
  });

  it("prefers the provider's Retry-After hint", () => {
    expect(retryWaitMs(0, 45000, 2000)).toBe(45000);
  });

  it("caps the wait at 60s", () => {
    expect(retryWaitMs(9, undefined, 2000)).toBe(60000);
  });
});

describe("gemini retry wiring", () => {
  it("uses the exponential wait and honours the job budget", () => {
    expect(geminiSource).toContain("retryWaitMs(");
    expect(geminiSource).toContain("timeoutGeminiTranslateMs");
  });

  it("retries more than once", () => {
    expect(configsSource).toMatch(/geminiMaxRetries: [3-9]/);
  });
});
