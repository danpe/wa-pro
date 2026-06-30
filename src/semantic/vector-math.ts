/**
 * Pure vector / ranking math for the semantic index.
 *
 * Everything here is dependency-free and deterministic so it can be unit
 * tested in isolation from sql.js, the embedding provider, and the network.
 */

/** Cosine similarity of two equal-length vectors. Returns 0 for degenerate input. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** In-place L2 normalization. Returns the same array for chaining. */
export function l2Normalize(v: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < v.length; i++) v[i] = v[i] / norm;
  }
  return v;
}

/** Serialize a Float32Array to a Uint8Array suitable for a sql.js BLOB bind. */
export function serializeVector(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

/**
 * Deserialize a BLOB (Uint8Array) back into a Float32Array.
 * Copies into a fresh, 4-byte-aligned buffer so the result is independent
 * of how sql.js allocated the source bytes.
 */
export function deserializeVector(buf: Uint8Array): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

export interface RankedHit {
  id: number | string;
  score: number;
}

/**
 * Reciprocal Rank Fusion — combine several independently-ranked result lists
 * into a single ranking. Each input list is an array of ids already ordered
 * best-first. An item's fused score is the sum over lists of 1 / (k + rank),
 * where rank is 1-based. Items appearing high in multiple lists rise to the
 * top. `k` (default 60, the value from the original RRF paper) damps the
 * influence of any single list's top ranks.
 *
 * Pure and order-stable: ties are broken by first appearance across the input
 * lists, which keeps output deterministic for tests.
 */
export function reciprocalRankFusion(
  rankedLists: Array<Array<number | string>>,
  k = 60,
): RankedHit[] {
  const scores = new Map<number | string, number>();
  const firstSeen = new Map<number | string, number>();
  let order = 0;

  for (const list of rankedLists) {
    for (let rank = 0; rank < list.length; rank++) {
      const id = list[rank];
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
      if (!firstSeen.has(id)) firstSeen.set(id, order++);
    }
  }

  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (firstSeen.get(a.id) ?? 0) - (firstSeen.get(b.id) ?? 0);
    });
}
