import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ObserverDB } from "../src/observer/db.js";
import { SemanticIndex, deriveIndexPath } from "../src/semantic/index-db.js";
import {
  HashEmbedder,
  contentHash,
  createEmbedder,
  fnv1a,
} from "../src/semantic/embedder.js";
import {
  cosineSimilarity,
  deserializeVector,
  l2Normalize,
  reciprocalRankFusion,
  serializeVector,
} from "../src/semantic/vector-math.js";
import { indexMessages, buildEmbedText } from "../src/semantic/indexer.js";
import { fuseRankings, hybridSearch, semanticSearch } from "../src/semantic/search.js";

// ── Pure vector math ────────────────────────────────────────────────

describe("vector-math", () => {
  it("cosineSimilarity is 1 for identical vectors, 0 for orthogonal", () => {
    const a = Float32Array.from([1, 2, 3]);
    expect(cosineSimilarity(a, a)).toBeCloseTo(1, 6);
    expect(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1]))).toBe(0);
  });

  it("cosineSimilarity guards degenerate input", () => {
    expect(cosineSimilarity(Float32Array.from([0, 0]), Float32Array.from([1, 1]))).toBe(0);
    expect(cosineSimilarity(Float32Array.from([1]), Float32Array.from([1, 2]))).toBe(0);
    expect(cosineSimilarity(new Float32Array(0), new Float32Array(0))).toBe(0);
  });

  it("l2Normalize produces a unit vector", () => {
    const v = l2Normalize(Float32Array.from([3, 4]));
    expect(Math.hypot(v[0], v[1])).toBeCloseTo(1, 6);
  });

  it("serialize/deserialize round-trips a vector", () => {
    const v = Float32Array.from([0.5, -1.25, 3.0, 0]);
    const restored = deserializeVector(serializeVector(v));
    expect(Array.from(restored)).toEqual(Array.from(v));
  });

  it("reciprocalRankFusion rewards items ranked high in multiple lists", () => {
    // id 2 appears high in both lists, so it should win.
    const fused = reciprocalRankFusion([
      [1, 2, 3],
      [2, 4, 1],
    ]);
    expect(fused[0].id).toBe(2);
    const ids = fused.map((f) => f.id);
    expect(new Set(ids)).toEqual(new Set([1, 2, 3, 4]));
  });

  it("reciprocalRankFusion breaks ties by first appearance (deterministic)", () => {
    const fused = reciprocalRankFusion([
      [10, 20],
      [30, 40],
    ]);
    // 10 and 30 both rank 0 in their lists → equal score; 10 seen first.
    expect(fused[0].id).toBe(10);
    expect(fused[1].id).toBe(30);
  });
});

// ── Embedder ────────────────────────────────────────────────────────

describe("HashEmbedder", () => {
  it("is deterministic and produces unit vectors of the configured dim", async () => {
    const e = new HashEmbedder({ dim: 128 });
    expect(e.dim).toBe(128);
    expect(e.model).toBe("hash-v1-128");
    const [a] = await e.embed(["hello world"]);
    const [b] = await e.embed(["hello world"]);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(a.length).toBe(128);
    let norm = 0;
    for (const x of a) norm += x * x;
    expect(Math.sqrt(norm)).toBeCloseTo(1, 5);
  });

  it("places similar texts closer than unrelated ones", async () => {
    const e = new HashEmbedder({ dim: 512 });
    const [q, near, far] = await e.embed([
      "let's schedule the team meeting tomorrow",
      "can we schedule a team meeting tomorrow morning",
      "the cat sat on a sunny windowsill",
    ]);
    expect(cosineSimilarity(q, near)).toBeGreaterThan(cosineSimilarity(q, far));
  });

  it("empty text yields a zero vector", async () => {
    const e = new HashEmbedder({ dim: 64 });
    const [v] = await e.embed([""]);
    expect(v.every((x) => x === 0)).toBe(true);
  });

  it("fnv1a and contentHash are stable", () => {
    expect(fnv1a("abc")).toBe(fnv1a("abc"));
    expect(contentHash("hello")).toBe(contentHash("hello"));
    expect(contentHash("hello")).not.toBe(contentHash("world"));
  });

  it("createEmbedder defaults to the hash provider", () => {
    const prev = process.env.WA_PRO_EMBED_PROVIDER;
    delete process.env.WA_PRO_EMBED_PROVIDER;
    try {
      const e = createEmbedder();
      expect(e).toBeInstanceOf(HashEmbedder);
    } finally {
      if (prev !== undefined) process.env.WA_PRO_EMBED_PROVIDER = prev;
    }
  });
});

// ── Index DB ────────────────────────────────────────────────────────

describe("SemanticIndex", () => {
  let index: SemanticIndex;

  beforeEach(async () => {
    index = await SemanticIndex.create(":memory:");
  });

  it("upserts, counts, and reads back vectors", () => {
    const vec = l2Normalize(Float32Array.from([1, 2, 3, 4]));
    index.upsert(
      {
        refId: 1,
        messageId: "m1",
        accountId: "main",
        conversationId: "c1",
        contentHash: "abcd",
        model: "hash-v1-4",
        dim: 4,
        vector: vec,
      },
      1000,
    );
    expect(index.count()).toBe(1);
    expect(index.hasEmbedding(1)).toBe(true);
    expect(index.hasEmbedding(2)).toBe(false);

    const [row] = index.getVectors();
    expect(row.refId).toBe(1);
    expect(row.accountId).toBe("main");
    expect(Array.from(row.vector)).toEqual(Array.from(vec));
  });

  it("filters vectors by account and conversation", () => {
    const v = l2Normalize(Float32Array.from([1, 0]));
    index.upsert({ refId: 1, messageId: null, accountId: "a", conversationId: "x", contentHash: "h", model: "m", dim: 2, vector: v }, 1);
    index.upsert({ refId: 2, messageId: null, accountId: "b", conversationId: "y", contentHash: "h", model: "m", dim: 2, vector: v }, 1);
    expect(index.getVectors({ accountId: "a" })).toHaveLength(1);
    expect(index.getVectors({ conversationId: "y" })).toHaveLength(1);
    expect(index.count("a")).toBe(1);
  });

  it("tracks model info and watermarks", () => {
    expect(index.getModelInfo()).toBeUndefined();
    index.setModelInfo("hash-v1-256", 256);
    expect(index.getModelInfo()).toEqual({ model: "hash-v1-256", dim: 256 });

    expect(index.getWatermark("main")).toBe(0);
    index.setWatermark("main", 42);
    expect(index.getWatermark("main")).toBe(42);
  });

  it("clear() wipes embeddings and meta", () => {
    index.setModelInfo("m", 2);
    index.upsert({ refId: 1, messageId: null, accountId: "a", conversationId: "x", contentHash: "h", model: "m", dim: 2, vector: Float32Array.from([1, 0]) }, 1);
    index.clear();
    expect(index.count()).toBe(0);
    expect(index.getModelInfo()).toBeUndefined();
  });

  it("deriveIndexPath places the sidecar next to the observer DB", () => {
    expect(deriveIndexPath("/tmp/wa/messages.db")).toBe("/tmp/wa/semantic-index.db");
    expect(deriveIndexPath(":memory:")).toBe(":memory:");
  });
});

// ── Indexer + search (integration over in-memory DBs) ───────────────

describe("indexer + semantic/hybrid search", () => {
  let db: ObserverDB;
  let index: SemanticIndex;
  const embedder = new HashEmbedder({ dim: 512 });

  beforeEach(async () => {
    db = await ObserverDB.create(":memory:");
    index = await SemanticIndex.create(":memory:");
    const msgs = [
      { id: "a1", content: "Let's schedule the quarterly budget meeting next week" },
      { id: "a2", content: "The quarterly financial report is ready for review" },
      { id: "a3", content: "Anyone up for pizza and drinks on Friday night?" },
      { id: "a4", content: "I booked the restaurant for dinner on Friday" },
      { id: "a5", content: "Please send me the invoice for the consulting work" },
    ];
    let ts = 1000;
    for (const m of msgs) {
      db.insertMessage({
        messageId: m.id,
        accountId: "main",
        sender: "+150000000",
        senderName: "Alice",
        conversationId: "c@s.whatsapp.net",
        isGroup: false,
        content: m.content,
        timestamp: ts++,
      });
    }
  });

  afterEach(() => {
    db.close();
    index.close();
  });

  it("buildEmbedText prepends sender/group context", () => {
    expect(buildEmbedText({ sender_name: "Bob", group_name: "Team", content: "hi" })).toBe(
      "[Bob / Team] hi",
    );
    expect(buildEmbedText({ content: "hi" })).toBe("hi");
  });

  it("indexes all messages and is incremental on re-run", async () => {
    const first = await indexMessages({ source: db, index, embedder, now: () => 5 });
    expect(first.embedded).toBe(5);
    expect(index.count()).toBe(5);
    expect(index.getModelInfo()).toEqual({ model: "hash-v1-512", dim: 512 });

    // Re-run with no new messages → nothing embedded.
    const second = await indexMessages({ source: db, index, embedder, now: () => 6 });
    expect(second.embedded).toBe(0);

    // Add a new message → only it gets embedded.
    db.insertMessage({
      messageId: "a6",
      accountId: "main",
      sender: "+150000000",
      conversationId: "c@s.whatsapp.net",
      isGroup: false,
      content: "new message after watermark",
      timestamp: 9999,
    });
    const third = await indexMessages({ source: db, index, embedder, now: () => 7 });
    expect(third.embedded).toBe(1);
    expect(index.count()).toBe(6);
  });

  it("rebuild re-embeds from scratch", async () => {
    await indexMessages({ source: db, index, embedder, now: () => 1 });
    const rebuilt = await indexMessages({ source: db, index, embedder, rebuild: true, now: () => 2 });
    expect(rebuilt.embedded).toBe(5);
    expect(index.count()).toBe(5);
  });

  it("refuses to mix embedding models without rebuild", async () => {
    await indexMessages({ source: db, index, embedder, now: () => 1 });
    const other = new HashEmbedder({ dim: 128 }); // different model id
    await expect(indexMessages({ source: db, index, embedder: other, now: () => 2 })).rejects.toThrow(
      /rebuild/,
    );
  });

  it("semanticSearch ranks meaning-related messages first", async () => {
    await indexMessages({ source: db, index, embedder, now: () => 1 });
    const hits = await semanticSearch({
      index,
      embedder,
      query: "quarterly meeting about the budget report",
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    // The top hit should be one of the two "quarterly ..." messages.
    expect(["a1", "a2"]).toContain(hits[0].messageId);
    // Scores are sorted descending.
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score);
    }
  });

  it("semanticSearch honors the account filter", async () => {
    db.insertMessage({
      messageId: "other1",
      accountId: "other",
      sender: "+1",
      conversationId: "z@s.whatsapp.net",
      isGroup: false,
      content: "quarterly budget meeting elsewhere",
      timestamp: 50000,
    });
    await indexMessages({ source: db, index, embedder, now: () => 1 });
    const hits = await semanticSearch({ index, embedder, query: "budget meeting", accountId: "other" });
    expect(hits.every((h) => h.accountId === "other")).toBe(true);
  });

  it("fuseRankings merges FTS and semantic id lists", () => {
    const fused = fuseRankings([3, 1, 2], [2, 3, 9]);
    // id 3 ranks high in both → first.
    expect(fused[0].id).toBe(3);
    expect(fused.map((f) => f.id).sort()).toEqual([1, 2, 3, 9]);
  });

  it("hybridSearch returns rows with a fused_score, combining both retrievers", async () => {
    await indexMessages({ source: db, index, embedder, now: () => 1 });
    const results = await hybridSearch({
      db,
      index,
      embedder,
      query: "Friday dinner",
      limit: 5,
    });
    expect(results.length).toBeGreaterThan(0);
    expect(typeof results[0].fused_score).toBe("number");
    // Results carry full canonical message fields.
    expect(results[0]).toHaveProperty("content");
    expect(results[0]).toHaveProperty("conversation_id");
    // Friday-related messages should surface.
    const contents = results.map((r) => r.content as string).join(" | ");
    expect(contents.toLowerCase()).toContain("friday");
  });
});
