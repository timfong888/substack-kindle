/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import * as newsletterText from "./newsletterText";
import { hmacHex, MAX_SKEW_MS } from "./pipeline";
import schema from "./schema";
import { modules } from "./test.setup";

const DAY = 86_400_000;
const MARKDOWN = "# Héllo\n\nStored body.";
// sha256 of the UTF-8 bytes: the Python runner's `hashlib.sha256(markdown.encode())`.
const HASH = "0a62adf1cbdb5ce361ce718583f87748285f99b87005d67da993d6e49b070b97";

const setup = () => convexTest(schema, modules);
type T = ReturnType<typeof convexTest>;

const files = (t: T) => t.run((ctx) => ctx.db.system.query("_storage").collect());
const rows = (t: T) => t.run((ctx) => ctx.db.query("newsletterTexts").collect());

beforeEach(() => vi.useFakeTimers({ now: Date.parse("2026-12-27T00:00:00Z") }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("newsletter text", () => {
  test("stores one file per content hash", async () => {
    const t = setup();
    const first = await t.action(internal.newsletterText.store, { markdown: MARKDOWN });
    const second = await t.action(internal.newsletterText.store, { markdown: MARKDOWN });

    expect(first).toBe(HASH);
    expect(second).toBe(HASH);
    expect(await files(t)).toHaveLength(1);
    expect(await rows(t)).toHaveLength(1);
  });

  test("replay returns the stored text in order without any network read", async () => {
    const t = setup();
    const a = await t.action(internal.newsletterText.store, { markdown: MARKDOWN });
    const b = await t.action(internal.newsletterText.store, { markdown: "second" });
    const fetch = vi.fn(() => Promise.reject(new Error("feed read")));
    vi.stubGlobal("fetch", fetch);

    expect(await t.action(internal.newsletterText.replay, { hashes: [b, a] })).toEqual([
      "second",
      MARKDOWN,
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("replay fails rather than returning a subset", async () => {
    const t = setup();
    const a = await t.action(internal.newsletterText.store, { markdown: MARKDOWN });

    await expect(
      t.action(internal.newsletterText.replay, { hashes: [a, "0".repeat(64)] }),
    ).rejects.toThrow("Stored text missing");
  });

  test("purges a file 30 days after its last use, and not before", async () => {
    const t = setup();
    const used = await t.action(internal.newsletterText.store, { markdown: MARKDOWN });
    await t.action(internal.newsletterText.store, { markdown: "unused" });
    vi.advanceTimersByTime(20 * DAY);
    await t.action(internal.newsletterText.replay, { hashes: [used] });

    vi.advanceTimersByTime(10 * DAY); // "unused" is exactly 30 days old
    await t.mutation(internal.newsletterText.purge, {});
    expect(await rows(t)).toHaveLength(2);

    vi.advanceTimersByTime(1);
    await t.mutation(internal.newsletterText.purge, {});
    expect((await rows(t)).map((r) => r.hash)).toEqual([used]);
    expect(await files(t)).toHaveLength(1);

    vi.advanceTimersByTime(20 * DAY);
    await t.mutation(internal.newsletterText.purge, {});
    expect(await rows(t)).toEqual([]);
    expect(await files(t)).toEqual([]);
  });

  test("purge clears more than one batch", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      for (let i = 0; i < 101; i++) {
        const storageId = await ctx.storage.store(new Blob([`${i}`]));
        await ctx.db.insert("newsletterTexts", { hash: `${i}`, storageId, lastUsedAt: 0 });
      }
    });

    await t.mutation(internal.newsletterText.purge, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(await rows(t)).toEqual([]);
    expect(await files(t)).toEqual([]);
  });

  test("a failed save leaves no file behind", async () => {
    const save = internalMutation({
      args: { hash: v.string(), storageId: v.id("_storage") },
      handler: async () => {
        throw new Error("row write failed");
      },
    });
    // Same module, with the row write failing after the file is stored.
    const t = convexTest(schema, {
      ...modules,
      "./newsletterText.ts": async () => ({ ...newsletterText, save }),
    });

    await expect(
      t.action(internal.newsletterText.store, { markdown: MARKDOWN }),
    ).rejects.toThrow("row write failed");
    expect(await files(t)).toEqual([]);
    expect(await rows(t)).toEqual([]);
  });
});

// Cross-language vectors: the same values are asserted in tests/test_stored_text.py.
const VECTOR = {
  issuedAt: Date.parse("2026-12-28T00:00:00Z"),
  store: "4544855fe4b03de48dfedef395f7bf276d8865278d1357dcb2e69ea99216ee29",
  replay: "87336c8de3c04caf8a308cabe45ab8169d6a2797b7ee871b3f748b6e2471eb5b",
};

describe("signed newsletter text", () => {
  const SECRET = "pipeline-test-secret-not-real";
  beforeEach(() => {
    vi.stubEnv("PIPELINE_SHARED_SECRET", SECRET);
    vi.setSystemTime(VECTOR.issuedAt);
  });
  afterEach(() => vi.unstubAllEnvs());

  const { issuedAt } = VECTOR;
  const storeArgs = { markdown: MARKDOWN, issuedAt, signature: VECTOR.store };

  test("W1: a signed save stores the text, and a bad or stale signature stores nothing", async () => {
    const t = setup();
    const refused = [
      { ...storeArgs, signature: VECTOR.replay },
      { ...storeArgs, markdown: "tampered" },
    ];
    for (const args of refused) {
      await expect(t.action(api.newsletterText.signedStore, args)).rejects.toThrow("Unauthorized");
    }
    vi.setSystemTime(issuedAt + MAX_SKEW_MS + 1);
    await expect(t.action(api.newsletterText.signedStore, storeArgs)).rejects.toThrow(
      "Unauthorized",
    );
    expect(await files(t)).toEqual([]);

    vi.setSystemTime(issuedAt);
    expect(await t.action(api.newsletterText.signedStore, storeArgs)).toBe(HASH);
    expect(await files(t)).toHaveLength(1);
  });

  test("W2: a signed replay returns the texts in order, only for the signed hashes", async () => {
    const t = setup();
    await t.action(api.newsletterText.signedStore, storeArgs);
    const other = await t.action(internal.newsletterText.store, { markdown: "second" });

    const args = { hashes: [HASH], issuedAt, signature: VECTOR.replay };
    expect(await t.action(api.newsletterText.signedReplay, args)).toEqual([MARKDOWN]);
    await expect(
      t.action(api.newsletterText.signedReplay, { ...args, hashes: [other] }),
    ).rejects.toThrow("Unauthorized");

    const hashes = [other, HASH];
    const signature = await hmacHex(SECRET, `replay-text:${hashes.join(",")}:${issuedAt}`);
    expect(
      await t.action(api.newsletterText.signedReplay, { hashes, issuedAt, signature }),
    ).toEqual(["second", MARKDOWN]);
  });

  test("W3: a signed replay of a missing text returns null", async () => {
    const t = setup();
    await t.action(api.newsletterText.signedStore, storeArgs);

    const hashes = [HASH, "0".repeat(64)];
    const signature = await hmacHex(SECRET, `replay-text:${hashes.join(",")}:${issuedAt}`);
    expect(
      await t.action(api.newsletterText.signedReplay, { hashes, issuedAt, signature }),
    ).toBeNull();
  });
});
