# Site Adapters

Per-site adapters. Each file must be registered in `index.ts` (a unit test fails otherwise).

## Add a site

1. Copy `_example.ts` to `<site-domain>.ts` (e.g. `mangadex.ts`).
2. Fill in `seriesName`, `chapterId`, `pageIndex` - each with one capturing
   group, matching any manga on the site, not just one series. `source` is
   `title` (document.title), `path` (URL pathname), or `hash` (URL hash
   fragment including `#`, e.g. `#page=4`).
3. Import it and add it to the list in `index.ts`, then PR it.

## Rules

- File must `export default` a `SiteRule`, or `SiteRule[]` for multi-domain
  site families.
- Files starting with `_` are ignored (like `_example.ts`).
- The trusted core in `src/lib/adapters.ts` wins on domain conflicts - only
  add an adapter there if the site is long-trusted and stable.

## Draft the regex without writing it

Open any chapter on the target site, click the LMT icon, and use the
**AI rule generator** in Settings (Local, Gemini, or API). Paste the result
into your file and verify against a second series on the same site.
