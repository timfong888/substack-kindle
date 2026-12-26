"use node";

import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get, type RequestOptions } from "node:https";
import { isIP, type LookupFunction, type TcpNetConnectOpts } from "node:net";
import { TextDecoder } from "node:util";
import { v } from "convex/values";
import ipaddr from "ipaddr.js";
import { internalAction } from "./_generated/server";
import { candidateFeedUrls, feedTitle, findAlternateFeeds, isPublicHttpUrl, looksLikeFeed } from "./feeds";

const FETCH_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;

type Feed = { feedUrl: string; title: string };
type Hop = { location: string } | { body: string };

function isPublicAddress(address: string): boolean {
  const ip = ipaddr.process(address);
  // IPv4-mapped IPv6 addresses are classified as IPv4. For native IPv6,
  // require currently allocated global unicast space as well as a non-special range.
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20);
}

async function requestHop(url: URL, signal: AbortSignal): Promise<Hop | null> {
  const hostname = url.hostname.replace(/\.$/, "");
  const family = isIP(hostname);
  // Node skips the lookup callback for literal addresses; vet them here too.
  const resolved = family ? [{ address: hostname, family }] : await lookup(url.hostname, { all: true });
  signal.throwIfAborted();
  const addresses = resolved.filter(({ address }) => isPublicAddress(address));
  if (addresses.length === 0) return null;

  const pinnedLookup: LookupFunction = (_host, options, callback) => {
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
    const eligible = family ? addresses.filter((record) => record.family === family) : addresses;
    const first = eligible[0];
    if (!first) callback(Object.assign(new Error("No public address for the requested family"), { code: "ENOTFOUND" }), "");
    else if (options.all) callback(null, eligible);
    else callback(null, first.address, first.family);
  };

  // The URL still controls the HTTP Host header and TLS verifies its hostname.
  // Disable connection reuse so each hop connects using its own pinned addresses.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const options: RequestOptions & Pick<TcpNetConnectOpts, "autoSelectFamily"> = {
      agent: false,
      autoSelectFamily: true,
      lookup: pinnedLookup,
      servername: family ? undefined : hostname,
      rejectUnauthorized: true,
      signal,
      headers: {
        Accept: "application/rss+xml, application/atom+xml, text/html;q=0.8",
        "Accept-Encoding": "identity",
      },
    };
    get(url, options, resolve).on("error", reject);
  });
  try {
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      return response.headers.location ? { location: response.headers.location } : null;
    }
    if (status < 200 || status >= 300) return null;
    const encoding = response.headers["content-encoding"];
    if (encoding && encoding.toLowerCase() !== "identity") return null;
    if (Number(response.headers["content-length"]) > MAX_BODY_BYTES) return null;

    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY_BYTES) return null;
      body += decoder.decode(chunk, { stream: true });
    }
    return { body: body + decoder.decode() };
  } finally {
    response.destroy();
  }
}

async function fetchHop(url: URL, timeout: number): Promise<Hop | null> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeout);
  });
  try {
    // OS DNS lookups are not abortable, but must not block discovery past the
    // deadline or start a connection if they complete after it.
    return await Promise.race([requestHop(url, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url: string, deadline: number): Promise<{ finalUrl: string; body: string } | null> {
  try {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isPublicHttpUrl(current.href) || current.username || current.password) return null;
      const timeout = Math.min(FETCH_TIMEOUT_MS, deadline - Date.now());
      if (timeout <= 0) return null;
      const result = await fetchHop(current, timeout);
      if (result === null) return null;
      if ("body" in result) return { finalUrl: current.href, body: result.body };
      if (hop < MAX_REDIRECTS) current = new URL(result.location, current);
    }
    return null;
  } catch {
    return null;
  }
}

/** First candidate that is a real feed (following one HTML page's alternate links). */
export async function resolveFeed(input: string, deadline = Infinity): Promise<Feed | null> {
  for (const candidate of candidateFeedUrls(input)) {
    if (Date.now() >= deadline) return null;
    const doc = await fetchText(candidate, deadline);
    if (doc === null) continue;
    if (looksLikeFeed(doc.body)) {
      return { feedUrl: doc.finalUrl, title: feedTitle(doc.body) ?? new URL(doc.finalUrl).host };
    }
    for (const alternate of findAlternateFeeds(doc.body, doc.finalUrl)) {
      if (Date.now() >= deadline) return null;
      const feed = await fetchText(alternate, deadline);
      if (feed !== null && looksLikeFeed(feed.body)) {
        return { feedUrl: feed.finalUrl, title: feedTitle(feed.body) ?? new URL(feed.finalUrl).host };
      }
    }
  }
  return null;
}

export const resolve = internalAction({
  args: { input: v.string(), deadline: v.optional(v.number()) },
  returns: v.union(v.null(), v.object({ feedUrl: v.string(), title: v.string() })),
  handler: (_ctx, { input, deadline }) => resolveFeed(input, deadline),
});
