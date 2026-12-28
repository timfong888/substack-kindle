import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation } from "./_generated/server";

/*
 * Cleaned newsletter Markdown, one Convex file per content hash, so a replayed
 * digest never depends on what the RSS feed serves now.
 */

export const RETENTION_MS = 30 * 24 * 60 * 60_000;
const PURGE_BATCH = 100;

/** Save the text (once per hash) and return its hash: hex SHA-256 of the UTF-8 bytes. */
export const store = internalAction({
  args: { markdown: v.string() },
  handler: async (ctx, { markdown }): Promise<string> => {
    const bytes = new TextEncoder().encode(markdown);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    if (await ctx.runMutation(internal.newsletterText.use, { hashes: [hash] })) return hash;

    const storageId = await ctx.storage.store(new Blob([bytes], { type: "text/markdown" }));
    try {
      await ctx.runMutation(internal.newsletterText.save, { hash, storageId });
    } catch (error) {
      await ctx.runMutation(internal.newsletterText.discard, { hash, storageId });
      throw error;
    }
    return hash;
  },
});

/** The stored texts, in the order asked. All of them or an error: never a subset. */
export const replay = internalAction({
  args: { hashes: v.array(v.string()) },
  handler: async (ctx, { hashes }): Promise<string[]> => {
    const ids: Id<"_storage">[] | null = await ctx.runMutation(internal.newsletterText.use, {
      hashes,
    });
    if (ids === null) throw new Error("Stored text missing");
    return await Promise.all(
      ids.map(async (id) => {
        const blob = await ctx.storage.get(id);
        if (blob === null) throw new Error("Stored text missing");
        return await blob.text();
      }),
    );
  },
});

/** Restart the retention clock and return the file ids, or null if any hash is absent. */
export const use = internalMutation({
  args: { hashes: v.array(v.string()) },
  handler: async (ctx, { hashes }) => {
    const ids: Id<"_storage">[] = [];
    for (const hash of hashes) {
      const row = await ctx.db
        .query("newsletterTexts")
        .withIndex("byHash", (q) => q.eq("hash", hash))
        .unique();
      if (row === null) return null;
      await ctx.db.patch(row._id, { lastUsedAt: Date.now() });
      ids.push(row.storageId);
    }
    return ids;
  },
});

export const save = internalMutation({
  args: { hash: v.string(), storageId: v.id("_storage") },
  handler: async (ctx, { hash, storageId }) => {
    const row = await ctx.db
      .query("newsletterTexts")
      .withIndex("byHash", (q) => q.eq("hash", hash))
      .unique();
    if (row === null) {
      await ctx.db.insert("newsletterTexts", { hash, storageId, lastUsedAt: Date.now() });
    } else {
      // A concurrent save won: keep its file.
      await ctx.storage.delete(storageId);
      await ctx.db.patch(row._id, { lastUsedAt: Date.now() });
    }
  },
});

/** Remove an uploaded file after a failed save, unless the row did commit. */
export const discard = internalMutation({
  args: { hash: v.string(), storageId: v.id("_storage") },
  handler: async (ctx, { hash, storageId }) => {
    const row = await ctx.db
      .query("newsletterTexts")
      .withIndex("byHash", (q) => q.eq("hash", hash))
      .unique();
    if (row?.storageId !== storageId) await ctx.storage.delete(storageId);
  },
});

/** Delete files last used more than RETENTION_MS ago. */
export const purge = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("newsletterTexts")
      .withIndex("byLastUsedAt", (q) => q.lt("lastUsedAt", Date.now() - RETENTION_MS))
      .take(PURGE_BATCH);
    for (const row of rows) {
      await ctx.storage.delete(row.storageId);
      await ctx.db.delete(row._id);
    }
    if (rows.length === PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.newsletterText.purge, {});
    }
  },
});
