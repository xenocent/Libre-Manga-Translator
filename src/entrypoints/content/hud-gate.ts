/**
 * Whether this tab shows the translation HUD (hover pill, progress readout,
 * settings gear).
 *
 * Shown only where translation is wanted: a saved site (even with
 * auto-translate off), any site when auto-translate is on with scope "Every
 * site", or a tab where the user pressed "Show translation bar on this page" in
 * the toolbar popup. Elsewhere (Instagram, WhatsApp, Google) nothing appears.
 *
 * The scope key holds a plain string ("domain" | "global") as written by
 * AutoTranslateToggle; an earlier gate read it as an object, so its scope check
 * was always wrong. Unset scope means "domain", matching the orchestrator.
 */

import { writable } from "svelte/store";
import { storage } from "#imports";
import {
  AUTO_DOMAINS_KEY,
  AUTO_SCOPE_KEY,
  isHudAllowed,
  type HudInputs,
} from "./auto-translate-scope";

const AUTO_ENABLED_KEY = "sync:auto-translate";

export const hudEnabled = writable<boolean>(false);

const state: HudInputs = {
  host: "",
  autoEnabled: false,
  scope: undefined,
  domains: undefined,
  manual: false,
};

function publish(): void {
  hudEnabled.set(isHudAllowed(state));
}

/** Reads and watches the settings that decide the HUD; returns a disposer. */
export function initHudGate(): () => void {
  state.host = location.hostname;
  void Promise.all([
    storage.getItem<boolean>(AUTO_ENABLED_KEY),
    storage.getItem<unknown>(AUTO_SCOPE_KEY),
    storage.getItem<Record<string, boolean>>(AUTO_DOMAINS_KEY),
  ]).then(([enabled, scope, domains]) => {
    state.autoEnabled = enabled ?? false;
    state.scope = scope;
    state.domains = domains;
    publish();
  });
  const unwatch = [
    storage.watch<boolean>(AUTO_ENABLED_KEY, (v) => {
      state.autoEnabled = v ?? false;
      publish();
    }),
    storage.watch<unknown>(AUTO_SCOPE_KEY, (v) => {
      state.scope = v;
      publish();
    }),
    storage.watch<Record<string, boolean>>(AUTO_DOMAINS_KEY, (v) => {
      state.domains = v;
      publish();
    }),
  ];
  return () => unwatch.forEach((u) => u());
}

/** Per-tab manual override from the toolbar popup; not persisted. */
export function setManualHud(on: boolean): void {
  state.manual = on;
  publish();
}
