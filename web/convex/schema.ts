import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const emailKind = v.union(v.literal("newsletter"), v.literal("confirmation"));

export default defineSchema({
  users: defineTable({
    clerkUserId: v.string(),
    email: v.string(),
    // Issued once on first creation and never changed afterwards.
    proxyAddress: v.string(),
    createdAt: v.number(),
  })
    .index("byClerkUserId", ["clerkUserId"])
    .index("byProxyAddress", ["proxyAddress"]),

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
