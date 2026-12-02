/** Short plain-English reason for a failed page; raw text stays in the tooltip. */
export function friendlyPageError(raw: string | undefined): string {
  const msg = raw ?? "";
  const count = /Expected (\d+) items to match bubbles, received (\d+)/.exec(msg);
  if (count) return `Translation returned ${count[2]} items for ${count[1]} boxes`;
  const timeout = /Timed out after \d+s: (\S+)/.exec(msg);
  if (timeout) {
    if (/detect/i.test(timeout[1])) return "Detection timed out";
    if (/translat/i.test(timeout[1])) return "Translation timed out";
    return "Timed out";
  }
  if (/quota|rate.?limit|resource.?exhausted|too many requests|\b429\b/i.test(msg))
    return /gemini/i.test(msg) ? "Gemini rate limit, try again in a minute" : "Rate limit, try again in a minute";
  if (/overloaded|high demand|unavailable|\b503\b/i.test(msg)) return "Model is busy, try again soon";
  if (/api key/i.test(msg)) return "API key problem, check settings";
  if (!msg) return "Translation failed";
  return msg.length > 60 ? `${msg.slice(0, 57)}…` : msg;
}
