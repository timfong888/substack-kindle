import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DAILY_SLOT_UTC_HOUR, latestDailySlot } from "./digest";
import { hmacHex } from "./pipeline";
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
        digestCarry: null,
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

const ref = (key: string) => ({ key, hash: "h1", title: key, publication: "A", published: 1798374600123 });
const keysOf = (chunk: { posts: { key: string }[] }) => chunk.posts.map((p) => p.key);

async function chunkHash(chunks: { digestKey: string; posts: ReturnType<typeof ref>[]; note?: string }[]) {
  const encoded = JSON.stringify(chunks.map((c) => [
    c.digestKey,
    c.posts.map((p) => [p.key, p.hash, p.title, p.publication, p.published]),
    c.note ?? "",
  ]));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encoded));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("recordDigest", () => {
  const first = { digestKey: "digest-1", posts: [ref("https://a.substack.com/p/one")] };
  const second = {
    digestKey: "digest-2",
    posts: [ref("https://a.substack.com/p/café"), ref('quote" slash\\ tab\t ☕')],
  };
  const third = { digestKey: "digest-3", posts: [ref("https://a.substack.com/p/three")] };
  const remaining = [second, third];

  test("hashes chunks the way the Python runner does", async () => {
    const posts = [{ ...ref("k"), title: 'café "☕"\u2028' }];
    expect(await chunkHash([{ digestKey: "d", posts }])).toBe("223f7c12dd7be7e8e1b742a4e43ffaa7ae2a5c9fb887a92236f3239cba059c2f");
  });

  async function beginArgs(userId: Id<"users">) {
    const issuedAt = Date.now();
    return {
      userId,
      ...first,
      remaining,
      issuedAt,
      signature: await hmacHex(
        SECRET,
        `begin-digest:${userId}:${first.digestKey}:${issuedAt}:${await chunkHash([first, ...remaining])}`,
      ),
    };
  }

  async function recordArgs(userId: Id<"users">, chunk: typeof first) {
    const { digestKey } = chunk;
    const issuedAt = Date.now();
    return {
      userId,
      digestKey,
      posts: keysOf(chunk).map((key) => ({ key, title: key, publication: "A", hash: "h1" })),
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
      deliveredKeys: keysOf(first),
      lastDigestAt,
    });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.digestRequestedAt).toBe(digestRequestedAt);

    await t.mutation(api.digest.recordDigest, await recordArgs(userId, second));
    await t.mutation(api.digest.recordDigest, firstArgs); // delayed retry of the first record
    const [resumed] = await t.query(api.digest.targets, await signedTargets());
    expect(resumed.pendingDigest).toEqual(third);
    expect(resumed.deliveredKeys.sort()).toEqual([...keysOf(first), ...keysOf(second)].sort());

    const finalArgs = await recordArgs(userId, third);
    await t.mutation(api.digest.recordDigest, finalArgs);
    expect(await t.query(api.digest.targets, await signedTargets())).toEqual([]);
    const completed = await t.run((ctx) => ctx.db.get(userId));
    expect(completed?.lastDigestAt).toBeGreaterThanOrEqual(finalArgs.issuedAt);
    expect(completed?.pendingDigest).toBeUndefined();
    expect(completed?.digestRequestedAt).toBeUndefined();
  });

  test("binds every chunk's refs, the first included, to the begin signature", async () => {
    const { t, userId } = await setup({ lastDigestAt: Date.now() });
    const args = await beginArgs(userId);
    for (const changed of [
      [],
      [third, second],
      [{ ...second, digestKey: "changed" }, third],
      [{ ...second, posts: [...second.posts].reverse() }, third],
    ]) {
      await expect(t.mutation(api.digest.beginDigest, { ...args, remaining: changed }))
        .rejects.toThrow(/Unauthorized/);
    }
    for (const change of [{ key: "x" }, { hash: "x" }, { title: "x" }, { publication: "x" }, { published: 1 }]) {
      const posts = [{ ...first.posts[0], ...change }];
      await expect(t.mutation(api.digest.beginDigest, { ...args, posts })).rejects.toThrow(/Unauthorized/);
    }
    expect(await t.query(api.digest.targets, await signedTargets())).toEqual([]);
    await t.mutation(api.digest.beginDigest, args);
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.pendingDigest).toEqual({ ...first, remaining });
  });

  test("keeps each chunk's completeness line and signs it", async () => {
    const { t, userId } = await setup();
    const posts = first.posts;
    const chunk = { digestKey: "dk", posts, note: "1 new since your last digest, 1 included" };
    const issuedAt = Date.now();
    const signature = await hmacHex(SECRET, `begin-digest:${userId}:dk:${issuedAt}:${await chunkHash([chunk])}`);
    const args = { userId, ...chunk, issuedAt, signature };
    await expect(t.mutation(api.digest.beginDigest, { ...args, note: "0 new" })).rejects.toThrow(/Unauthorized/);
    await t.mutation(api.digest.beginDigest, args);
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.pendingDigest).toEqual(chunk);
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
  const posts = [ref("https://a.substack.com/p/one")];
  const signed = `begin-digest:${userId}:${digestKey}:${issuedAt}:${await chunkHash([{ digestKey, posts }])}`;

  await t.mutation(api.digest.beginDigest, {
    userId, issuedAt, digestKey, posts, resumeAfter,
    signature: await hmacHex(SECRET, `${signed}:resume-after:${hex}`),
  });
  await t.mutation(api.digest.recordDigest, {
    userId, issuedAt, digestKey,
    posts: [{ key: posts[0].key, title: "One", publication: "A", hash: "h1" }],
    signature: await hmacHex(SECRET, `record-digest:${userId}:${digestKey}:${issuedAt}`),
  });
  const [continued] = await t.query(api.digest.targets, await signedTargets());
  expect(continued).toMatchObject({ feedResumeAfter: resumeAfter, pendingDigest: null, deliveredKeys: [posts[0].key] });

  await t.mutation(api.digest.markNoDigest, {
    userId, issuedAt, signature: await hmacHex(SECRET, `no-digest:${userId}:${issuedAt}`),
  });
  expect(await t.query(api.digest.targets, await signedTargets())).toEqual([]);
});

describe("markNoDigest", () => {
  test("keeps the runner's carried state for the next run, signed, until a run sends none", async () => {
    const { t, userId } = await setup();
    const mark = async (signed?: string, sent = signed) => {
      const issuedAt = Date.now();
      const hash = signed && Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signed)),
      ).toString("hex");
      const message = `no-digest:${userId}:${issuedAt}${hash ? `:carry:${hash}` : ""}`;
      await t.mutation(api.digest.markNoDigest, {
        userId, issuedAt, signature: await hmacHex(SECRET, message), carry: sent,
      });
      return (await t.run((ctx) => ctx.db.get(userId)))?.digestCarry;
    };
    const carry = '{"waiting":{"ab":1},"unread":[]}';
    await expect(mark(carry, "{}")).rejects.toThrow(/Unauthorized/);
    expect(await mark(carry)).toBe(carry);
    await t.run((ctx) => ctx.db.patch(userId, { digestRequestedAt: Date.now() }));
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.digestCarry).toBe(carry);
    expect(await mark()).toBeUndefined();
  });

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
    const posts = [ref("https://a.substack.com/p/one")];
    const hash = await chunkHash([{ digestKey: "dk", posts }]);
    await t.mutation(api.digest.beginDigest, {
      userId,
      digestKey: "dk",
      posts,
      issuedAt,
      signature: await hmacHex(SECRET, `begin-digest:${userId}:dk:${issuedAt}:${hash}`),
    });
    const [row] = await t.query(api.digest.targets, await signedTargets());
    expect(row.pendingDigest).toEqual({ digestKey: "dk", posts });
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
