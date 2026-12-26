// The publications a user reads, saved as RSS feed URLs. Users add them by
// pasting a URL or Substack handle, or by searching Substack by name.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";

export const MAX_SUBSCRIPTIONS = 300;
export const MAX_BULK_INPUTS = 300;
// Leave time to persist and return partial results before Convex's action timeout.
const BULK_DISCOVERY_BUDGET_MS = 8 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const SEARCH_LIMIT = 8;
/** Substack's public publication search, as used by its own site search. */
export const SUBSTACK_SEARCH_API = "https://substack.com/api/v1/publication/search";

async function userFor(ctx: QueryCtx | MutationCtx): Promise<Doc<"users"> | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) return null;
  return await ctx.db
    .query("users")
    .withIndex("byClerkUserId", (q) => q.eq("clerkUserId", identity.subject))
    .unique();
}

/** The signed-in user's publications, A to Z. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await userFor(ctx);
    if (user === null) return [];
    const rows = await ctx.db
      .query("subscriptions")
      .withIndex("byUser", (q) => q.eq("userId", user._id))
      .collect();
    return rows
      .map((r) => ({ id: r._id, title: r.title, feedUrl: r.feedUrl }))
      .sort((a, b) => a.title.localeCompare(b.title));
  },
});

export const remove = mutation({
  args: { id: v.id("subscriptions") },
  handler: async (ctx, { id }) => {
    const user = await userFor(ctx);
    const row = await ctx.db.get(id);
    if (user === null || row === null || row.userId !== user._id) return;
    await ctx.db.delete(id);
  },
});

export const userIdForClerk = internalQuery({
  args: { clerkUserId: v.string() },
  handler: async (ctx, { clerkUserId }) => {
    const user = await ctx.db
      .query("users")
      .withIndex("byClerkUserId", (q) => q.eq("clerkUserId", clerkUserId))
      .unique();
    if (user === null) return null;
    const count = (
      await ctx.db
        .query("subscriptions")
        .withIndex("byUser", (q) => q.eq("userId", user._id))
        .collect()
    ).length;
    return { userId: user._id, full: count >= MAX_SUBSCRIPTIONS };
  },
});

/** Insert unless the user already has this feed. Returns "added" | "exists" | "full". */
export const insert = internalMutation({
  args: { userId: v.id("users"), feedUrl: v.string(), title: v.string() },
  handler: async (ctx, { userId, feedUrl, title }) => {
    // The user may have been deleted while the feed was being resolved.
    if ((await ctx.db.get(userId)) === null) return "full" as const;
    const existing = await ctx.db
      .query("subscriptions")
      .withIndex("byUserAndFeed", (q) => q.eq("userId", userId).eq("feedUrl", feedUrl))
      .first();
    if (existing !== null) return "exists" as const;
    const count = (
      await ctx.db
        .query("subscriptions")
        .withIndex("byUser", (q) => q.eq("userId", userId))
        .collect()
    ).length;
    if (count >= MAX_SUBSCRIPTIONS) return "full" as const;
    await ctx.db.insert("subscriptions", { userId, feedUrl, title, addedAt: Date.now() });
    return "added" as const;
  },
});

/** Resolve what the user typed to a feed and save it. */
export const add = action({
  args: { input: v.string() },
  handler: async (ctx, { input }): Promise<{ status: "added" | "exists" | "full"; title: string }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) throw new Error("Not signed in");
    const account = await ctx.runQuery(internal.subscriptions.userIdForClerk, {
      clerkUserId: identity.subject,
    });
    if (account === null) throw new Error("Your account isn't ready yet");
    // Fail fast before any network work; insert re-checks the limit atomically.
    if (account.full) return { status: "full", title: "" };
    const { userId } = account;
    const feed = await ctx.runAction(internal.feedFetch.resolve, { input });
    if (feed === null) {
      throw new Error("Couldn't find a feed there. Try the publication's home page URL.");
    }
    const status = await ctx.runMutation(internal.subscriptions.insert, { userId, ...feed });
    return { status, title: feed.title };
  },
});

export type BulkAddResult = {
  added: number;
  exists: number;
  failed: number;
  full: boolean;
  unchecked: string[];
};

/**
 * Add multiple publications at once from a list of URLs or Substack handles.
 * Each input is resolved to its RSS feed and stored once per unique feed URL.
 * Duplicates within the batch and against existing subscriptions are silently skipped.
 * Returns a summary of what happened.
 */
export const bulkAdd = action({
  args: { inputs: v.array(v.string()) },
  handler: async (ctx, { inputs }): Promise<BulkAddResult> => {
    if (inputs.length > MAX_BULK_INPUTS) {
      throw new Error(
        `Too many inputs: ${inputs.length} exceeds the ${MAX_BULK_INPUTS}-item limit`,
      );
    }
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) throw new Error("Not signed in");
    const account = await ctx.runQuery(internal.subscriptions.userIdForClerk, {
      clerkUserId: identity.subject,
    });
    if (account === null) throw new Error("Your account isn't ready yet");
    // Deduplicate raw inputs before resolving to avoid redundant network calls.
    const uniqueInputs = [...new Set(inputs.map((s) => s.trim()).filter(Boolean))];
    const result: BulkAddResult = { added: 0, exists: 0, failed: 0, full: account.full, unchecked: [] };
    if (account.full) return { ...result, unchecked: uniqueInputs };
    const { userId } = account;
    // Also deduplicate resolved feed URLs within this batch so we don't insert twice.
    const seenFeedUrls = new Set<string>();

    const deadline = Date.now() + BULK_DISCOVERY_BUDGET_MS;
    for (const [index, trimmed] of uniqueInputs.entries()) {
      if (Date.now() >= deadline) {
        result.unchecked = uniqueInputs.slice(index);
        break;
      }
      let feed: { feedUrl: string; title: string } | null = null;
      try {
        feed = await ctx.runAction(internal.feedFetch.resolve, { input: trimmed, deadline });
      } catch {
        // A lookup interrupted by the import deadline is eligible for retry.
      }
      if (feed === null) {
        if (Date.now() >= deadline) {
          result.unchecked = uniqueInputs.slice(index);
          break;
        }
        result.failed++;
        continue;
      }
      if (seenFeedUrls.has(feed.feedUrl)) {
        result.exists++;
        continue;
      }
      seenFeedUrls.add(feed.feedUrl);
      const status = await ctx.runMutation(internal.subscriptions.insert, { userId, ...feed });
      if (status === "added") result.added++;
      else if (status === "exists") result.exists++;
      else {
        result.full = true;
        result.unchecked = uniqueInputs.slice(index + 1);
        break;
      }
    }
    return result;
  },
});

type SearchHit = { name: string; url: string };

/** Pull name + home URL out of Substack's search response; tolerant of shape changes. */
export function parseSearchResults(data: unknown): SearchHit[] {
  const pubs = (data as { publications?: unknown })?.publications;
  if (!Array.isArray(pubs)) return [];
  const hits: SearchHit[] = [];
  for (const p of pubs as Array<Record<string, unknown>>) {
    const name = typeof p.name === "string" ? p.name : null;
    const custom = typeof p.custom_domain === "string" && p.custom_domain ? p.custom_domain : null;
    const sub = typeof p.subdomain === "string" && p.subdomain ? p.subdomain : null;
    const host = custom ?? (sub ? `${sub}.substack.com` : null);
    if (name && host) hits.push({ name, url: `https://${host}` });
  }
  return hits.slice(0, SEARCH_LIMIT);
}

/** Search Substack publications by name. Returns [] when search is unavailable. */
export const search = action({
  args: { query: v.string() },
  handler: async (ctx, { query: q }): Promise<SearchHit[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) throw new Error("Not signed in");
    const term = q.trim();
    if (term.length < 2) return [];
    const url = `${SUBSTACK_SEARCH_API}?query=${encodeURIComponent(term)}&page=0&limit=${SEARCH_LIMIT}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) return [];
      return parseSearchResults(await res.json());
    } catch {
      return [];
    }
  },
});
