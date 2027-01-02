// @vitest-environment node
import type { LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveFeed } from "./feedFetch";

const { dnsLookup, httpsGet } = vi.hoisted(() => ({ dnsLookup: vi.fn(), httpsGet: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));
vi.mock("node:https", () => ({ get: httpsGet }));

const publicAddresses = [
  { address: "93.184.216.34", family: 4 },
  { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
];
const feed = "<rss><channel><title>A café</title></channel></rss>";

type ResponseStream = PassThrough & { statusCode: number; headers: IncomingMessage["headers"] };

function response(statusCode = 200, headers: IncomingMessage["headers"] = {}): ResponseStream {
  return Object.assign(new PassThrough(), { statusCode, headers });
}

function serve(handler: (url: URL, options: RequestOptions) => ResponseStream) {
  httpsGet.mockImplementation((url: URL, options: RequestOptions, callback) => {
    const body = handler(url, options);
    options.signal?.addEventListener("abort", () => body.destroy(new Error("aborted")));
    queueMicrotask(() => callback(body));
    return body;
  });
}

beforeEach(() => {
  dnsLookup.mockReset().mockResolvedValue(publicAddresses);
  httpsGet.mockReset();
});

afterEach(() => vi.useRealTimers());

test("connects only to the vetted addresses and retains the URL hostname for TLS", async () => {
  dnsLookup.mockResolvedValueOnce([...publicAddresses, { address: "10.0.0.1", family: 4 }]);
  serve((url, options) => {
    expect(url.hostname).toBe("news.example");
    expect(options.servername).toBe("news.example");
    expect(options.rejectUnauthorized).toBe(true);
    const result = vi.fn();
    options.lookup!(url.hostname, { all: true }, result);
    expect(result).toHaveBeenCalledWith(null, publicAddresses);
    const single = vi.fn();
    options.lookup!(url.hostname, { family: 6 }, single);
    expect(single).toHaveBeenCalledWith(null, publicAddresses[1].address, 6);
    const body = response();
    // Split the UTF-8 character between writes.
    const bytes = Buffer.from(feed);
    const split = bytes.indexOf(0xc3) + 1;
    body.write(bytes.subarray(0, split));
    setImmediate(() => body.end(bytes.subarray(split)));
    return body;
  });
  expect(await resolveFeed("https://news.example/feed")).toEqual({
    feedUrl: "https://news.example/feed",
    title: "A café",
  });
  expect(dnsLookup).toHaveBeenCalledTimes(1);
});

test.each<LookupAddress>([
  { address: "127.0.0.1", family: 4 },
  { address: "100.64.0.7", family: 4 },
  { address: "169.254.0.1", family: 4 },
  { address: "224.0.0.1", family: 4 },
  { address: "::ffff:192.168.0.1", family: 6 },
  { address: "fc00::1", family: 6 },
  { address: "fe80::1", family: 6 },
])("does not connect when DNS yields only non-public $address", async (result) => {
  dnsLookup.mockResolvedValueOnce([result]);
  expect(await resolveFeed("https://news.example/feed")).toBeNull();
  expect(httpsGet).not.toHaveBeenCalled();
});

test("drops a redirect body and resolves the new hostname before following it", async () => {
  const redirect = response(302, { location: "https://other.example/feed" });
  serve((url) => url.hostname === "news.example" ? redirect : response().end(feed));
  expect(await resolveFeed("https://news.example/feed")).toEqual({
    feedUrl: "https://other.example/feed",
    title: "A café",
  });
  expect(redirect.destroyed).toBe(true);
  expect(dnsLookup.mock.calls.map(([host]) => host)).toEqual(["news.example", "other.example"]);
});

test("refuses to connect when a redirect hostname has no public address", async () => {
  dnsLookup.mockResolvedValueOnce(publicAddresses).mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
  const redirect = response(302, { location: "https://other.example/feed" });
  serve(() => redirect);
  expect(await resolveFeed("https://news.example/feed")).toBeNull();
  expect(redirect.destroyed).toBe(true);
  expect(httpsGet).toHaveBeenCalledTimes(1);
});

test("a Substack handle resolves to the publication's HTTPS feed", async () => {
  serve(() => response().end(feed));
  expect(await resolveFeed("bytebytego")).toEqual({
    feedUrl: "https://bytebytego.substack.com/feed",
    title: "A café",
  });
  expect(dnsLookup.mock.calls.map(([host]) => host)).toEqual(["bytebytego.substack.com"]);
});

test("does not follow an HTTP redirect", async () => {
  const redirect = response(302, { location: "http://other.example/feed" });
  serve(() => redirect);
  expect(await resolveFeed("https://news.example/feed")).toBeNull();
  expect(redirect.destroyed).toBe(true);
  expect(dnsLookup.mock.calls.map(([host]) => host)).toEqual(["news.example"]);
});

test("discovers an alternate RSS link after a missing conventional feed", async () => {
  serve((url) => {
    if (url.pathname === "/feed") return response(404);
    if (url.pathname === "/") {
      return response().end('<html><link rel="alternate" type="application/rss+xml" href="/rss.xml">');
    }
    return response().end(feed);
  });
  expect(await resolveFeed("news.example")).toEqual({
    feedUrl: "https://news.example/rss.xml",
    title: "A café",
  });
});

test("stops reading and destroys a headerless feed exceeding the byte limit", async () => {
  const body = response();
  body.write(feed);
  serve(() => body);
  const done = resolveFeed("https://news.example/feed");
  // Keep the response open. Its length in characters is below the byte cap.
  const chunk = Buffer.from("é".repeat(1_000));
  for (let i = 0; i < 1_000 && !body.destroyed; i++) {
    if (body.write(chunk)) continue;
    await new Promise<void>((resolve) => {
      const ready = () => {
        body.off("drain", ready);
        body.off("close", ready);
        resolve();
      };
      body.once("drain", ready);
      body.once("close", ready);
    });
  }
  expect(await done).toBeNull();
  expect(body.destroyed).toBe(true);
}, 1_000);

test("allows a feed that ends at the exact byte limit", async () => {
  serve(() => response().end(feed.padEnd(2_000_000 - (Buffer.byteLength(feed) - feed.length))));
  expect(await resolveFeed("https://news.example/feed")).toMatchObject({ title: "A café" });
});

test("aborts an open response at the deadline", async () => {
  vi.useFakeTimers();
  const body = response();
  body.write(feed);
  serve(() => body);
  const done = resolveFeed("https://news.example/feed");
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await done).toBeNull();
  expect(body.destroyed).toBe(true);
});

test("uses the remaining discovery budget and does not try a fallback after it expires", async () => {
  vi.useFakeTimers();
  const body = response();
  body.write(feed);
  serve(() => body);
  const done = resolveFeed("news.example", Date.now() + 100);
  await vi.advanceTimersByTimeAsync(100);
  expect(await done).toBeNull();
  expect(body.destroyed).toBe(true);
  expect(httpsGet).toHaveBeenCalledTimes(1);
});

test("returns at the deadline if DNS is pending and never connects after it completes", async () => {
  vi.useFakeTimers();
  let complete!: (addresses: LookupAddress[]) => void;
  dnsLookup.mockReturnValueOnce(new Promise<LookupAddress[]>((resolve) => { complete = resolve; }));
  const done = resolveFeed("https://news.example/feed");
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await done).toBeNull();
  complete(publicAddresses);
  await vi.advanceTimersByTimeAsync(0);
  expect(httpsGet).not.toHaveBeenCalled();
});
