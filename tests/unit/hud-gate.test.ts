import { describe, expect, it } from "bun:test";
import { isHudAllowed, type HudInputs } from "../../src/entrypoints/content/auto-translate-scope";

const base: HudInputs = {
  host: "www.instagram.com",
  autoEnabled: false,
  scope: undefined,
  domains: { "rawkuma.net": true, "manga-one.com": true },
  manual: false,
};

describe("HUD gate", () => {
  it("hides on a site that is not saved", () => {
    expect(isHudAllowed(base)).toBe(false);
    expect(isHudAllowed({ ...base, autoEnabled: true, scope: "domain" })).toBe(false);
  });

  it("shows on a saved site even with auto-translate off", () => {
    expect(isHudAllowed({ ...base, host: "rawkuma.net" })).toBe(true);
    expect(isHudAllowed({ ...base, host: "manga-one.com", scope: "global" })).toBe(true);
  });

  it("hides again when the site is removed from the saved list", () => {
    expect(isHudAllowed({ ...base, host: "rawkuma.net", domains: {} })).toBe(false);
  });

  it("shows everywhere only with auto-translate on and scope 'Every site'", () => {
    expect(isHudAllowed({ ...base, autoEnabled: true, scope: "global" })).toBe(true);
    expect(isHudAllowed({ ...base, autoEnabled: false, scope: "global" })).toBe(false);
    // Legacy object-shaped scope value.
    expect(isHudAllowed({ ...base, autoEnabled: true, scope: { scope: "global" } })).toBe(true);
  });

  it("unset scope behaves as 'This site only'", () => {
    expect(isHudAllowed({ ...base, autoEnabled: true, scope: undefined })).toBe(false);
  });

  it("the popup's manual toggle shows it on any tab", () => {
    expect(isHudAllowed({ ...base, manual: true })).toBe(true);
  });
});
