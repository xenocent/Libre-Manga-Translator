// Manga One - https://manga-one.com
// Canvas-based reader. Chapter URLs: /manga/<id>/chapter/<id>
// Query params carry pagination (type, sort_type, page, limit).
// Canvas elements render the page artwork; selectors below target the
// common wrapper patterns for this platform. Adjust after inspecting DOM.

export default {
  id: "manga-one",
  domain: "manga-one.com",
  seriesName: {
    regex: "\\/manga\\/([\\w-]+)\\/chapter",
    source: "path",
  },
  chapterId: {
    regex: "\\/chapter\\/([\\w-]+)",
    source: "path",
  },
  pageIndex: {
    regex: "[?&]page=(\\d+)",
    source: "hash",
  },
  containerSelector: "[class*=\"chapter\" i], [class*=\"reader\" i], [class*=\"viewer\" i], main",
  // Reader moved from canvas to <img alt="page_N" src="blob:…"> (CSS-module
  // class names are hashed, so key on the alt). Canvas kept for older builds.
  imageSelector: "img[alt^=\"page_\"], canvas",
  pillPosition: "bottom-left",
  toolbarPosition: "bottom-left",
} satisfies SiteRule;
