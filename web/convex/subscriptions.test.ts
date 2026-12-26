import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { v } from "convex/values";
import { api } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { MAX_BULK_INPUTS, MAX_SUBSCRIPTIONS } from "./subscriptions";
import schema from "./schema";
import { modules } from "./test.setup";

const CLERK_ID = "user_subs_test";

async function setup() {
  const resolve = vi.fn((_input: string): { feedUrl: string; title: string } | null => null);
  const t = convexTest(schema, {
    ...modules,
    "./feedFetch.ts": async () => ({
      resolve: internalAction({
        args: { input: v.string(), deadline: v.optional(v.number()) },
        handler: (_ctx, { input }) => resolve(input),
      }),
    }),
  });
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      clerkUserId: CLERK_ID,
      email: "reader@example.com",
      proxyAddress: "reader-subs@inbox.test",
      createdAt: 0,
    });
  });
  return { t, as: t.withIdentity({ subject: CLERK_ID }), resolve };
}

function substackFeed(input: string, title: string) {
  return { feedUrl: `https://${input}.substack.com/feed`, title };
}

beforeEach(() => {
  vi.stubEnv("KINDLE_SENDER_DOMAIN", "mail.test.example");
  vi.stubEnv("RESEND_API_KEY", "re_test_not_real");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("bulkAdd", () => {
  test("adds multiple feeds, deduplicates within batch, skips existing", async () => {
    const { as, t, resolve } = await setup();
    // Pre-seed one existing subscription
    await t.run(async (ctx) => {
      const user = await ctx.db
        .query("users")
        .withIndex("byClerkUserId", (q) => q.eq("clerkUserId", CLERK_ID))
        .unique();
      await ctx.db.insert("subscriptions", {
        userId: user!._id,
        feedUrl: "https://existing.substack.com/feed",
        title: "Existing",
        addedAt: 0,
      });
    });

    resolve.mockImplementation((input) => {
      if (input === "pub-a") return substackFeed(input, "Pub A");
      if (input === "pub-b") return substackFeed(input, "Pub B");
      if (input === "existing") return substackFeed(input, "Existing");
      return null;
    });

    const result = await as.action(api.subscriptions.bulkAdd, {
      inputs: [
        "pub-a",        // Substack handle → pub-a.substack.com/feed (new)
        "pub-b",        // new
        "pub-a",        // identical raw input → removed by raw dedup before resolving
        "existing",     // already in DB → exists
        "not-found-xyz",// no feed → failed
      ],
    });

    expect(result.added).toBe(2);
    expect(result.exists).toBe(1);   // only the pre-existing subscription (raw dup removed early)
    expect(result.failed).toBe(1);   // not-found-xyz
    expect(result.full).toBe(false);

    const list = await as.query(api.subscriptions.list, {});
    expect(list.map((s) => s.title).sort()).toEqual(["Existing", "Pub A", "Pub B"]);
  });

  test("stops and returns full:true when the subscription limit is reached mid-batch", async () => {
    const { as, t, resolve } = await setup();
    await t.run(async (ctx) => {
      const user = await ctx.db
        .query("users")
        .withIndex("byClerkUserId", (q) => q.eq("clerkUserId", CLERK_ID))
        .unique();
      // Fill to one below the limit
      for (let i = 0; i < MAX_SUBSCRIPTIONS - 1; i++) {
        await ctx.db.insert("subscriptions", {
          userId: user!._id,
          feedUrl: `https://p${i}.example/feed`,
          title: `P${i}`,
          addedAt: i,
        });
      }
    });

    resolve.mockImplementation((input) =>
      input === "fill" || input === "overflow" ? substackFeed(input, input) : null,
    );

    const result = await as.action(api.subscriptions.bulkAdd, {
      inputs: ["fill", "overflow"],
    });

    // "fill" should be added (reaching the limit), "overflow" should be dropped
    expect(result.added).toBe(1);
    expect(result.full).toBe(true);
  });

  test("returns unfinished and unchecked inputs for retry without counting them as not found", async () => {
    const { as, resolve } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      resolve.mockImplementation((input) => {
        if (input === "first") return substackFeed(input, "First");
        if (input === "interrupted") vi.setSystemTime(Date.now() + 8 * 60_000);
        return null;
      });

      const result = await as.action(api.subscriptions.bulkAdd, {
        inputs: ["first", "invalid", "interrupted", "not-started", "not-started ", ""],
      });
      expect(result).toEqual({
        added: 1, exists: 0, failed: 1, full: false, unchecked: ["interrupted", "not-started"],
      });
      expect(resolve.mock.calls.map(([input]) => input)).toEqual(["first", "invalid", "interrupted"]);
      expect(await as.query(api.subscriptions.list, {})).toMatchObject([{ title: "First" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("empty inputs list returns zeroed result", async () => {
    const { as } = await setup();
    const result = await as.action(api.subscriptions.bulkAdd, { inputs: [] });
    expect(result).toEqual({ added: 0, exists: 0, failed: 0, full: false, unchecked: [] });
  });

  test("blank lines in the input are skipped silently", async () => {
    const { as } = await setup();
    const result = await as.action(api.subscriptions.bulkAdd, {
      inputs: ["", "   ", "\t"],
    });
    expect(result).toEqual({ added: 0, exists: 0, failed: 0, full: false, unchecked: [] });
  });

  test("rejects arrays exceeding MAX_BULK_INPUTS with a clear error", async () => {
    const { as } = await setup();
    const oversized = Array.from({ length: MAX_BULK_INPUTS + 1 }, (_, i) => `pub${i}`);
    await expect(as.action(api.subscriptions.bulkAdd, { inputs: oversized })).rejects.toThrow(
      new RegExp(`${MAX_BULK_INPUTS + 1}.*${MAX_BULK_INPUTS}|${MAX_BULK_INPUTS}.*limit`, "i"),
    );
  });

  test("deduplicates identical raw inputs before resolving", async () => {
    const { as, resolve } = await setup();
    resolve.mockReturnValue(substackFeed("pub-a", "pub-a"));

    // Three inputs that are identical after trimming — should resolve only once
    const result = await as.action(api.subscriptions.bulkAdd, {
      inputs: ["pub-a", "pub-a", "pub-a "],
    });

    expect(result.added).toBe(1);
    // Without dedup, all three would be attempted: the second and third would be
    // caught by seenFeedUrls and counted as exists. With raw dedup, they never run.
    expect(result.exists).toBe(0);
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
