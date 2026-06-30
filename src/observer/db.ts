import initSqlJs, { type Database } from "sql.js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  ConversationSummary,
  ObserverFilters,
  ObserverMessage,
  ObserverMode,
  ObserverSettings,
  ObserverStats,
  StatsGroupByResult,
} from "./types.js";
import { DEFAULT_OBSERVER_MODE, OBSERVER_MODES } from "./types.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT,
  account_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  sender_name TEXT,
  sender_e164 TEXT,
  conversation_id TEXT NOT NULL,
  is_group INTEGER NOT NULL DEFAULT 0,
  group_id TEXT,
  group_name TEXT,
  content TEXT,
  media_type TEXT,
  media_path TEXT,
  media_mime TEXT,
  message_type TEXT NOT NULL DEFAULT 'message',
  ref_message_id TEXT,
  source TEXT NOT NULL DEFAULT 'observer',
  timestamp INTEGER NOT NULL,
  logged_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(message_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(group_id);
CREATE INDEX IF NOT EXISTS idx_messages_content ON messages(content);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  phone TEXT,
  push_name TEXT,
  business_name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  group_subject TEXT,
  group_description TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_contacts_account ON contacts(account_id);
CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);

CREATE TABLE IF NOT EXISTS chat_labels (
  label_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  name TEXT,
  color INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0,
  predefined_id TEXT,
  list_type INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (label_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_labels_account ON chat_labels(account_id);
CREATE INDEX IF NOT EXISTS idx_chat_labels_name ON chat_labels(name);

CREATE TABLE IF NOT EXISTS chat_label_associations (
  label_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT 'chat',
  message_id TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (label_id, target_id, account_id, target_type, message_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_label_assoc_target ON chat_label_associations(target_id, account_id);
CREATE INDEX IF NOT EXISTS idx_chat_label_assoc_label ON chat_label_associations(label_id, account_id);

CREATE TABLE IF NOT EXISTS chat_state (
  conversation_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  archived INTEGER,
  pinned_at INTEGER,
  mute_end_time INTEGER,
  unread_count INTEGER,
  is_favorite INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT,
  PRIMARY KEY (conversation_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_state_account ON chat_state(account_id);
CREATE INDEX IF NOT EXISTS idx_chat_state_favorite ON chat_state(is_favorite);
CREATE INDEX IF NOT EXISTS idx_chat_state_pinned ON chat_state(pinned_at);

CREATE TABLE IF NOT EXISTS app_state_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  action_type TEXT NOT NULL,
  target_id TEXT,
  raw_json TEXT NOT NULL,
  timestamp INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_app_state_actions_account_type ON app_state_actions(account_id, action_type);
CREATE INDEX IF NOT EXISTS idx_app_state_actions_target ON app_state_actions(target_id);
`;

const MIGRATION_COLUMNS = [
  "ALTER TABLE messages ADD COLUMN message_type TEXT NOT NULL DEFAULT 'message';",
  "ALTER TABLE messages ADD COLUMN ref_message_id TEXT;",
  "ALTER TABLE messages ADD COLUMN source TEXT NOT NULL DEFAULT 'observer';",
];

const FTS_SETUP = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content, sender_name, group_name,
    content='messages', content_rowid='id'
  );`,
  `CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, sender_name, group_name)
    VALUES (new.id, new.content, new.sender_name, new.group_name);
  END;`,
  `CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, sender_name, group_name)
    VALUES ('delete', old.id, old.content, old.sender_name, old.group_name);
  END;`,
  `CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, sender_name, group_name)
    VALUES ('delete', old.id, old.content, old.sender_name, old.group_name);
    INSERT INTO messages_fts(rowid, content, sender_name, group_name)
    VALUES (new.id, new.content, new.sender_name, new.group_name);
  END;`,
];

const INSERT_SQL = `
INSERT OR IGNORE INTO messages (
  message_id, account_id, sender, sender_name, sender_e164,
  conversation_id, is_group, group_id, group_name,
  content, media_type, media_path, media_mime, timestamp,
  message_type, ref_message_id, source, logged_at
) VALUES (
  :messageId, :accountId, :sender, :senderName, :senderE164,
  :conversationId, :isGroup, :groupId, :groupName,
  :content, :mediaType, :mediaPath, :mediaMime, :timestamp,
  :messageType, :refMessageId, :source, :loggedAt
)`;

// Pre-load WASM — must be awaited before creating ObserverDB
let sqlJsPromise: ReturnType<typeof initSqlJs> | null = null;
export function preloadSqlJs(): ReturnType<typeof initSqlJs> {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs();
  }
  return sqlJsPromise;
}
// Start loading immediately on import
preloadSqlJs();

export class ObserverDB {
  private db: Database;
  private dbPath: string | null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Create an ObserverDB. Call `await preloadSqlJs()` first to ensure
   * the WASM module is ready, then this constructor is synchronous.
   */
  constructor(db: Database, dbPath: string | null) {
    this.db = db;
    this.dbPath = dbPath;
    this.init();
  }

  static async create(dbPath: string | ":memory:"): Promise<ObserverDB> {
    const SQL = await preloadSqlJs();
    let db: Database;
    if (dbPath === ":memory:") {
      db = new SQL.Database();
      return new ObserverDB(db, null);
    }
    try {
      const buffer = readFileSync(dbPath);
      db = new SQL.Database(buffer);
    } catch {
      mkdirSync(dirname(dbPath), { recursive: true });
      db = new SQL.Database();
    }
    return new ObserverDB(db, dbPath);
  }

  private ftsEnabled = false;

  private init(): void {
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA_SQL);
    for (const stmt of MIGRATION_COLUMNS) {
      try {
        this.db.run(stmt);
      } catch {
        // Column already exists
      }
    }
    // FTS5 setup — may fail if sql.js was built without FTS5 support
    for (const stmt of FTS_SETUP) {
      try {
        this.db.run(stmt);
        this.ftsEnabled = true;
      } catch {
        this.ftsEnabled = false;
        break;
      }
    }
  }

  // ── Settings ──────────────────────────────────────────────────────
  //
  // Keys are scoped: "global.<key>" for defaults, "account.<id>.<key>" for overrides.
  // Resolution: account.<id>.<key> ?? global.<key> ?? hardcoded default.

  getSetting(key: string): string | undefined {
    const rows = this.query("SELECT value FROM settings WHERE key = :key", {
      ":key": key,
    });
    return rows.length > 0 ? String(rows[0].value) : undefined;
  }

  setSetting(key: string, value: string): void {
    this.db.run(
      "INSERT OR REPLACE INTO settings (key, value) VALUES (:key, :value)",
      { ":key": key, ":value": value },
    );
    this.scheduleSave();
  }

  deleteSetting(key: string): void {
    this.db.run("DELETE FROM settings WHERE key = :key", { ":key": key });
    this.scheduleSave();
  }

  // ── Scoped settings helpers ──────────────────────────────────────

  private resolveSettingKey(scope: string, key: string): string {
    return `${scope}.${key}`;
  }

  /** Get a setting, resolving account → global → undefined. */
  getScoped(accountId: string | undefined, key: string): string | undefined {
    if (accountId) {
      const accountVal = this.getSetting(
        this.resolveSettingKey(`account.${accountId}`, key),
      );
      if (accountVal !== undefined) return accountVal;
    }
    return this.getSetting(this.resolveSettingKey("global", key));
  }

  /** Set a global setting. */
  setGlobal(key: string, value: string): void {
    this.setSetting(this.resolveSettingKey("global", key), value);
  }

  /** Get a global setting. */
  getGlobal(key: string): string | undefined {
    return this.getSetting(this.resolveSettingKey("global", key));
  }

  /** Set a per-account override. */
  setAccount(accountId: string, key: string, value: string): void {
    this.setSetting(this.resolveSettingKey(`account.${accountId}`, key), value);
  }

  /** Get a per-account override (without global fallback). */
  getAccount(accountId: string, key: string): string | undefined {
    return this.getSetting(this.resolveSettingKey(`account.${accountId}`, key));
  }

  /** Remove a per-account override (falls back to global). */
  resetAccount(accountId: string, key: string): void {
    this.deleteSetting(this.resolveSettingKey(`account.${accountId}`, key));
  }

  // ── Observer settings ────────────────────────────────────────────

  private resolveSettings(accountId?: string): ObserverSettings {
    const rawMode = this.getScoped(accountId, "mode");
    const mode: ObserverMode =
      rawMode && (OBSERVER_MODES as readonly string[]).includes(rawMode)
        ? (rawMode as ObserverMode)
        : DEFAULT_OBSERVER_MODE;

    let blocklist: string[] = [];
    try {
      const raw = this.getScoped(accountId, "filters.blocklist");
      if (raw) blocklist = JSON.parse(raw) as string[];
    } catch {
      /* invalid JSON, use default */
    }

    let allowlist: string[] = ["*"];
    try {
      const raw = this.getScoped(accountId, "filters.allowlist");
      if (raw) allowlist = JSON.parse(raw) as string[];
    } catch {
      /* invalid JSON, use default */
    }

    const rawRetention = this.getScoped(accountId, "retentionDays");
    const retentionDays = rawRetention ? Number(rawRetention) : 90;

    return {
      mode,
      filters: { blocklist, allowlist },
      retentionDays: Number.isFinite(retentionDays) ? retentionDays : 90,
    };
  }

  /** Get observer settings for an account (with global fallback). */
  getAccountSettings(accountId: string): ObserverSettings {
    return this.resolveSettings(accountId);
  }

  /** Get global observer settings (no account context). */
  getObserverSettings(): ObserverSettings {
    return this.resolveSettings();
  }

  hasSettings(): boolean {
    const rows = this.query("SELECT COUNT(*) AS count FROM settings");
    return (rows[0]?.count as number) > 0;
  }

  /** Seed global defaults. Only writes if no settings exist yet. */
  seedSettings(settings: ObserverSettings): void {
    if (this.hasSettings()) return;
    this.setGlobal("mode", settings.mode);
    this.setGlobal(
      "filters.blocklist",
      JSON.stringify(settings.filters.blocklist),
    );
    this.setGlobal(
      "filters.allowlist",
      JSON.stringify(settings.filters.allowlist),
    );
    this.setGlobal("retentionDays", String(settings.retentionDays));
  }

  // ── Contacts ──────────────────────────────────────────────────────

  upsertContact(contact: {
    jid: string;
    accountId: string;
    phone?: string;
    pushName?: string;
    businessName?: string;
    isGroup?: boolean;
    groupSubject?: string;
    groupDescription?: string;
  }): void {
    this.db.run(
      `INSERT OR REPLACE INTO contacts (jid, account_id, phone, push_name, business_name, is_group, group_subject, group_description, updated_at)
       VALUES (:jid, :accountId, :phone, :pushName, :businessName, :isGroup, :groupSubject, :groupDescription, :updatedAt)`,
      {
        ":jid": contact.jid,
        ":accountId": contact.accountId,
        ":phone": contact.phone ?? null,
        ":pushName": contact.pushName ?? null,
        ":businessName": contact.businessName ?? null,
        ":isGroup": contact.isGroup ? 1 : 0,
        ":groupSubject": contact.groupSubject ?? null,
        ":groupDescription": contact.groupDescription ?? null,
        ":updatedAt": Date.now(),
      },
    );
    this.scheduleSave();
  }

  getContact(jid: string): Record<string, unknown> | undefined {
    const rows = this.query("SELECT * FROM contacts WHERE jid = :jid", {
      ":jid": jid,
    });
    return rows[0];
  }

  listContacts(params: {
    accountId?: string;
    isGroup?: boolean;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};
    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }
    if (params.isGroup !== undefined) {
      conditions.push("is_group = :isGroup");
      binds[":isGroup"] = params.isGroup ? 1 : 0;
    }
    const limit = Math.min(params.limit ?? 200, 500);
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.query(
      `SELECT * FROM contacts ${where} ORDER BY updated_at DESC LIMIT :limit`,
      { ...binds, ":limit": limit },
    );
  }

  /** Resolve a JID to a display name using the contacts table. */
  resolveContactName(jid: string): string | undefined {
    const contact = this.getContact(jid);
    if (!contact) return undefined;
    return (
      (contact.push_name as string) ??
      (contact.business_name as string) ??
      (contact.group_subject as string) ??
      (contact.phone as string) ??
      undefined
    );
  }

  // ── WhatsApp chat-list metadata ───────────────────────────────────

  upsertChatLabel(label: {
    labelId: string;
    accountId: string;
    name?: string;
    color?: number;
    deleted?: boolean;
    predefinedId?: string;
    listType?: number | string | null;
  }): void {
    this.db.run(
      `INSERT OR REPLACE INTO chat_labels (label_id, account_id, name, color, deleted, predefined_id, list_type, updated_at)
       VALUES (:labelId, :accountId, :name, :color, :deleted, :predefinedId, :listType, :updatedAt)`,
      {
        ":labelId": label.labelId,
        ":accountId": label.accountId,
        ":name": label.name ?? null,
        ":color": label.color ?? null,
        ":deleted": label.deleted ? 1 : 0,
        ":predefinedId": label.predefinedId ?? null,
        ":listType": normalizeOptionalNumber(label.listType),
        ":updatedAt": Date.now(),
      },
    );
    this.scheduleSave();
  }

  setChatLabelAssociation(params: {
    labelId: string;
    targetId: string;
    accountId: string;
    targetType?: "chat" | "message";
    messageId?: string;
    associated: boolean;
  }): void {
    const targetType = params.targetType ?? "chat";
    const messageId = params.messageId ?? "";
    if (!params.associated) {
      this.db.run(
        `DELETE FROM chat_label_associations
         WHERE label_id = :labelId AND target_id = :targetId AND account_id = :accountId
           AND target_type = :targetType AND message_id = :messageId`,
        {
          ":labelId": params.labelId,
          ":targetId": params.targetId,
          ":accountId": params.accountId,
          ":targetType": targetType,
          ":messageId": messageId,
        },
      );
      this.scheduleSave();
      return;
    }

    this.db.run(
      `INSERT OR REPLACE INTO chat_label_associations
         (label_id, target_id, account_id, target_type, message_id, updated_at)
       VALUES (:labelId, :targetId, :accountId, :targetType, :messageId, :updatedAt)`,
      {
        ":labelId": params.labelId,
        ":targetId": params.targetId,
        ":accountId": params.accountId,
        ":targetType": targetType,
        ":messageId": messageId,
        ":updatedAt": Date.now(),
      },
    );
    this.scheduleSave();
  }

  upsertChatState(state: {
    conversationId: string;
    accountId: string;
    archived?: boolean | null;
    pinnedAt?: number | null;
    muteEndTime?: number | null;
    unreadCount?: number | null;
    isFavorite?: boolean | null;
    raw?: unknown;
  }): void {
    const existing = this.query(
      "SELECT * FROM chat_state WHERE conversation_id = :conversationId AND account_id = :accountId",
      {
        ":conversationId": state.conversationId,
        ":accountId": state.accountId,
      },
    )[0];
    this.db.run(
      `INSERT OR REPLACE INTO chat_state
         (conversation_id, account_id, archived, pinned_at, mute_end_time, unread_count, is_favorite, updated_at, raw_json)
       VALUES (:conversationId, :accountId, :archived, :pinnedAt, :muteEndTime, :unreadCount, :isFavorite, :updatedAt, :rawJson)`,
      {
        ":conversationId": state.conversationId,
        ":accountId": state.accountId,
        ":archived":
          state.archived === undefined
            ? (existing?.archived ?? null)
            : state.archived === null
              ? null
              : state.archived
                ? 1
                : 0,
        ":pinnedAt":
          state.pinnedAt === undefined
            ? (existing?.pinned_at ?? null)
            : state.pinnedAt,
        ":muteEndTime":
          state.muteEndTime === undefined
            ? (existing?.mute_end_time ?? null)
            : state.muteEndTime,
        ":unreadCount":
          state.unreadCount === undefined
            ? (existing?.unread_count ?? null)
            : state.unreadCount,
        ":isFavorite":
          state.isFavorite === undefined
            ? (existing?.is_favorite ?? null)
            : state.isFavorite === null
              ? null
              : state.isFavorite
                ? 1
                : 0,
        ":updatedAt": Date.now(),
        ":rawJson":
          state.raw === undefined
            ? (existing?.raw_json ?? null)
            : safeJson(state.raw),
      },
    );
    this.scheduleSave();
  }

  setFavorites(accountId: string, favoriteIds: string[], raw?: unknown): void {
    this.db.run(
      "UPDATE chat_state SET is_favorite = 0 WHERE account_id = :accountId AND is_favorite = 1",
      { ":accountId": accountId },
    );
    for (const conversationId of favoriteIds) {
      this.upsertChatState({
        conversationId,
        accountId,
        isFavorite: true,
        raw,
      });
    }
    this.recordAppStateAction({
      accountId,
      actionType: "favorites",
      raw: raw ?? { favorites: favoriteIds },
    });
    this.scheduleSave();
  }

  recordAppStateAction(action: {
    accountId: string;
    actionType: string;
    targetId?: string;
    raw: unknown;
    timestamp?: number;
  }): void {
    this.db.run(
      `INSERT INTO app_state_actions (account_id, action_type, target_id, raw_json, timestamp)
       VALUES (:accountId, :actionType, :targetId, :rawJson, :timestamp)`,
      {
        ":accountId": action.accountId,
        ":actionType": action.actionType,
        ":targetId": action.targetId ?? null,
        ":rawJson": safeJson(action.raw),
        ":timestamp": action.timestamp ?? Date.now(),
      },
    );
    this.scheduleSave();
  }

  listChatMetadata(params: {
    accountId?: string;
    conversationId?: string;
    label?: string;
    favoritesOnly?: boolean;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};
    if (params.accountId) {
      conditions.push("m.account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }
    if (params.conversationId) {
      conditions.push("m.conversation_id = :conversationId");
      binds[":conversationId"] = params.conversationId;
    }
    if (params.favoritesOnly) {
      conditions.push("COALESCE(cs.is_favorite, 0) = 1");
    }
    if (params.label) {
      conditions.push(
        "EXISTS (SELECT 1 FROM chat_label_associations cla2 JOIN chat_labels cl2 ON cl2.label_id = cla2.label_id AND cl2.account_id = cla2.account_id WHERE cla2.target_type = 'chat' AND cla2.target_id = m.conversation_id AND cla2.account_id = m.account_id AND (cl2.name = :label OR cl2.label_id = :label))",
      );
      binds[":label"] = params.label;
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(params.limit ?? 100, 500);
    return this.query(
      `SELECT m.conversation_id AS conversationId,
              m.account_id AS accountId,
              MAX(m.group_name) AS groupName,
              COALESCE(MAX(c.push_name), MAX(c.business_name), MAX(c.group_subject), MAX(c.phone)) AS contactName,
              COUNT(*) AS messageCount,
              MAX(m.timestamp) AS lastMessageAt,
              cs.archived AS archived,
              cs.pinned_at AS pinnedAt,
              cs.mute_end_time AS muteEndTime,
              cs.unread_count AS unreadCount,
              cs.is_favorite AS isFavorite,
              GROUP_CONCAT(DISTINCT cl.name) AS labels,
              GROUP_CONCAT(DISTINCT cla.label_id) AS labelIds,
              GROUP_CONCAT(DISTINCT cl.list_type) AS labelListTypes
       FROM messages m
       LEFT JOIN contacts c ON c.jid = m.conversation_id AND c.account_id = m.account_id
       LEFT JOIN chat_state cs ON cs.conversation_id = m.conversation_id AND cs.account_id = m.account_id
       LEFT JOIN chat_label_associations cla ON cla.target_id = m.conversation_id AND cla.account_id = m.account_id AND cla.target_type = 'chat'
       LEFT JOIN chat_labels cl ON cl.label_id = cla.label_id AND cl.account_id = cla.account_id AND cl.deleted = 0
       ${where}
       GROUP BY m.conversation_id, m.account_id
       ORDER BY COALESCE(cs.pinned_at, 0) DESC, lastMessageAt DESC
       LIMIT :limit`,
      { ...binds, ":limit": limit },
    );
  }

  listChatLabels(params: {
    accountId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};
    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(params.limit ?? 100, 500);
    return this.query(
      `SELECT label_id AS labelId, account_id AS accountId, name, color, deleted, predefined_id AS predefinedId, list_type AS listType, updated_at AS updatedAt
       FROM chat_labels ${where}
       ORDER BY deleted ASC, name ASC, label_id ASC
       LIMIT :limit`,
      { ...binds, ":limit": limit },
    );
  }

  // ── FTS Search ───────────────────────────────────────────────────

  /** Full-text search using FTS5 when available, LIKE fallback otherwise. */
  searchFts(params: {
    query: string;
    sender?: string;
    group?: string;
    afterDate?: number;
    beforeDate?: number;
    accountId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    if (this.ftsEnabled) {
      return this.searchWithFts5(params);
    }
    return this.search(params);
  }

  private searchWithFts5(params: {
    query: string;
    sender?: string;
    group?: string;
    afterDate?: number;
    beforeDate?: number;
    accountId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = ["messages_fts MATCH :ftsQuery"];
    const binds: Record<string, unknown> = {
      ":ftsQuery": params.query
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => `"${t}"`)
        .join(" OR "),
    };

    if (params.sender) {
      conditions.push(
        "(m.sender = :sender OR m.sender_e164 = :sender OR m.sender_name LIKE :senderLike)",
      );
      binds[":sender"] = params.sender;
      binds[":senderLike"] = `%${params.sender}%`;
    }
    if (params.group) {
      conditions.push(
        "(m.conversation_id = :group OR m.group_name LIKE :groupLike)",
      );
      binds[":group"] = params.group;
      binds[":groupLike"] = `%${params.group}%`;
    }
    if (params.afterDate) {
      conditions.push("m.timestamp >= :afterDate");
      binds[":afterDate"] = params.afterDate;
    }
    if (params.beforeDate) {
      conditions.push("m.timestamp <= :beforeDate");
      binds[":beforeDate"] = params.beforeDate;
    }
    if (params.accountId) {
      conditions.push("m.account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }

    const limit = Math.min(params.limit ?? 50, 200);
    const where = conditions.join(" AND ");

    return this.query(
      `SELECT m.* FROM messages m
       JOIN messages_fts ON messages_fts.rowid = m.id
       WHERE ${where}
       ORDER BY m.timestamp DESC
       LIMIT :limit`,
      { ...binds, ":limit": limit },
    );
  }

  /** Get pending backfill requests for an account. */
  getPendingBackfills(
    accountId: string,
  ): Array<{ key: string; value: Record<string, unknown> }> {
    const rows = this.query(
      "SELECT key, value FROM settings WHERE key LIKE :prefix",
      { ":prefix": `backfill.pending.${accountId}.%` },
    );
    return rows.map((row) => ({
      key: row.key as string,
      value: JSON.parse(row.value as string) as Record<string, unknown>,
    }));
  }

  /** Get the oldest message for a conversation (used as anchor for backfill). */
  getOldestMessage(
    conversationId: string,
    accountId?: string,
  ): Record<string, unknown> | undefined {
    const conditions = ["conversation_id = :conversationId"];
    const binds: Record<string, unknown> = {
      ":conversationId": conversationId,
    };
    if (accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = accountId;
    }
    const rows = this.query(
      `SELECT * FROM messages WHERE ${conditions.join(" AND ")} ORDER BY timestamp ASC LIMIT 1`,
      binds,
    );
    return rows[0];
  }

  // ── Semantic index support ───────────────────────────────────────
  //
  // Read-only helpers used by the sidecar vector indexer/search. They never
  // mutate the canonical store; the embedding index lives in a separate DB.

  /**
   * Fetch messages eligible for embedding: non-empty textual content, ordered
   * by canonical id ascending and starting after `afterId` (the indexer's
   * high-water mark). Optionally scoped to one account.
   */
  getMessagesForEmbedding(params: {
    afterId?: number;
    accountId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = ["content IS NOT NULL", "TRIM(content) != ''"];
    const binds: Record<string, unknown> = {};
    if (params.afterId) {
      conditions.push("id > :afterId");
      binds[":afterId"] = params.afterId;
    }
    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }
    const limit = Math.min(params.limit ?? 1000, 100000);
    binds[":limit"] = limit;
    return this.query(
      `SELECT id, message_id, account_id, sender_name, group_name,
              conversation_id, content, timestamp
       FROM messages
       WHERE ${conditions.join(" AND ")}
       ORDER BY id ASC
       LIMIT :limit`,
      binds,
    );
  }

  /** Fetch full message rows by canonical id. Order of the result is unspecified. */
  getMessagesByIds(ids: number[]): Array<Record<string, unknown>> {
    if (ids.length === 0) return [];
    const placeholders = ids.map((_, i) => `:id${i}`).join(", ");
    const binds: Record<string, unknown> = {};
    ids.forEach((id, i) => {
      binds[`:id${i}`] = id;
    });
    return this.query(
      `SELECT id, message_id, account_id, sender, sender_name, sender_e164,
              conversation_id, is_group, group_id, group_name, content,
              media_type, media_path, timestamp, logged_at, message_type,
              ref_message_id, source
       FROM messages
       WHERE id IN (${placeholders})`,
      binds,
    );
  }

  // ── Key migration ────────────────────────────────────────────────

  /** Migrate unscoped keys (from before per-account support) to global.* prefix. */
  migrateToScopedKeys(): void {
    const legacyKeys = [
      "mode",
      "filters.blocklist",
      "filters.allowlist",
      "retentionDays",
    ];
    for (const key of legacyKeys) {
      const legacy = this.getSetting(key);
      if (legacy !== undefined && this.getGlobal(key) === undefined) {
        this.setGlobal(key, legacy);
        this.deleteSetting(key);
      }
    }
  }

  // ── Persistence ──────────────────────────────────────────────────

  private scheduleSave(): void {
    if (!this.dbPath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1000);
  }

  flush(): void {
    if (!this.dbPath) return;
    try {
      const data = this.db.export();
      writeFileSync(this.dbPath, Buffer.from(data));
    } catch {
      // best-effort
    }
  }

  insertMessage(msg: ObserverMessage): void {
    this.db.run(INSERT_SQL, {
      ":messageId": msg.messageId ?? null,
      ":accountId": msg.accountId,
      ":sender": msg.sender,
      ":senderName": msg.senderName ?? null,
      ":senderE164": msg.senderE164 ?? null,
      ":conversationId": msg.conversationId,
      ":isGroup": msg.isGroup ? 1 : 0,
      ":groupId": msg.isGroup ? msg.conversationId : null,
      ":groupName": msg.groupName ?? null,
      ":content": msg.content ?? null,
      ":mediaType": msg.mediaType ?? null,
      ":mediaPath": msg.mediaPath ?? null,
      ":mediaMime": msg.mediaMime ?? null,
      ":timestamp": msg.timestamp,
      ":messageType": msg.messageType ?? "message",
      ":refMessageId": msg.refMessageId ?? null,
      ":source": msg.source ?? "observer",
      ":loggedAt": Date.now(),
    });
    this.scheduleSave();
  }

  private query(
    sql: string,
    binds: Record<string, unknown> = {},
  ): Array<Record<string, unknown>> {
    const stmt = this.db.prepare(sql);
    stmt.bind(binds);
    const results: Array<Record<string, unknown>> = [];
    while (stmt.step()) {
      results.push(stmt.getAsObject() as Record<string, unknown>);
    }
    stmt.free();
    return results;
  }

  search(params: {
    query: string;
    sender?: string;
    group?: string;
    afterDate?: number;
    beforeDate?: number;
    accountId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};

    const terms = params.query.split(/\s+/).filter(Boolean);
    for (let i = 0; i < terms.length; i++) {
      conditions.push(
        `(m.content LIKE :term${i} OR m.sender_name LIKE :term${i} OR m.group_name LIKE :term${i})`,
      );
      binds[`:term${i}`] = `%${terms[i]}%`;
    }

    if (params.sender) {
      conditions.push(
        "(m.sender = :sender OR m.sender_e164 = :sender OR m.sender_name LIKE :senderLike)",
      );
      binds[":sender"] = params.sender;
      binds[":senderLike"] = `%${params.sender}%`;
    }
    if (params.group) {
      conditions.push("(m.group_id = :group OR m.group_name LIKE :groupLike)");
      binds[":group"] = params.group;
      binds[":groupLike"] = `%${params.group}%`;
    }
    if (params.afterDate) {
      conditions.push("m.timestamp >= :afterDate");
      binds[":afterDate"] = params.afterDate;
    }
    if (params.beforeDate) {
      conditions.push("m.timestamp <= :beforeDate");
      binds[":beforeDate"] = params.beforeDate;
    }
    if (params.accountId) {
      conditions.push("m.account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }

    if (conditions.length === 0) {
      conditions.push("1=1");
    }

    const limit = Math.min(params.limit ?? 50, 200);
    const sql = `
      SELECT m.id, m.message_id, m.account_id, m.sender, m.sender_name,
             m.sender_e164, m.conversation_id, m.is_group, m.group_id,
             m.group_name, m.content, m.media_type, m.media_path,
             m.timestamp, m.logged_at, m.message_type, m.ref_message_id, m.source
      FROM messages m
      WHERE ${conditions.join(" AND ")}
      ORDER BY m.timestamp DESC
      LIMIT :limit
    `;
    binds[":limit"] = limit;

    return this.query(sql, binds);
  }

  getRecent(params: {
    conversationId?: string;
    sender?: string;
    accountId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};

    if (params.conversationId) {
      conditions.push("conversation_id = :conversationId");
      binds[":conversationId"] = params.conversationId;
    }
    if (params.sender) {
      conditions.push(
        "(sender = :sender OR sender_e164 = :sender OR sender_name LIKE :senderLike)",
      );
      binds[":sender"] = params.sender;
      binds[":senderLike"] = `%${params.sender}%`;
    }
    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }

    const limit = Math.min(params.limit ?? 50, 200);
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `
      SELECT id, message_id, account_id, sender, sender_name,
             sender_e164, conversation_id, is_group, group_id,
             group_name, content, media_type, media_path,
             timestamp, logged_at, message_type, ref_message_id, source
      FROM messages
      ${where}
      ORDER BY timestamp DESC
      LIMIT :limit
    `;
    binds[":limit"] = limit;

    return this.query(sql, binds);
  }

  getHistory(params: {
    conversationId: string;
    accountId?: string;
    afterDate?: number;
    beforeDate?: number;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const conditions: string[] = ["conversation_id = :conversationId"];
    const binds: Record<string, unknown> = {
      ":conversationId": params.conversationId,
    };

    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }
    if (params.afterDate) {
      conditions.push("timestamp >= :afterDate");
      binds[":afterDate"] = params.afterDate;
    }
    if (params.beforeDate) {
      conditions.push("timestamp <= :beforeDate");
      binds[":beforeDate"] = params.beforeDate;
    }

    const limit = Math.min(params.limit ?? 100, 500);
    const where = `WHERE ${conditions.join(" AND ")}`;
    const sql = `
      SELECT id, message_id, account_id, sender, sender_name,
             sender_e164, conversation_id, is_group, group_id,
             group_name, content, media_type, media_path,
             timestamp, logged_at, message_type, ref_message_id, source
      FROM messages
      ${where}
      ORDER BY timestamp ASC
      LIMIT :limit
    `;
    binds[":limit"] = limit;

    return this.query(sql, binds);
  }

  listConversations(params: {
    accountId?: string;
    limit?: number;
  }): ConversationSummary[] {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};

    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }

    const limit = Math.min(params.limit ?? 50, 200);
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `
      SELECT
        conversation_id AS conversationId,
        (SELECT m4.account_id FROM messages m4
         WHERE m4.conversation_id = messages.conversation_id
         ORDER BY m4.timestamp DESC LIMIT 1) AS accountId,
        MAX(group_name) AS groupName,
        (SELECT m3.sender_name FROM messages m3
         WHERE m3.conversation_id = messages.conversation_id
           AND m3.sender_name IS NOT NULL AND m3.sender_name != ''
         ORDER BY m3.timestamp DESC LIMIT 1) AS contactName,
        COUNT(*) AS messageCount,
        MAX(timestamp) AS lastMessageAt,
        (SELECT sender FROM messages m2
         WHERE m2.conversation_id = messages.conversation_id
         ORDER BY m2.timestamp DESC LIMIT 1) AS lastSender
      FROM messages
      ${where}
      GROUP BY conversation_id
      ORDER BY MAX(timestamp) DESC
      LIMIT :limit
    `;
    binds[":limit"] = limit;

    return this.query(sql, binds) as unknown as ConversationSummary[];
  }

  getStats(params: {
    accountId?: string;
    afterDate?: number;
    groupBy?: "sender" | "group" | "day" | "hour";
  }): ObserverStats & { grouped?: StatsGroupByResult[] } {
    const conditions: string[] = [];
    const binds: Record<string, unknown> = {};

    if (params.accountId) {
      conditions.push("account_id = :accountId");
      binds[":accountId"] = params.accountId;
    }
    if (params.afterDate) {
      conditions.push("timestamp >= :afterDate");
      binds[":afterDate"] = params.afterDate;
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const statsSql = `
      SELECT
        COUNT(*) AS totalMessages,
        COUNT(DISTINCT sender) AS uniqueSenders,
        COUNT(DISTINCT conversation_id) AS uniqueConversations,
        MIN(timestamp) AS firstMessageAt,
        MAX(timestamp) AS lastMessageAt
      FROM messages
      ${where}
    `;

    const statsRows = this.query(statsSql, binds);
    const stats = (statsRows[0] ?? {
      totalMessages: 0,
      uniqueSenders: 0,
      uniqueConversations: 0,
      firstMessageAt: null,
      lastMessageAt: null,
    }) as ObserverStats;

    let grouped: StatsGroupByResult[] | undefined;
    if (params.groupBy) {
      let groupExpr: string;
      switch (params.groupBy) {
        case "sender":
          groupExpr = "COALESCE(sender_name, sender)";
          break;
        case "group":
          groupExpr = "COALESCE(group_name, conversation_id)";
          break;
        case "day":
          groupExpr = "date(timestamp / 1000, 'unixepoch')";
          break;
        case "hour":
          groupExpr = "strftime('%H', timestamp / 1000, 'unixepoch')";
          break;
      }

      const groupSql = `
        SELECT ${groupExpr} AS key, COUNT(*) AS count
        FROM messages
        ${where}
        GROUP BY ${groupExpr}
        ORDER BY count DESC
        LIMIT 50
      `;
      grouped = this.query(groupSql, binds) as unknown as StatsGroupByResult[];
    }

    return { ...stats, grouped };
  }

  prune(retentionDays: number): number {
    if (retentionDays <= 0) return 0;
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    this.db.run("DELETE FROM messages WHERE timestamp < :cutoff", {
      ":cutoff": cutoffMs,
    });
    const result = this.query("SELECT changes() AS count");
    this.scheduleSave();
    return (result[0]?.count as number) ?? 0;
  }

  close(): void {
    this.flush();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.db.close();
  }
}

function normalizeOptionalNumber(
  value: number | string | null | undefined,
): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function safeJson(value: unknown): string {
  try {
    return (
      JSON.stringify(value, (_key, val) => {
        if (typeof val === "bigint") return val.toString();
        if (typeof val === "function") return undefined;
        return val;
      }) ?? "null"
    );
  } catch {
    return JSON.stringify({ unserializable: true });
  }
}
