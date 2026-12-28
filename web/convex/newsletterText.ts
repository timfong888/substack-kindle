import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type ActionCtx, action, internalAction, internalMutation } from "./_generated/server";
import { assertSigned } from "./pipeline";

/*
 * Cleaned newsletter Markdown, one Convex file per content hash, so a replayed
 * digest never depends on what the RSS feed serves now.
 */

export const RETENTION_MS = 30 * 24 * 60 * 60_000;
const PURGE_BATCH = 100;

/** Hex SHA-256 of the UTF-8 bytes. */
async function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Save the text once per hash and return the hash. */
async function storeText(ctx: ActionCtx, bytes: Uint8Array<ArrayBuffer>, hash: string) {
  if (await ctx.runMutation(internal.newsletterText.use, { hashes: [hash] })) return hash;

  const storageId = await ctx.storage.store(new Blob([bytes], { type: "text/markdown" }));
  try {
    await ctx.runMutation(internal.newsletterText.save, { hash, storageId });
  } catch (error) {
    await ctx.runMutation(internal.newsletterText.discard, { hash, storageId });
    throw error;
  }
  return hash;
}

/** The stored texts, in the order asked, or null if any is missing: never a subset. */
async function readTexts(ctx: ActionCtx, hashes: string[]): Promise<string[] | null> {
  const ids: Id<"_storage">[] | null = await ctx.runMutation(internal.newsletterText.use, {
    hashes,
  });
  if (ids === null) return null;
  const blobs = await Promise.all(ids.map((id) => ctx.storage.get(id)));
  if (!blobs.every((blob) => blob !== null)) return null;
  return await Promise.all(blobs.map((blob) => blob.text()));
}

export const store = internalAction({
  args: { markdown: v.string() },
  handler: async (ctx, { markdown }): Promise<string> => {
    const bytes = new TextEncoder().encode(markdown);
    return await storeText(ctx, bytes, await sha256Hex(bytes));
  },
});

export const replay = internalAction({
  args: { hashes: v.array(v.string()) },
  handler: async (ctx, { hashes }): Promise<string[]> => {
    const texts = await readTexts(ctx, hashes);
    if (texts === null) throw new Error("Stored text missing");
    return texts;
  },
});

/*
 * Public wrappers for the Python runner, signed like pipeline.ts.
 * Signature messages: `store-text:<hash>:<issuedAt>` and
 * `replay-text:<hashes joined by ",">:<issuedAt>`.
 */

export const signedStore = action({
  args: { markdown: v.string(), issuedAt: v.number(), signature: v.string() },
  handler: async (ctx, { markdown, issuedAt, signature }): Promise<string> => {
    const bytes = new TextEncoder().encode(markdown);
    const hash = await sha256Hex(bytes);
    await assertSigned(`store-text:${hash}:${issuedAt}`, issuedAt, signature);
    return await storeText(ctx, bytes, hash);
  },
});

/** Missing text is `null`, not an error: production hides error messages from clients. */
export const signedReplay = action({
  args: { hashes: v.array(v.string()), issuedAt: v.number(), signature: v.string() },
  handler: async (ctx, { hashes, issuedAt, signature }): Promise<string[] | null> => {
    await assertSigned(`replay-text:${hashes.join(",")}:${issuedAt}`, issuedAt, signature);
    return await readTexts(ctx, hashes);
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
