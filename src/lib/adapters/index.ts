// Registry of per-site adapters. New adapter files MUST be added here
// (tests/unit/adapters.test.ts fails if one is missing).
// Only a type-only import of ../adapters (erased; no runtime cycle).
import type { SiteRule } from "../adapters";
import comick from "./comick.live";
import comix from "./comix.to";
import klmanga from "./klmanga.chat";
import mangaOne from "./manga-one.com";
import mangafire from "./mangafire.to";
import mgeko from "./mgeko.cc";
import rawkuma from "./rawkuma.net";
import sundayWebry from "./sunday-webry.com";
import weebcentral from "./weebcentral.com";

const all = [
  comick,
  comix,
  klmanga,
  mangaOne,
  mangafire,
  mgeko,
  rawkuma,
  sundayWebry,
  weebcentral,
];

// Cast: ambient SiteRule (wxt-env.d.ts) types positions as string.
export const ADAPTER_RULES = all.flat() as SiteRule[];
