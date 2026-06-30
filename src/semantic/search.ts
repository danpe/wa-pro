/**
 * Semantic and hybrid search over the sidecar vector index.
 *
 * - semanticSearch: embed the query, brute-force cosine over candidate vectors,
 *   return the top-k canonical message ids with scores.
 * - hybridSearch: fuse the lexical FTS ranking (from the observer DB) with the
 *   semantic ranking via Reciprocal Rank Fusion, then hydrate full rows.
 *
 * The fusion step (`fuseRankings`) is a thin, pure wrapper so it can be unit
 * tested without a DB or embedder.
 */

import type { ObserverDB } from "../observer/db.js";
import type { Embedder } from "./embedder.js";
import type { SemanticIndex } from "./index-db.js";
import { cosineSimilarity, reciprocalRankFusion } from "./vector-math.js";

export interface SemanticHit {
  refId: number;
  messageId: string | null;
  accountId: string | null;
  conversationId: string | null;
  score: number;
}

export interface SemanticSearchOptions {
  index: SemanticIndex;
  embedder: Embedder;
  query: string;
  accountId?: string;
  conversationId?: string;
  limit?: number;
  /** Drop hits with cosine similarity below this threshold (default 0). */
  minScore?: number;
}

export async function semanticSearch(opts: SemanticSearchOptions): Promise<SemanticHit[]> {
  const limit = opts.limit ?? 50;
  const minScore = opts.minScore ?? 0;

  const [queryVec] = await opts.embedder.embed([opts.query]);
  const candidates = opts.index.getVectors({
    accountId: opts.accountId,
    conversationId: opts.conversationId,
  });

  const scored = candidates
    .map((c) => ({
      refId: c.refId,
      messageId: c.messageId,
      accountId: c.accountId,
      conversationId: c.conversationId,
      score: cosineSimilarity(queryVec, c.vector),
    }))
    .filter((h) => h.score > minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return scored;
}

/**
 * Pure fusion of two id-ranked lists (already best-first) into a single ranked
 * list of ids. Exposed for testing and reuse.
 */
export function fuseRankings(
  ftsIds: number[],
  semanticIds: number[],
  k = 60,
): Array<{ id: number; score: number }> {
  return reciprocalRankFusion([ftsIds, semanticIds], k).map((h) => ({
    id: h.id as number,
    score: h.score,
  }));
}

export interface HybridSearchOptions {
  db: ObserverDB;
  index: SemanticIndex;
  embedder: Embedder;
  query: string;
  accountId?: string;
  conversationId?: string;
  /** Number of fused results to return (default 50). */
  limit?: number;
  /** How many candidates to pull from each retriever before fusing (default 100). */
  candidates?: number;
  /** RRF damping constant (default 60). */
  k?: number;
}

export interface HybridHit extends Record<string, unknown> {
  fused_score: number;
}

export async function hybridSearch(opts: HybridSearchOptions): Promise<HybridHit[]> {
  const limit = opts.limit ?? 50;
  const candidates = opts.candidates ?? 100;

  // Lexical leg — FTS5 (or LIKE fallback) from the canonical DB.
  const ftsRows = opts.db.searchFts({
    query: opts.query,
    group: opts.conversationId,
    accountId: opts.accountId,
    limit: candidates,
  });
  const ftsIds = ftsRows.map((r) => r.id as number);

  // Semantic leg — vector similarity from the sidecar index.
  const semanticHits = await semanticSearch({
    index: opts.index,
    embedder: opts.embedder,
    query: opts.query,
    accountId: opts.accountId,
    conversationId: opts.conversationId,
    limit: candidates,
  });
  const semanticIds = semanticHits.map((h) => h.refId);

  const fused = fuseRankings(ftsIds, semanticIds, opts.k).slice(0, limit);
  if (fused.length === 0) return [];

  // Hydrate full rows and re-attach the fused score, preserving fused order.
  const byId = new Map<number, Record<string, unknown>>();
  for (const row of opts.db.getMessagesByIds(fused.map((f) => f.id))) {
    byId.set(row.id as number, row);
  }

  const out: HybridHit[] = [];
  for (const f of fused) {
    const row = byId.get(f.id);
    if (row) out.push({ ...row, fused_score: f.score });
  }
  return out;
}
