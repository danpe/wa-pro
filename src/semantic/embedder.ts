/**
 * Embedding provider abstraction.
 *
 * Two implementations ship today:
 *   - HashEmbedder   — deterministic, offline, zero-dependency. Used by default
 *                      and in tests. Good enough for local fuzzy retrieval and
 *                      for exercising the whole index/search pipeline without
 *                      network access or API keys.
 *   - OpenAIEmbedder — real dense embeddings via the OpenAI REST API. Gated
 *                      behind `WA_PRO_EMBED_PROVIDER=openai` + `OPENAI_API_KEY`
 *                      so it is never invoked by accident (e.g. in tests).
 *
 * To plug in another provider (Cohere, Voyage, a local server, …) implement
 * the `Embedder` interface and extend `createEmbedder`.
 */

import { l2Normalize } from "./vector-math.js";

export interface Embedder {
  /** Stable identifier for the embedding space, e.g. "hash-v1-256" or "text-embedding-3-small". */
  readonly model: string;
  /** Vector dimensionality this embedder produces. */
  readonly dim: number;
  /** Embed a batch of texts. Returns one unit-length Float32Array per input. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

// ── Content hashing (change detection) ────────────────────────────────

/** FNV-1a 32-bit hash. Deterministic across runs and platforms. */
export function fnv1a(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Short stable hash of message content, used to detect when a row needs re-embedding. */
export function contentHash(text: string): string {
  return fnv1a(text).toString(16).padStart(8, "0");
}

// ── Tokenization ──────────────────────────────────────────────────────

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

// ── HashEmbedder ──────────────────────────────────────────────────────

/**
 * Deterministic "feature hashing" embedder (a.k.a. the hashing trick).
 *
 * Tokens and adjacent-token bigrams are hashed into a fixed-width vector with
 * a signed contribution, sub-linear (sqrt) term-frequency weighting, then L2
 * normalized. It is NOT semantic in the neural sense, but similar texts share
 * tokens/bigrams and therefore land near each other under cosine similarity —
 * enough to validate the full pipeline and to provide useful lexical-fuzzy
 * recall offline.
 */
export class HashEmbedder implements Embedder {
  readonly model: string;
  readonly dim: number;

  constructor(opts: { dim?: number } = {}) {
    this.dim = opts.dim ?? 256;
    this.model = `hash-v1-${this.dim}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedOne(t));
  }

  private embedOne(text: string): Float32Array {
    const vec = new Float32Array(this.dim);
    const tokens = tokenize(text);

    // Count unigrams and adjacent bigrams.
    const counts = new Map<string, number>();
    const add = (feature: string) =>
      counts.set(feature, (counts.get(feature) ?? 0) + 1);
    for (let i = 0; i < tokens.length; i++) {
      add(tokens[i]);
      if (i + 1 < tokens.length) add(`${tokens[i]} ${tokens[i + 1]}`);
    }

    // Hash each feature into a bucket with a signed, sqrt-tf-weighted contribution.
    for (const [feature, count] of counts) {
      const h = fnv1a(feature);
      const bucket = h % this.dim;
      // Use a separate bit of the hash for the sign to reduce collisions.
      const sign = (h & 0x80000000) !== 0 ? -1 : 1;
      vec[bucket] += sign * Math.sqrt(count);
    }

    return l2Normalize(vec);
  }
}

// ── OpenAIEmbedder ────────────────────────────────────────────────────

const DEFAULT_OPENAI_MODEL = "text-embedding-3-small"; // 1536 dims
const OPENAI_MODEL_DIMS: Record<string, number> = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
};

/**
 * Real embeddings via the OpenAI REST API (uses global `fetch`, Node 18+).
 *
 * Requires `OPENAI_API_KEY`. Model is configurable via `WA_PRO_EMBED_MODEL`.
 * The reported `dim` is a best-effort default for the model; the actual
 * dimension is taken from the first API response and is what gets persisted.
 */
export class OpenAIEmbedder implements Embedder {
  readonly model: string;
  dim: number;
  private apiKey: string;
  private baseUrl: string;

  constructor(opts: { model?: string; apiKey?: string; baseUrl?: string } = {}) {
    this.model = opts.model ?? process.env.WA_PRO_EMBED_MODEL ?? DEFAULT_OPENAI_MODEL;
    this.dim = OPENAI_MODEL_DIMS[this.model] ?? 1536;
    const key = opts.apiKey ?? process.env.OPENAI_API_KEY;
    if (!key) {
      throw new Error(
        "OpenAIEmbedder requires an API key. Set OPENAI_API_KEY (and WA_PRO_EMBED_PROVIDER=openai).",
      );
    }
    this.apiKey = key;
    this.baseUrl = opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenAI embeddings request failed (${res.status}): ${body.slice(0, 500)}`);
    }
    const json = (await res.json()) as {
      data: Array<{ embedding: number[]; index: number }>;
    };
    // Responses are not guaranteed ordered; sort by index to match input order.
    const ordered = [...json.data].sort((a, b) => a.index - b.index);
    const vectors = ordered.map((d) => Float32Array.from(d.embedding));
    if (vectors.length > 0) this.dim = vectors[0].length;
    return vectors;
  }
}

// ── Factory ───────────────────────────────────────────────────────────

export type EmbedProvider = "hash" | "openai";

/**
 * Select an embedder. Provider precedence:
 *   1. explicit `opts.provider`
 *   2. `WA_PRO_EMBED_PROVIDER` env
 *   3. default "hash" (deterministic, offline, safe)
 *
 * "hash" is the default on purpose: it keeps tests and first-run usage
 * deterministic and free, and never makes a network call. Opt into real
 * embeddings explicitly with `WA_PRO_EMBED_PROVIDER=openai`.
 */
export function createEmbedder(opts: { provider?: EmbedProvider; dim?: number } = {}): Embedder {
  const provider =
    opts.provider ?? (process.env.WA_PRO_EMBED_PROVIDER as EmbedProvider | undefined) ?? "hash";
  if (provider === "openai") {
    return new OpenAIEmbedder();
  }
  return new HashEmbedder({ dim: opts.dim });
}
