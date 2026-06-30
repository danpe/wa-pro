/**
 * Indexer — walk the canonical observer DB and populate the sidecar vector
 * index. Incremental by default (resumes from a per-scope high-water mark);
 * `rebuild` wipes the index and starts over.
 */

import type { ObserverDB } from "../observer/db.js";
import type { Embedder } from "./embedder.js";
import { contentHash } from "./embedder.js";
import type { SemanticIndex } from "./index-db.js";

export interface IndexResult {
  scanned: number;
  embedded: number;
  model: string;
  dim: number;
  watermark: number;
}

export interface IndexOptions {
  source: ObserverDB;
  index: SemanticIndex;
  embedder: Embedder;
  accountId?: string;
  /** Max messages to embed in this run (default 1000). */
  limit?: number;
  /** Embedding batch size handed to the provider (default 64). */
  batchSize?: number;
  /** Wipe the index and re-embed from scratch. */
  rebuild?: boolean;
  /** Provide a clock for deterministic tests; defaults to Date.now. */
  now?: () => number;
}

/** Scope key for the high-water mark — per account, or a shared "_all" bucket. */
function scopeKey(accountId?: string): string {
  return accountId ?? "_all";
}

export async function indexMessages(opts: IndexOptions): Promise<IndexResult> {
  const { source, index, embedder } = opts;
  const limit = opts.limit ?? 1000;
  const batchSize = opts.batchSize ?? 64;
  const now = opts.now ?? Date.now;
  const scope = scopeKey(opts.accountId);

  if (opts.rebuild) index.clear();

  // Guard against mixing embedding spaces in one index.
  const existing = index.getModelInfo();
  if (existing && existing.model !== embedder.model) {
    throw new Error(
      `Index was built with model "${existing.model}" (dim ${existing.dim}) but the active ` +
        `embedder is "${embedder.model}" (dim ${embedder.dim}). Re-run with --rebuild to start over.`,
    );
  }
  index.setModelInfo(embedder.model, embedder.dim);

  const afterId = opts.rebuild ? 0 : index.getWatermark(scope);
  const rows = source.getMessagesForEmbedding({
    afterId,
    accountId: opts.accountId,
    limit,
  });

  let embedded = 0;
  let maxRef = afterId;

  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const texts = batch.map((r) => buildEmbedText(r));
    const vectors = await embedder.embed(texts);

    batch.forEach((r, j) => {
      const refId = r.id as number;
      index.upsert(
        {
          refId,
          messageId: (r.message_id as string | null) ?? null,
          accountId: (r.account_id as string | null) ?? null,
          conversationId: (r.conversation_id as string | null) ?? null,
          contentHash: contentHash(texts[j]),
          model: embedder.model,
          dim: embedder.dim,
          vector: vectors[j],
        },
        now(),
      );
      embedded++;
      if (refId > maxRef) maxRef = refId;
    });
  }

  if (maxRef > afterId) index.setWatermark(scope, maxRef);
  index.flush();

  return {
    scanned: rows.length,
    embedded,
    model: embedder.model,
    dim: embedder.dim,
    watermark: maxRef,
  };
}

/**
 * Build the text fed to the embedder for a message row. Sender and group names
 * are prepended as light context so retrieval can lean on who/where as well as
 * what was said.
 */
export function buildEmbedText(row: Record<string, unknown>): string {
  const parts: string[] = [];
  const sender = row.sender_name as string | undefined;
  const group = row.group_name as string | undefined;
  if (sender) parts.push(sender);
  if (group) parts.push(group);
  const prefix = parts.length ? `[${parts.join(" / ")}] ` : "";
  return `${prefix}${(row.content as string | undefined) ?? ""}`.trim();
}
