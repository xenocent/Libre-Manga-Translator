import { describe, expect, it } from "bun:test";
import { isHudAllowed, type HudInputs } from "../../src/entrypoints/content/auto-translate-scope";

// The user's rule: gear/HUD shows when auto-translate is on, or the site is
// whitelisted; otherwise nothing. The popup can force it on for one tab.
const base: HudInputs = {
  host: "www.instagram.com",
  autoEnabled: false,
  domains: { "rawkuma.net": true, "manga-one.com": true },
  manual: false,
};

describe("HUD gate", () => {
  it("auto-translate off on a site that is not saved: hidden", () => {
    expect(isHudAllowed(base)).toBe(false);
  });

  it("auto-translate on: shown", () => {
    expect(isHudAllowed({ ...base, autoEnabled: true })).toBe(true);
  });

  it("saved site: shown even with auto-translate off", () => {
    expect(isHudAllowed({ ...base, host: "rawkuma.net" })).toBe(true);
    expect(isHudAllowed({ ...base, host: "manga-one.com" })).toBe(true);
  });

  it("removed from the saved list with auto-translate off: hidden again", () => {
    expect(isHudAllowed({ ...base, host: "rawkuma.net", domains: {} })).toBe(false);
  });

  it("popup manual toggle: shown on any tab", () => {
    expect(isHudAllowed({ ...base, manual: true })).toBe(true);
  });
});
