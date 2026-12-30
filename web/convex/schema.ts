import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const emailKind = v.union(v.literal("newsletter"), v.literal("confirmation"));
export const postRef = v.object({
  key: v.string(),
  hash: v.string(),
  title: v.string(),
  publication: v.string(),
  published: v.number(),
});
// `note` is the digest's completeness line, kept so a replay shows the same one.
export const digestChunk = v.object({
  digestKey: v.string(),
  posts: v.array(postRef),
  note: v.optional(v.string()),
});

export default defineSchema({
  users: defineTable({
    clerkUserId: v.string(),
    email: v.string(),
    // Issued once on first creation and never changed afterwards.
    proxyAddress: v.string(),
    createdAt: v.number(),
    // Kindle step. The sender token is issued once (rotation is a later ticket);
    // the address the user approves on Amazon is kindle+<token>@KINDLE_SENDER_DOMAIN.
    senderToken: v.optional(v.string()),
    kindleEmail: v.optional(v.string()),
    amazonStore: v.optional(v.string()),
    testSentAt: v.optional(v.number()),
    testSentTo: v.optional(v.string()),
    // Set when the user taps "It arrived"; cleared when the Kindle address changes.
    kindleConfirmedAt: v.optional(v.number()),
    // "Send my first digest": the digest runner picks this up and clears it.
    digestRequestedAt: v.optional(v.number()),
    lastDigestAt: v.optional(v.number()),
    feedResumeAfter: v.optional(v.string()),
    // The runner's own JSON for its next run: posts reported as waiting, feeds not yet named as failed.
    digestCarry: v.optional(v.string()),
    // The next chunk and ordered remainder are stored before any sends, so
    // retries keep the same chunk boundaries and idempotency keys.
    pendingDigest: v.optional(v.object({
      ...digestChunk.fields,
      remaining: v.optional(v.array(digestChunk)),
      resumeAfter: v.optional(v.string()),
    })),
  })
    .index("byClerkUserId", ["clerkUserId"])
    .index("byProxyAddress", ["proxyAddress"])
    .index("bySenderToken", ["senderToken"]),

  // Publications a user reads, as RSS feeds (free posts in full, paid posts as previews).
  subscriptions: defineTable({
    userId: v.id("users"),
    feedUrl: v.string(),
    title: v.string(),
    addedAt: v.number(),
  })
    .index("byUser", ["userId"])
    .index("byUserAndFeed", ["userId", "feedUrl"]),

  // Content model: a post (one URL/guid) has immutable revisions (a hash of the
  // body as delivered); a delivery is one revision sent to one user in one digest.
  // Bodies are in `newsletterTexts`, so a replay never re-reads the feed.
  posts: defineTable({
    key: v.string(), // the feed item's guid (Substack: the canonical post URL)
    url: v.optional(v.string()),
    title: v.string(),
    publication: v.string(),
    firstSeenAt: v.number(),
  }).index("byKey", ["key"]),

  contentRevisions: defineTable({
    postId: v.id("posts"),
    hash: v.string(), // sha256 of the cleaned Markdown
    createdAt: v.number(),
  }).index("byPostAndHash", ["postId", "hash"]),

  deliveries: defineTable({
    userId: v.id("users"),
    revisionId: v.id("contentRevisions"),
    postKey: v.string(),
    digestKey: v.string(), // idempotency key of the digest email
    status: v.union(v.literal("sent"), v.literal("failed")),
    sentAt: v.number(),
  })
    .index("byUserAndPost", ["userId", "postKey"])
    .index("byUserAndSentAt", ["userId", "sentAt"]),

  // Clerk user ids are never reused. A tombstone stops a late or out-of-order
  // user.created / user.updated webhook from recreating a deleted user.
  deletedClerkUsers: defineTable({
    clerkUserId: v.string(),
    deletedAt: v.number(),
  }).index("byClerkUserId", ["clerkUserId"]),

  // Cleaned newsletter Markdown, one file per content hash (see newsletterText.ts).
  newsletterTexts: defineTable({
    hash: v.string(),
    storageId: v.id("_storage"),
    lastUsedAt: v.number(),
  })
    .index("byHash", ["hash"])
    .index("byLastUsedAt", ["lastUsedAt"]),

  receivedEmails: defineTable({
    userId: v.id("users"),
    resendEmailId: v.string(),
    messageId: v.optional(v.string()),
    from: v.string(),
    subject: v.string(),
    // Epoch milliseconds (Resend `created_at`).
    receivedAt: v.number(),
    // Bodies are absent until the fetch action stores them ("pending"), and are
    // dropped (with the matching *Truncated flag) when they would push the
    // document past Convex's ~1 MiB limit.
    html: v.optional(v.string()),
    text: v.optional(v.string()),
    htmlTruncated: v.optional(v.boolean()),
    textTruncated: v.optional(v.boolean()),
    bodyStatus: v.union(v.literal("pending"), v.literal("stored")),
    kind: emailKind,
    // Set once the pass-through copy to the user's own inbox was sent.
    forwardedAt: v.optional(v.number()),
  })
    .index("byResendEmailId", ["resendEmailId"])
    .index("byUserAndReceivedAt", ["userId", "receivedAt"])
    // Lets the dashboard read only confirmations, not every stored newsletter.
    .index("byUserKindAndReceivedAt", ["userId", "kind", "receivedAt"]),
});
