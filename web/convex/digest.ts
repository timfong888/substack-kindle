// Interface for the Python digest runner. Public functions guarded by an HMAC
// over PIPELINE_SHARED_SECRET (same scheme and rationale as pipeline.ts): the
// runner never holds a Convex admin key, and the raw secret never travels.
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { senderAddress } from "./kindle";
import { constantTimeEqual, MAX_SKEW_MS } from "./pipeline";
import { digestChunk } from "./schema";

/**
 * Scheduled digests go out once per day, at the first runner pass after this
 * UTC hour (13:00 UTC = 05:00 Pacific / 08:00 Eastern). A fixed slot, rather
 * than "24h since the last one", stops the time drifting later each day.
 * A "send my first digest" request is served immediately, outside the slot.
 */
export const DAILY_SLOT_UTC_HOUR = 13;

/** Start of the most recent daily slot at or before `now` (epoch ms). */
export function latestDailySlot(now: number): number {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), DAILY_SLOT_UTC_HOUR);
  return now >= today ? today : today - 86_400_000;
}
/** Post keys already delivered within this lookback are sent to the runner for dedup. */
export const DEDUP_LOOKBACK_MS = 30 * 86_400_000;

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function withResume(message: string, resumeAfter: string | undefined) {
  if (resumeAfter === undefined) return message;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resumeAfter));
  return `${message}:resume-after:${hex(hash)}`;
}

function finishPass(resumeAfter: string | undefined, now: number) {
  return {
    pendingDigest: undefined,
    feedResumeAfter: resumeAfter,
    ...(resumeAfter === undefined ? { lastDigestAt: now, digestRequestedAt: undefined } : {}),
  };
}

/** hex(HMAC-SHA256(secret, message)). */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

async function assertSigned(message: string, issuedAt: number, signature: string) {
  const secret = process.env.PIPELINE_SHARED_SECRET;
  const fresh = Number.isSafeInteger(issuedAt) && Math.abs(Date.now() - issuedAt) <= MAX_SKEW_MS;
  if (!secret || !fresh) throw new Error("Unauthorized");
  const expected = await hmacHex(secret, message);
  if (!constantTimeEqual(signature, expected)) throw new Error("Unauthorized");
}

/**
 * Users due a digest: Kindle confirmed, at least one feed, and either a pending
 * "send my first digest" request or no digest since the latest daily slot.
 * Signature message: `digest-targets:<issuedAt>`.
 */
export const targets = query({
  args: { issuedAt: v.number(), signature: v.string() },
  handler: async (ctx, { issuedAt, signature }) => {
    await assertSigned(`digest-targets:${issuedAt}`, issuedAt, signature);
    const domain = process.env.KINDLE_SENDER_DOMAIN ?? "";
    if (!domain.trim()) return [];
    const now = Date.now();
    const out = [];
    for (const user of await ctx.db.query("users").collect()) {
      if (!user.kindleConfirmedAt || !user.kindleEmail || !user.senderToken) continue;
      const requested =
        user.digestRequestedAt !== undefined || user.pendingDigest !== undefined ||
        user.feedResumeAfter !== undefined;
      const due = user.lastDigestAt === undefined || user.lastDigestAt < latestDailySlot(now);
      if (!requested && !due) continue;
      const feeds = await ctx.db
        .query("subscriptions")
        .withIndex("byUser", (q) => q.eq("userId", user._id))
        .collect();
      if (feeds.length === 0) continue;
      const recent = await ctx.db
        .query("deliveries")
        .withIndex("byUserAndSentAt", (q) =>
          q.eq("userId", user._id).gte("sentAt", now - DEDUP_LOOKBACK_MS),
        )
        .collect();
      out.push({
        userId: user._id,
        kindleEmail: user.kindleEmail,
        sender: senderAddress(user.senderToken, domain),
        feedUrls: feeds.map((f) => f.feedUrl),
        deliveredKeys: [...new Set(recent.filter((d) => d.status === "sent").map((d) => d.postKey))],
        lastDigestAt: user.lastDigestAt ?? null,
        pendingDigest: user.pendingDigest ?? null,
        feedResumeAfter: user.feedResumeAfter ?? null,
      });
    }
    return out;
  },
});

/**
 * Record a sent chunk and move the pending marker to the next chunk in the same
 * mutation. Only the final chunk of a completed feed pass closes the daily slot.
 * An empty post list retires a chunk without recording any deliveries.
 */
export const recordDigest = mutation({
  args: {
    userId: v.id("users"),
    digestKey: v.string(),
    posts: v.array(
      v.object({
        key: v.string(),
        url: v.optional(v.string()),
        title: v.string(),
        publication: v.string(),
        hash: v.string(),
      }),
    ),
    resumeAfter: v.optional(v.string()),
    issuedAt: v.number(),
    signature: v.string(),
  },
  handler: async (ctx, { userId, digestKey, posts, resumeAfter, issuedAt, signature }) => {
    const message = await withResume(`record-digest:${userId}:${digestKey}:${issuedAt}`, resumeAfter);
    await assertSigned(message, issuedAt, signature);
    const user = await ctx.db.get(userId);
    if (user === null) return;
    const pending = user.pendingDigest;
    // A retry of an earlier record must not advance the current chunk.
    if (pending ? pending.digestKey !== digestKey : user.feedResumeAfter !== undefined) return;
    const now = Date.now();
    for (const p of posts) {
      const post = await ctx.db
        .query("posts")
        .withIndex("byKey", (q) => q.eq("key", p.key))
        .first();
      const postId: Id<"posts"> =
        post?._id ??
        (await ctx.db.insert("posts", {
          key: p.key,
          url: p.url,
          title: p.title,
          publication: p.publication,
          firstSeenAt: now,
        }));
      const revision = await ctx.db
        .query("contentRevisions")
        .withIndex("byPostAndHash", (q) => q.eq("postId", postId).eq("hash", p.hash))
        .first();
      const revisionId =
        revision?._id ?? (await ctx.db.insert("contentRevisions", { postId, hash: p.hash, createdAt: now }));
      const already = await ctx.db
        .query("deliveries")
        .withIndex("byUserAndPost", (q) => q.eq("userId", userId).eq("postKey", p.key))
        .collect();
      if (already.some((d) => d.digestKey === digestKey)) continue;
      await ctx.db.insert("deliveries", {
        userId,
        revisionId,
        postKey: p.key,
        digestKey,
        status: "sent",
        sentAt: now,
      });
    }
    const remaining = pending?.remaining;
    if (pending && remaining?.length) {
      const next = remaining[0];
      await ctx.db.patch(userId, {
        pendingDigest: {
          ...next,
          remaining: remaining.length > 1 ? remaining.slice(1) : undefined,
          resumeAfter: pending.resumeAfter,
        },
      });
      return;
    }
    await ctx.db.patch(userId, finishPass(resumeAfter ?? pending?.resumeAfter, now));
  },
});

/**
 * Remember the first chunk and all subsequent chunks before sending any of them.
 * Signature message: `begin-digest:<userId>:<digestKey>:<issuedAt>` plus, when
 * remaining is nonempty, `:` and SHA-256 hex of the compact JSON array of
 * `[digestKey, postKeys]` pairs encoded as UTF-8.
 */
export const beginDigest = mutation({
  args: {
    userId: v.id("users"),
    digestKey: v.string(),
    postKeys: v.array(v.string()),
    remaining: v.optional(v.array(digestChunk)),
    resumeAfter: v.optional(v.string()),
    issuedAt: v.number(),
    signature: v.string(),
  },
  handler: async (ctx, { userId, digestKey, postKeys, remaining, resumeAfter, issuedAt, signature }) => {
    let message = `begin-digest:${userId}:${digestKey}:${issuedAt}`;
    if (remaining?.length) {
      const chunks = JSON.stringify(remaining.map((chunk) => [chunk.digestKey, chunk.postKeys]));
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(chunks));
      message += `:${hex(hash)}`;
    }
    await assertSigned(await withResume(message, resumeAfter), issuedAt, signature);
    const user = await ctx.db.get(userId);
    if (user === null) return;
    await ctx.db.patch(userId, {
      pendingDigest: { digestKey, postKeys, remaining: remaining?.length ? remaining : undefined, resumeAfter },
    });
  },
});

/**
 * Nothing new to send in this slice: advance the cursor or close the daily slot.
 */
export const markNoDigest = mutation({
  args: {
    userId: v.id("users"), issuedAt: v.number(), signature: v.string(), resumeAfter: v.optional(v.string()),
  },
  handler: async (ctx, { userId, issuedAt, signature, resumeAfter }) => {
    const message = await withResume(`no-digest:${userId}:${issuedAt}`, resumeAfter);
    await assertSigned(message, issuedAt, signature);
    const user = await ctx.db.get(userId);
    if (user === null || user.pendingDigest !== undefined) return;
    await ctx.db.patch(userId, finishPass(resumeAfter, Date.now()));
  },
});
