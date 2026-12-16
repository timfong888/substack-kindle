// Pure helpers for turning what a user types (a Substack handle, a post URL, a
// custom domain) into candidate RSS/Atom feed URLs, and for reading a fetched
// document. No I/O here; subscriptions.ts does the fetching.

const PRIVATE_HOST =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|\[.*\]|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;

/** A handle like "bytebytego": letters, digits and hyphens, no dot. */
const SUBSTACK_HANDLE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

function publicHttpUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // The digest runner fetches https only; publishers all serve it, so upgrade.
  if (url.protocol === "http:") url.protocol = "https:";
  // Strip trailing dot: DNS treats "localhost." as "localhost", bypassing the check below.
  const hostname = url.hostname.replace(/\.$/, "");
  if (!hostname.includes(".") || PRIVATE_HOST.test(hostname)) return null;
  return url;
}

/**
 * URLs to try, best first. Substack publications (subdomain or custom domain)
 * serve their feed at `/feed`; anything else may advertise one in its HTML, so
 * the page itself is the fallback candidate.
 */
export function candidateFeedUrls(input: string): string[] {
  const raw = input.trim();
  if (!raw) return [];
  if (SUBSTACK_HANDLE.test(raw)) return [`https://${raw.toLowerCase()}.substack.com/feed`];
  const url = publicHttpUrl(raw);
  if (url === null) return [];
  url.hash = "";
  const origin = `${url.protocol}//${url.host}`;
  if (/\/feed\/?$/.test(url.pathname)) return [url.toString()];
  const page = url.toString();
  return page === `${origin}/feed` ? [page] : [`${origin}/feed`, page];
}

/**
 * True when the start of a document is an RSS feed. Atom is refused: the digest
 * runner reads RSS only (every Substack feed is RSS), so an Atom subscription
 * would be saved but never deliver.
 */
export function looksLikeFeed(body: string): boolean {
  return body.slice(0, 2000).toLowerCase().includes("<rss");
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

function decode(text: string): string {
  return text
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&(amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m])
    .trim();
}

/** The feed's own title (the first <title>, which precedes any item), or null. */
export function feedTitle(body: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body);
  const title = m ? decode(m[1].trim()) : "";
  return title || null;
}

/** RSS/Atom `<link rel="alternate">` targets in an HTML page, resolved to absolute URLs. */
export function findAlternateFeeds(html: string, pageUrl: string): string[] {
  const found: string[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/rel\s*=\s*["']?alternate/i.test(tag)) continue;
    if (!/type\s*=\s*["']?application\/rss\+xml/i.test(tag)) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    try {
      const resolved = new URL(href, pageUrl);
      const safe = publicHttpUrl(resolved.toString());
      if (safe !== null) found.push(safe.toString()); // http alternates upgraded to https
    } catch {
      // ignore malformed hrefs
    }
  }
  return found;
}

/** Re-checks a URL (e.g. a redirect target) before it is fetched: public https only. */
export function isPublicHttpUrl(raw: string): boolean {
  return raw.startsWith("https://") && publicHttpUrl(raw) !== null;
}
