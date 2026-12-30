// Interface for the Python digest runner. Public functions guarded by an HMAC
// over PIPELINE_SHARED_SECRET (same scheme and rationale as pipeline.ts): the
// runner never holds a Convex admin key, and the raw secret never travels.
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { senderAddress } from "./kindle";
import { assertSigned } from "./pipeline";
import { digestChunk, postRef } from "./schema";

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

/** Signed optional state: append `:<label>:<sha256 of value>` for each value that is set. */
async function withState(message: string, resumeAfter: string | undefined, carry: string | undefined) {
  for (const [label, value] of [["resume-after", resumeAfter], ["carry", carry]]) {
    if (value === undefined) continue;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    message += `:${label}:${hex(hash)}`;
  }
  return message;
}

function finishPass(resumeAfter: string | undefined, now: number) {
  return {
    pendingDigest: undefined,
    feedResumeAfter: resumeAfter,
    ...(resumeAfter === undefined ? { lastDigestAt: now, digestRequestedAt: undefined } : {}),
  };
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
        digestCarry: user.digestCarry ?? null,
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
    issuedAt: v.number(),
    signature: v.string(),
  },
  handler: async (ctx, { userId, digestKey, posts, issuedAt, signature }) => {
    await assertSigned(`record-digest:${userId}:${digestKey}:${issuedAt}`, issuedAt, signature);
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
    await ctx.db.patch(userId, finishPass(pending?.resumeAfter, now));
  },
});

/**
 * Remember the first chunk and all subsequent chunks before sending any of them.
 * Signature message: `begin-digest:<userId>:<digestKey>:<issuedAt>:<hash>`, where
 * hash is SHA-256 hex of the compact JSON array, over every chunk, of
 * `[digestKey, [[key, hash, title, publication, published], …], note or ""]` as UTF-8.
 */
export const beginDigest = mutation({
  args: {
    userId: v.id("users"),
    digestKey: v.string(),
    posts: v.array(postRef),
    note: v.optional(v.string()),
    remaining: v.optional(v.array(digestChunk)),
    resumeAfter: v.optional(v.string()),
    carry: v.optional(v.string()),
    issuedAt: v.number(),
    signature: v.string(),
  },
  handler: async (ctx, { userId, issuedAt, signature, remaining, resumeAfter, carry, ...first }) => {
    const chunks = JSON.stringify(
      [first, ...(remaining ?? [])].map((chunk) => [
        chunk.digestKey,
        chunk.posts.map((p) => [p.key, p.hash, p.title, p.publication, p.published]),
        chunk.note ?? "",
      ]),
    );
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(chunks));
    const message = `begin-digest:${userId}:${first.digestKey}:${issuedAt}:${hex(hash)}`;
    await assertSigned(await withState(message, resumeAfter, carry), issuedAt, signature);
    const user = await ctx.db.get(userId);
    if (user === null) return;
    await ctx.db.patch(userId, {
      digestCarry: carry,
      pendingDigest: { ...first, remaining: remaining?.length ? remaining : undefined, resumeAfter },
    });
  },
});

/**
 * Nothing new to send in this slice: advance the cursor or close the daily slot.
 */
export const markNoDigest = mutation({
  args: {
    userId: v.id("users"), issuedAt: v.number(), signature: v.string(), resumeAfter: v.optional(v.string()),
    carry: v.optional(v.string()),
  },
  handler: async (ctx, { userId, issuedAt, signature, resumeAfter, carry }) => {
    const message = await withState(`no-digest:${userId}:${issuedAt}`, resumeAfter, carry);
    await assertSigned(message, issuedAt, signature);
    const user = await ctx.db.get(userId);
    if (user === null || user.pendingDigest !== undefined) return;
    await ctx.db.patch(userId, { ...finishPass(resumeAfter, Date.now()), digestCarry: carry });
  },
});
