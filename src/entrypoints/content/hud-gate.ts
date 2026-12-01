/**
 * Whether this tab shows the translation HUD (hover pill, progress readout,
 * settings gear). Rule (isHudAllowed): auto-translate on, or the site is
 * whitelisted; otherwise nothing — plus the popup's per-tab manual override.
 */

import { writable } from "svelte/store";
import { storage } from "#imports";
import { AUTO_DOMAINS_KEY, isHudAllowed, type HudInputs } from "./auto-translate-scope";

const AUTO_ENABLED_KEY = "sync:auto-translate";

export const hudEnabled = writable<boolean>(false);

const state: HudInputs = { host: "", autoEnabled: false, domains: undefined, manual: false };

function publish(): void {
  hudEnabled.set(isHudAllowed(state));
}

/** Reads and watches the settings that decide the HUD; returns a disposer. */
export function initHudGate(): () => void {
  state.host = location.hostname;
  void Promise.all([
    storage.getItem<boolean>(AUTO_ENABLED_KEY),
    storage.getItem<Record<string, boolean>>(AUTO_DOMAINS_KEY),
  ]).then(([enabled, domains]) => {
    state.autoEnabled = enabled ?? false;
    state.domains = domains;
    publish();
  });
  const unwatch = [
    storage.watch<boolean>(AUTO_ENABLED_KEY, (v) => {
      state.autoEnabled = v ?? false;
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
