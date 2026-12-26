import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DAILY_SLOT_UTC_HOUR, hmacHex, latestDailySlot } from "./digest";
import schema from "./schema";
import { modules } from "./test.setup";

const SECRET = "pipeline-test-secret-not-real";
const DOMAIN = "mail.test.example";

beforeEach(() => {
  vi.stubEnv("PIPELINE_SHARED_SECRET", SECRET);
  vi.stubEnv("KINDLE_SENDER_DOMAIN", DOMAIN);
});
afterEach(() => vi.unstubAllEnvs());

async function signedTargets() {
  const issuedAt = Date.now();
  return { issuedAt, signature: await hmacHex(SECRET, `digest-targets:${issuedAt}`) };
}

async function setup(overrides: Record<string, unknown> = {}) {
  const t = convexTest(schema, modules);
  const userId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("users", {
      clerkUserId: "user_digest",
      email: "reader@example.com",
      proxyAddress: "reader-abcdefgh@inbox.test",
      createdAt: 0,
      senderToken: "abcdefghijklmnopqrstuvwxyz",
      kindleEmail: "reader@kindle.com",
      kindleConfirmedAt: 1,
      ...overrides,
    });
    await ctx.db.insert("subscriptions", {
      userId: id,
      feedUrl: "https://a.substack.com/feed",
      title: "A",
      addedAt: 0,
    });
    return id;
  });
  return { t, userId };
}

describe("hmacHex", () => {
  test("matches the shared cross-language vector (see tests/test_digest_run.py)", async () => {
    expect(await hmacHex(SECRET, "digest-targets:1794900000000")).toBe(
      "06551f9c89e38106dcbf0eb1af9cb5ff8b1b5d7b75db5f842fedf98e1f998595",
    );
  });
});

describe("latestDailySlot", () => {
  test("is today's slot after the hour and yesterday's before it", () => {
    const day = Date.UTC(2026, 10, 17);
    const slot = day + DAILY_SLOT_UTC_HOUR * 3_600_000;
    expect(latestDailySlot(slot + 60_000)).toBe(slot);
    expect(latestDailySlot(slot)).toBe(slot);
    expect(latestDailySlot(slot - 60_000)).toBe(slot - 86_400_000);
  });

  test("a user served before today's slot is due again after it, once", () => {
    const slot = Date.UTC(2026, 10, 17, DAILY_SLOT_UTC_HOUR);
    const servedYesterday = slot - 3_600_000; // after yesterday's slot, before today's
    expect(servedYesterday < latestDailySlot(slot + 15 * 60_000)).toBe(true);
    const servedToday = slot + 15 * 60_000;
    expect(servedToday < latestDailySlot(slot + 23 * 3_600_000)).toBe(false);
  });
});

describe("targets", () => {
  test("rejects a bad or stale signature", async () => {
    const { t } = await setup();
    await expect(
      t.query(api.digest.targets, { issuedAt: Date.now(), signature: "bad" }),
    ).rejects.toThrow(/Unauthorized/);
    const stale = Date.now() - 10 * 60_000;
    await expect(
      t.query(api.digest.targets, {
        issuedAt: stale,
        signature: await hmacHex(SECRET, `digest-targets:${stale}`),
      }),
    ).rejects.toThrow(/Unauthorized/);
  });

  test("returns a confirmed user with feeds, their sender and Kindle", async () => {
    const { t, userId } = await setup();
    const rows = await t.query(api.digest.targets, await signedTargets());
    expect(rows).toEqual([
      {
        userId,
        kindleEmail: "reader@kindle.com",
        sender: `kindle+abcdefghijklmnopqrstuvwxyz@${DOMAIN}`,
        feedUrls: ["https://a.substack.com/feed"],
        deliveredKeys: [],
        lastDigestAt: null,
        pendingDigest: null,
        feedResumeAfter: null,
      },
    ]);
  });

  test("skips unconfirmed users and users served recently, unless they asked", async () => {
    const unconfirmed = await setup({ kindleConfirmedAt: undefined });
    expect(await unconfirmed.t.query(api.digest.targets, await signedTargets())).toEqual([]);

    const recent = await setup({ lastDigestAt: latestDailySlot(Date.now()) + 1 });
    expect(await recent.t.query(api.digest.targets, await signedTargets())).toEqual([]);

    const asked = await setup({ lastDigestAt: Date.now() - 1000, digestRequestedAt: Date.now() });
    expect(await asked.t.query(api.digest.targets, await signedTargets())).toHaveLength(1);
  });
});

describe("recordDigest", () => {
  const first = { digestKey: "digest-1", postKeys: ["https://a.substack.com/p/one"] };
  const second = {
    digestKey: "digest-2",
    postKeys: ["https://a.substack.com/p/café", 'quote" slash\\ tab\t ☕'],
  };
  const third = { digestKey: "digest-3", postKeys: ["https://a.substack.com/p/three"] };
  const remaining = [second, third];
  const remainingHash = "5169da49c7d864b3a88a48ca9d4b66247c8b22a306a731b61c66341bdc6226d1";

  async function beginArgs(userId: Id<"users">) {
    const issuedAt = Date.now();
    return {
      userId,
      ...first,
      remaining,
      issuedAt,
      signature: await hmacHex(SECRET, `begin-digest:${userId}:${first.digestKey}:${issuedAt}:${remainingHash}`),
    };
  }

  async function recordArgs(userId: Id<"users">, { digestKey, postKeys }: typeof first) {
    const issuedAt = Date.now();
    return {
      userId,
      digestKey,
      posts: postKeys.map((key) => ({ key, title: key, publication: "A", hash: "h1" })),
      issuedAt,
      signature: await hmacHex(SECRET, `record-digest:${userId}:${digestKey}:${issuedAt}`),
    };
  }

  test("stores post → revision → delivery, clears the request, and dedups next time", async () => {
    const { t, userId } = await setup({ digestRequestedAt: Date.now() });
    const args = await recordArgs(userId, first);
    await t.mutation(api.digest.recordDigest, args);
    await t.mutation(api.digest.recordDigest, args); // retried after a crash: no duplicates

    const counts = await t.run(async (ctx) => ({
      posts: (await ctx.db.query("posts").collect()).length,
      revisions: (await ctx.db.query("contentRevisions").collect()).length,
      deliveries: (await ctx.db.query("deliveries").collect()).length,
      user: await ctx.db.get(userId),
    }));
    expect(counts).toMatchObject({ posts: 1, revisions: 1, deliveries: 1 });
    expect(counts.user?.digestRequestedAt).toBeUndefined();
    expect(counts.user?.lastDigestAt).toBeGreaterThan(0);

    await t.run(async (ctx) => ctx.db.patch(userId, { digestRequestedAt: Date.now() }));
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.deliveredKeys).toEqual(["https://a.substack.com/p/one"]);
  });

  test.each([true, false])("keeps a stopped multipart send due (requested: %s)", async (requested) => {
    const digestRequestedAt = requested ? Date.now() : undefined;
    const lastDigestAt = Date.now() + 60_000; // not due by schedule
    const { t, userId } = await setup({ lastDigestAt, digestRequestedAt });
    await t.mutation(api.digest.beginDigest, await beginArgs(userId));

    // A crash before the first record still leaves the entire plan available.
    const [started] = await t.query(api.digest.targets, await signedTargets());
    expect(started.pendingDigest).toEqual({ ...first, remaining });

    const firstArgs = await recordArgs(userId, first);
    await t.mutation(api.digest.recordDigest, firstArgs);

    // The second send failed or never started. The next pass sees its exact
    // pending identity together with the earlier chunk's committed deliveries.
    const [interrupted] = await t.query(api.digest.targets, await signedTargets());
    expect(interrupted).toMatchObject({
      pendingDigest: { ...second, remaining: [third] },
      deliveredKeys: first.postKeys,
      lastDigestAt,
    });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.digestRequestedAt).toBe(digestRequestedAt);

    await t.mutation(api.digest.recordDigest, await recordArgs(userId, second));
    await t.mutation(api.digest.recordDigest, firstArgs); // delayed retry of the first record
    const [resumed] = await t.query(api.digest.targets, await signedTargets());
    expect(resumed.pendingDigest).toEqual(third);
    expect(resumed.deliveredKeys.sort()).toEqual([...first.postKeys, ...second.postKeys].sort());

    const finalArgs = await recordArgs(userId, third);
    await t.mutation(api.digest.recordDigest, finalArgs);
    expect(await t.query(api.digest.targets, await signedTargets())).toEqual([]);
    const completed = await t.run((ctx) => ctx.db.get(userId));
    expect(completed?.lastDigestAt).toBeGreaterThanOrEqual(finalArgs.issuedAt);
    expect(completed?.pendingDigest).toBeUndefined();
    expect(completed?.digestRequestedAt).toBeUndefined();
  });

  test("binds the ordered remaining digest keys and post keys to the begin signature", async () => {
    const { t, userId } = await setup({ lastDigestAt: Date.now() });
    const args = await beginArgs(userId);
    for (const changed of [
      [],
      [third, second],
      [{ ...second, digestKey: "changed" }, third],
      [{ ...second, postKeys: [...second.postKeys].reverse() }, third],
    ]) {
      await expect(t.mutation(api.digest.beginDigest, { ...args, remaining: changed }))
        .rejects.toThrow(/Unauthorized/);
    }
    expect(await t.query(api.digest.targets, await signedTargets())).toEqual([]);
    await t.mutation(api.digest.beginDigest, args);
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.pendingDigest).toEqual({ ...first, remaining });
  });

  test("rejects a signature made for another user", async () => {
    const { t, userId } = await setup();
    const issuedAt = Date.now();
    await expect(
      t.mutation(api.digest.recordDigest, {
        userId,
        digestKey: "d",
        posts: [],
        issuedAt,
        signature: await hmacHex(SECRET, `record-digest:someone-else:d:${issuedAt}`),
      }),
    ).rejects.toThrow(/Unauthorized/);
  });
});

test("a feed continuation survives delivery and an empty pass closes the slot", async () => {
  const { t, userId } = await setup({ lastDigestAt: Date.now() });
  const issuedAt = Date.now();
  const resumeAfter = "https://a.substack.com/feed";
  const digestKey = "partial";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resumeAfter));
  const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const postKeys = ["https://a.substack.com/p/one"];

  await t.mutation(api.digest.beginDigest, {
    userId, issuedAt, digestKey, postKeys, resumeAfter,
    signature: await hmacHex(SECRET, `begin-digest:${userId}:${digestKey}:${issuedAt}:resume-after:${hex}`),
  });
  await t.mutation(api.digest.recordDigest, {
    userId, issuedAt, digestKey,
    posts: postKeys.map((key) => ({ key, title: "One", publication: "A", hash: "h1" })),
    signature: await hmacHex(SECRET, `record-digest:${userId}:${digestKey}:${issuedAt}`),
  });
  const [continued] = await t.query(api.digest.targets, await signedTargets());
  expect(continued).toMatchObject({ feedResumeAfter: resumeAfter, pendingDigest: null, deliveredKeys: postKeys });

  await t.mutation(api.digest.markNoDigest, {
    userId, issuedAt, signature: await hmacHex(SECRET, `no-digest:${userId}:${issuedAt}`),
  });
  expect(await t.query(api.digest.targets, await signedTargets())).toEqual([]);
});

describe("markNoDigest", () => {
  test("stamps lastDigestAt and clears the request", async () => {
    const { t, userId } = await setup({ digestRequestedAt: Date.now() });
    const issuedAt = Date.now();
    await t.mutation(api.digest.markNoDigest, {
      userId,
      issuedAt,
      signature: await hmacHex(SECRET, `no-digest:${userId}:${issuedAt}`),
    });
    const user = await t.run((ctx) => ctx.db.get(userId));
    expect(user?.digestRequestedAt).toBeUndefined();
    expect(user?.lastDigestAt).toBeGreaterThan(0);
  });
});

describe("beginDigest", () => {
  test("stores the pending digest, keeps the user due, and recordDigest clears it", async () => {
    const { t, userId } = await setup({ lastDigestAt: Date.now() }); // not due by schedule
    const issuedAt = Date.now();
    await t.mutation(api.digest.beginDigest, {
      userId,
      digestKey: "dk",
      postKeys: ["https://a.substack.com/p/one"],
      issuedAt,
      signature: await hmacHex(SECRET, `begin-digest:${userId}:dk:${issuedAt}`),
    });
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.pendingDigest).toEqual({ digestKey: "dk", postKeys: ["https://a.substack.com/p/one"] });
    const at = Date.now();
    await t.mutation(api.digest.recordDigest, {
      userId,
      digestKey: "dk",
      posts: [{ key: "https://a.substack.com/p/one", title: "One", publication: "A", hash: "h" }],
      issuedAt: at,
      signature: await hmacHex(SECRET, `record-digest:${userId}:dk:${at}`),
    });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.pendingDigest).toBeUndefined();
  });
});
