/**
 * SemanticIndex — a sidecar vector store.
 *
 * Deliberately separate from the canonical observer DB (`messages.db`):
 *   - it never mutates the source of truth, only reads message ids/content;
 *   - it can be deleted/rebuilt at any time without data loss;
 *   - it can use a different storage engine later without touching wa-pro.
 *
 * Storage today is sql.js (the dependency wa-pro already ships), with vectors
 * kept as Float32 BLOBs and similarity computed brute-force in JS (see
 * search.ts). For WhatsApp-scale corpora (tens to low-hundreds of thousands of
 * messages) a linear scan is fast enough and avoids a native dependency.
 *
 * TODO(scale): swap the brute-force scan for an ANN index. The clean path is
 * better-sqlite3 + the sqlite-vec loadable extension (vec0 virtual table with
 * MATCH/KNN). The schema here — keyed by the canonical `messages.id` — is
 * designed so that migration is a storage-engine swap, not a data model change.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "sql.js";
import { preloadSqlJs } from "../observer/db.js";
import { deserializeVector, serializeVector } from "./vector-math.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS embeddings (
  message_ref     INTEGER PRIMARY KEY,  -- canonical messages.id from the observer DB
  message_id      TEXT,                 -- WhatsApp message id (may be null)
  account_id      TEXT,
  conversation_id TEXT,
  content_hash    TEXT NOT NULL,
  model           TEXT NOT NULL,
  dim             INTEGER NOT NULL,
  vector          BLOB NOT NULL,
  embedded_at     INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_embeddings_account ON embeddings(account_id);
CREATE INDEX IF NOT EXISTS idx_embeddings_conversation ON embeddings(conversation_id);

CREATE TABLE IF NOT EXISTS embed_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface EmbeddingRow {
  refId: number;
  messageId: string | null;
  accountId: string | null;
  conversationId: string | null;
  contentHash: string;
  model: string;
  dim: number;
  vector: Float32Array;
}

export interface IndexedVector {
  refId: number;
  messageId: string | null;
  accountId: string | null;
  conversationId: string | null;
  vector: Float32Array;
}

export class SemanticIndex {
  private db: Database;
  private dbPath: string | null;

  private constructor(db: Database, dbPath: string | null) {
    this.db = db;
    this.dbPath = dbPath;
    this.db.exec(SCHEMA_SQL);
  }

  static async create(dbPath: string | ":memory:"): Promise<SemanticIndex> {
    const SQL = await preloadSqlJs();
    if (dbPath === ":memory:") {
      return new SemanticIndex(new SQL.Database(), null);
    }
    let db: Database;
    try {
      db = new SQL.Database(readFileSync(dbPath));
    } catch {
      mkdirSync(dirname(dbPath), { recursive: true });
      db = new SQL.Database();
    }
    return new SemanticIndex(db, dbPath);
  }

  private query(
    sql: string,
    binds: Record<string, unknown> = {},
  ): Array<Record<string, unknown>> {
    const stmt = this.db.prepare(sql);
    stmt.bind(binds);
    const rows: Array<Record<string, unknown>> = [];
    while (stmt.step()) rows.push(stmt.getAsObject() as Record<string, unknown>);
    stmt.free();
    return rows;
  }

  // ── Meta ────────────────────────────────────────────────────────────

  getMeta(key: string): string | undefined {
    const rows = this.query("SELECT value FROM embed_meta WHERE key = :key", {
      ":key": key,
    });
    return rows.length > 0 ? String(rows[0].value) : undefined;
  }

  setMeta(key: string, value: string): void {
    this.db.run("INSERT OR REPLACE INTO embed_meta (key, value) VALUES (:key, :value)", {
      ":key": key,
      ":value": value,
    });
  }

  /** Model/dim the index was built with, if any rows exist. */
  getModelInfo(): { model: string; dim: number } | undefined {
    const model = this.getMeta("model");
    const dim = this.getMeta("dim");
    if (!model || !dim) return undefined;
    return { model, dim: Number(dim) };
  }

  setModelInfo(model: string, dim: number): void {
    this.setMeta("model", model);
    this.setMeta("dim", String(dim));
  }

  /** Per-scope high-water mark — the largest canonical message id already embedded. */
  getWatermark(scope: string): number {
    const raw = this.getMeta(`watermark.${scope}`);
    return raw ? Number(raw) : 0;
  }

  setWatermark(scope: string, refId: number): void {
    this.setMeta(`watermark.${scope}`, String(refId));
  }

  // ── Writes ──────────────────────────────────────────────────────────

  upsert(row: EmbeddingRow, embeddedAt: number): void {
    this.db.run(
      `INSERT OR REPLACE INTO embeddings
         (message_ref, message_id, account_id, conversation_id, content_hash, model, dim, vector, embedded_at)
       VALUES (:ref, :messageId, :accountId, :conversationId, :hash, :model, :dim, :vector, :embeddedAt)`,
      {
        ":ref": row.refId,
        ":messageId": row.messageId,
        ":accountId": row.accountId,
        ":conversationId": row.conversationId,
        ":hash": row.contentHash,
        ":model": row.model,
        ":dim": row.dim,
        ":vector": serializeVector(row.vector),
        ":embeddedAt": embeddedAt,
      },
    );
  }

  /** Drop all embeddings and reset meta/watermarks. */
  clear(): void {
    this.db.run("DELETE FROM embeddings");
    this.db.run("DELETE FROM embed_meta");
  }

  // ── Reads ───────────────────────────────────────────────────────────

  count(accountId?: string): number {
    const where = accountId ? "WHERE account_id = :accountId" : "";
    const rows = this.query(`SELECT COUNT(*) AS c FROM embeddings ${where}`, {
      ...(accountId ? { ":accountId": accountId } : {}),
    });
    return (rows[0]?.c as number) ?? 0;
  }

  hasEmbedding(refId: number): boolean {
    const rows = this.query(
      "SELECT 1 FROM embeddings WHERE message_ref = :ref LIMIT 1",
      { ":ref": refId },
    );
    return rows.length > 0;
  }

  /** Load candidate vectors for a brute-force similarity scan, optionally scoped. */
  getVectors(filter: { accountId?: string; conversationId?: string } = {}): IndexedVector[] {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};
    if (filter.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = filter.accountId;
    }
    if (filter.conversationId) {
      conditions.push("conversation_id = :conversationId");
      binds[":conversationId"] = filter.conversationId;
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.query(
      `SELECT message_ref, message_id, account_id, conversation_id, vector FROM embeddings ${where}`,
      binds,
    );
    return rows.map((r) => ({
      refId: r.message_ref as number,
      messageId: (r.message_id as string | null) ?? null,
      accountId: (r.account_id as string | null) ?? null,
      conversationId: (r.conversation_id as string | null) ?? null,
      vector: deserializeVector(r.vector as Uint8Array),
    }));
  }

  // ── Persistence ─────────────────────────────────────────────────────

  flush(): void {
    if (!this.dbPath) return;
    writeFileSync(this.dbPath, Buffer.from(this.db.export()));
  }

  close(): void {
    this.flush();
    this.db.close();
  }
}

/** Derive the default sidecar index path from a canonical observer DB path. */
export function deriveIndexPath(observerDbPath: string): string {
  if (observerDbPath === ":memory:") return ":memory:";
  const dir = dirname(observerDbPath);
  return `${dir}/semantic-index.db`;
}
