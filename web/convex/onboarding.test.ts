import { convexTest } from "convex-test";
import { v } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { TEST_SEND_INTERVAL_MS } from "./account";
import schema from "./schema";
import { parseSearchResults } from "./subscriptions";
import { modules } from "./test.setup";

const CLERK_ID = "user_onboarding_test";
const SENDER_DOMAIN = "mail.test.example";

async function setup() {
  const resolve = vi.fn((_input: string): { feedUrl: string; title: string } | null => null);
  const t = convexTest(schema, {
    ...modules,
    "./feedFetch.ts": async () => ({
      resolve: internalAction({
        args: { input: v.string() },
        handler: (_ctx, { input }) => resolve(input),
      }),
    }),
  });
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      clerkUserId: CLERK_ID,
      email: "reader@example.com",
      proxyAddress: "reader-abcdefgh@inbox.test",
      createdAt: 0,
    });
  });
  return { t, as: t.withIdentity({ subject: CLERK_ID }), resolve };
}

beforeEach(() => {
  vi.stubEnv("KINDLE_SENDER_DOMAIN", SENDER_DOMAIN);
  vi.stubEnv("RESEND_API_KEY", "re_test_not_real");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Kindle step", () => {
  test("ensureSender issues one stable per-user sender address", async () => {
    const { as } = await setup();
    expect((await as.query(api.account.state, {}))?.senderAddress).toBeNull();
    await as.mutation(api.account.ensureSender, {});
    const first = (await as.query(api.account.state, {}))?.senderAddress;
    expect(first).toMatch(new RegExp(`^kindle\\+[a-z2-7]{26}@${SENDER_DOMAIN.replace(/\./g, "\\.")}$`));
    await as.mutation(api.account.ensureSender, {});
    expect((await as.query(api.account.state, {}))?.senderAddress).toBe(first);
  });

  test("setKindleEmail validates and normalizes; a new address resets the test", async () => {
    const { t, as } = await setup();
    await expect(
      as.mutation(api.account.setKindleEmail, { kindleEmail: "me@gmail.com" }),
    ).rejects.toThrow(/kindle\.com/);
    await as.mutation(api.account.setKindleEmail, { kindleEmail: " Me@Kindle.com ", amazonStore: "co.uk" });
    let s = await as.query(api.account.state, {});
    expect(s?.kindleEmail).toBe("me@kindle.com");
    expect(s?.amazonUrl).toContain("amazon.co.uk");

    await t.run(async (ctx) => {
      const user = await ctx.db.query("users").first();
      await ctx.db.patch(user!._id, { testSentAt: 1, kindleConfirmedAt: 2 });
    });
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "me@kindle.com" });
    s = await as.query(api.account.state, {});
    expect(s?.kindleConfirmedAt).toBe(2); // same address: kept
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "other@kindle.com" });
    s = await as.query(api.account.state, {});
    expect(s?.kindleConfirmedAt).toBeNull();
    expect(s?.testSentAt).toBeNull();
  });

  test("sendTest posts from the sender address to the Kindle, then rate-limits", async () => {
    const { as } = await setup();
    await as.mutation(api.account.ensureSender, {});
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "me@kindle.com" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "em_1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await as.action(api.account.sendTest, {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const state = await as.query(api.account.state, {});
    expect(body.from).toBe(state?.senderAddress);
    expect(body.to).toEqual(["me@kindle.com"]);
    expect(body.attachments[0].filename).toMatch(/\.html$/);
    expect(state?.testSentAt).not.toBeNull();

    await expect(as.action(api.account.sendTest, {})).rejects.toThrow(/wait/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(TEST_SEND_INTERVAL_MS).toBeGreaterThanOrEqual(60_000);
  });

  test("sendTest fails cleanly without a Kindle address or when Resend refuses", async () => {
    const { as } = await setup();
    await as.mutation(api.account.ensureSender, {});
    await expect(as.action(api.account.sendTest, {})).rejects.toThrow(/Kindle address/);
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "me@kindle.com" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 422 })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(as.action(api.account.sendTest, {})).rejects.toThrow(/could not be sent/);
    expect((await as.query(api.account.state, {}))?.testSentAt).toBeNull();
  });

  test("confirmKindle needs a test; requestDigest needs a confirmed Kindle and a subscription", async () => {
    const { t, as } = await setup();
    await expect(as.mutation(api.account.confirmKindle, {})).rejects.toThrow(/test/);
    await expect(as.mutation(api.account.requestDigest, {})).rejects.toThrow(/Kindle/);
    const userId = await t.run(async (ctx) => {
      const user = await ctx.db.query("users").first();
      await ctx.db.patch(user!._id, {
        kindleEmail: "me@kindle.com",
        testSentAt: Date.now(),
        testSentTo: "me@kindle.com",
      });
      return user!._id;
    });
    await as.mutation(api.account.confirmKindle, {});
    await expect(as.mutation(api.account.requestDigest, {})).rejects.toThrow(/publication/);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", { userId, feedUrl: "https://a.substack.com/feed", title: "A", addedAt: 0 });
    });
    await as.mutation(api.account.requestDigest, {});
    expect((await as.query(api.account.state, {}))?.digestRequestedAt).not.toBeNull();
  });

  test("signed-out callers get null state and cannot mutate", async () => {
    const { t } = await setup();
    expect(await t.query(api.account.state, {})).toBeNull();
    await expect(t.mutation(api.account.ensureSender, {})).rejects.toThrow(/signed in/);
  });
});

describe("subscriptions", () => {
  test("add stores a resolved feed once and lists it", async () => {
    const { as, resolve } = await setup();
    resolve.mockImplementation((input) =>
      input === "bytebytego"
        ? { feedUrl: "https://bytebytego.substack.com/feed", title: "ByteByteGo Newsletter" }
        : null,
    );

    const first = await as.action(api.subscriptions.add, { input: "bytebytego" });
    expect(first).toEqual({ status: "added", title: "ByteByteGo Newsletter" });
    expect(await as.action(api.subscriptions.add, { input: "bytebytego" })).toMatchObject({
      status: "exists",
    });
    expect(await as.query(api.subscriptions.list, {})).toEqual([
      expect.objectContaining({ title: "ByteByteGo Newsletter", feedUrl: "https://bytebytego.substack.com/feed" }),
    ]);
  });

  test("add reports when no feed can be found", async () => {
    const { as } = await setup();
    await expect(as.action(api.subscriptions.add, { input: "example.org" })).rejects.toThrow(/feed/);
  });

  test("remove only deletes the caller's own rows", async () => {
    const { t, as } = await setup();
    const otherRow = await t.run(async (ctx) => {
      const other = await ctx.db.insert("users", {
        clerkUserId: "someone_else",
        email: "x@example.com",
        proxyAddress: "x-abcdefgh@inbox.test",
        createdAt: 0,
      });
      return await ctx.db.insert("subscriptions", { userId: other, feedUrl: "https://b/feed", title: "B", addedAt: 0 });
    });
    await as.mutation(api.subscriptions.remove, { id: otherRow });
    expect(await t.run((ctx) => ctx.db.get(otherRow))).not.toBeNull();
  });

  test("parseSearchResults maps Substack search hits to name + home URL", () => {
    expect(
      parseSearchResults({
        publications: [
          { name: "Lenny's Newsletter", subdomain: "lenny", custom_domain: "www.lennysnewsletter.com" },
          { name: "ByteByteGo", subdomain: "bytebytego", custom_domain: null },
          { name: "", subdomain: "x" },
        ],
      }),
    ).toEqual([
      { name: "Lenny's Newsletter", url: "https://www.lennysnewsletter.com" },
      { name: "ByteByteGo", url: "https://bytebytego.substack.com" },
    ]);
    expect(parseSearchResults({ unexpected: true })).toEqual([]);
  });
});

describe("subscription limit", () => {
  test("a full list is reported without fetching anything", async () => {
    const { t, as, resolve } = await setup();
    await t.run(async (ctx) => {
      const user = await ctx.db.query("users").first();
      const { MAX_SUBSCRIPTIONS } = await import("./subscriptions");
      for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) {
        await ctx.db.insert("subscriptions", { userId: user!._id, feedUrl: `https://p${i}.example/feed`, title: `P${i}`, addedAt: 0 });
      }
    });
    expect(await as.action(api.subscriptions.add, { input: "bytebytego" })).toMatchObject({ status: "full" });
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("account deletion", () => {
  test("purges subscriptions and deliveries, and late inserts are refused", async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    const userId = await t.run(async (ctx) => {
      const user = await ctx.db.query("users").first();
      const post = await ctx.db.insert("posts", { key: "k", title: "T", publication: "P", firstSeenAt: 0 });
      const revisionId = await ctx.db.insert("contentRevisions", { postId: post, hash: "h", createdAt: 0 });
      await ctx.db.insert("subscriptions", { userId: user!._id, feedUrl: "https://a.example/feed?token=x", title: "A", addedAt: 0 });
      await ctx.db.insert("deliveries", { userId: user!._id, revisionId, postKey: "k", digestKey: "d", status: "sent", sentAt: 0 });
      return user!._id;
    });
    await t.mutation(internal.users.deleteFromClerk, { clerkUserId: CLERK_ID });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run(async (ctx) => ({
      subs: (await ctx.db.query("subscriptions").collect()).length,
      deliveries: (await ctx.db.query("deliveries").collect()).length,
    }));
    expect(left).toEqual({ subs: 0, deliveries: 0 });
    expect(
      await t.mutation(internal.subscriptions.insert, { userId, feedUrl: "https://b.example/feed", title: "B" }),
    ).toBe("full");
    expect(await t.run(async (ctx) => (await ctx.db.query("subscriptions").collect()).length)).toBe(0);
  });
});

describe("test send race", () => {
  test("a test sent to an old address does not mark a newly saved address as tested", async () => {
    const { t, as } = await setup();
    await as.mutation(api.account.ensureSender, {});
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "old@kindle.com" });
    const userId = await t.run(async (ctx) => (await ctx.db.query("users").first())!._id);
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "new@kindle.com" });
    await t.mutation(internal.account.markTestSent, { userId, at: 1, to: "old@kindle.com" });
    expect((await as.query(api.account.state, {}))?.testSentAt).toBeNull();
    await expect(as.mutation(api.account.confirmKindle, {})).rejects.toThrow(/test/);
  });

  test("confirmKindle is rejected when testSentTo does not match the current Kindle address", async () => {
    // Regression: confirmKindle must check testSentTo === kindleEmail, not just that
    // testSentAt is set. Without the check, an attacker who can set testSentAt directly
    // (or trigger a state inconsistency) could confirm an untested address.
    const { t, as } = await setup();
    await t.run(async (ctx) => {
      const user = await ctx.db.query("users").first();
      await ctx.db.patch(user!._id, {
        kindleEmail: "new@kindle.com",
        testSentAt: Date.now(),
        testSentTo: "old@kindle.com",  // mismatched: test was for a different address
      });
    });
    await expect(as.mutation(api.account.confirmKindle, {})).rejects.toThrow();
  });
});

describe("test send key", () => {
  test("a corrected Kindle address gets a fresh key within the same minute", async () => {
    const { testSendKey } = await import("./account");
    const now = Date.UTC(2026, 10, 17, 6, 0, 10);
    const a = await testSendKey("user1", "old@kindle.com", now);
    const b = await testSendKey("user1", "new@kindle.com", now + 5_000);
    expect(a).not.toBe(b);
    expect(await testSendKey("user1", "old@kindle.com", now + 5_000)).toBe(a);
  });

  test("changing the address and resending within the minute uses a new key", async () => {
    const { t, as } = await setup();
    await as.mutation(api.account.ensureSender, {});
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "typo@kindle.com" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "em" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await as.action(api.account.sendTest, {});
    await as.mutation(api.account.setKindleEmail, { kindleEmail: "right@kindle.com" });
    await as.action(api.account.sendTest, {});
    const keys = fetchMock.mock.calls.map(
      (c) => ((c as unknown as [string, RequestInit])[1].headers as Record<string, string>)["Idempotency-Key"],
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    void t;
  });
});
