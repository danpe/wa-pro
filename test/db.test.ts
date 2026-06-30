import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ObserverDB } from "../src/observer/db.js";

describe("ObserverDB", () => {
  let db: ObserverDB;

  beforeEach(async () => {
    db = await ObserverDB.create(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  describe("insertMessage", () => {
    it("inserts a direct message", () => {
      db.insertMessage({
        messageId: "msg-1",
        accountId: "observer-1",
        sender: "+4917612345678",
        senderName: "Alice",
        senderE164: "+4917612345678",
        conversationId: "4917612345678@s.whatsapp.net",
        isGroup: false,
        content: "Hello world",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].content).toBe("Hello world");
      expect(recent[0].sender).toBe("+4917612345678");
      expect(recent[0].sender_name).toBe("Alice");
    });

    it("inserts a group message", () => {
      db.insertMessage({
        messageId: "msg-2",
        accountId: "observer-1",
        sender: "+4917612345678",
        senderName: "Bob",
        conversationId: "123456789@g.us",
        isGroup: true,
        groupName: "Family Group",
        content: "Hi everyone",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].is_group).toBe(1);
      expect(recent[0].group_name).toBe("Family Group");
    });

    it("deduplicates by message_id + account_id", () => {
      const msg = {
        messageId: "msg-dup",
        accountId: "observer-1",
        sender: "+4917612345678",
        conversationId: "4917612345678@s.whatsapp.net",
        isGroup: false,
        content: "Duplicate",
        timestamp: Date.now(),
      };
      db.insertMessage(msg);
      db.insertMessage(msg);

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
    });

    it("inserts media message", () => {
      db.insertMessage({
        messageId: "msg-media",
        accountId: "observer-1",
        sender: "+4917612345678",
        conversationId: "4917612345678@s.whatsapp.net",
        isGroup: false,
        content: "[image]",
        mediaType: "image",
        mediaPath: "/tmp/media/photo.jpg",
        mediaMime: "image/jpeg",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].media_type).toBe("image");
      expect(recent[0].media_path).toBe("/tmp/media/photo.jpg");
    });
  });

  describe("search", () => {
    beforeEach(() => {
      db.insertMessage({
        messageId: "s1",
        accountId: "observer-1",
        sender: "+4917600000001",
        senderName: "Alice",
        conversationId: "group1@g.us",
        isGroup: true,
        groupName: "Work Chat",
        content: "Let's discuss the quarterly report",
        timestamp: new Date("2026-03-20").getTime(),
      });
      db.insertMessage({
        messageId: "s2",
        accountId: "observer-1",
        sender: "+4917600000002",
        senderName: "Bob",
        conversationId: "group1@g.us",
        isGroup: true,
        groupName: "Work Chat",
        content: "The report looks good to me",
        timestamp: new Date("2026-03-21").getTime(),
      });
      db.insertMessage({
        messageId: "s3",
        accountId: "observer-1",
        sender: "+4917600000001",
        senderName: "Alice",
        conversationId: "4917600000001@s.whatsapp.net",
        isGroup: false,
        content: "Can you send the meeting notes?",
        timestamp: new Date("2026-03-22").getTime(),
      });
    });

    it("finds messages by keyword", () => {
      const results = db.search({ query: "report" });
      expect(results).toHaveLength(2);
    });

    it("filters by sender", () => {
      const results = db.search({ query: "report", sender: "Alice" });
      expect(results).toHaveLength(1);
      expect(results[0].sender_name).toBe("Alice");
    });

    it("filters by group", () => {
      const results = db.search({ query: "meeting", group: "Work Chat" });
      expect(results).toHaveLength(0);

      const results2 = db.search({ query: "report", group: "Work Chat" });
      expect(results2.length).toBeGreaterThan(0);
    });

    it("filters by date range", () => {
      const results = db.search({
        query: "report",
        afterDate: new Date("2026-03-21").getTime(),
      });
      expect(results).toHaveLength(1);
      expect(results[0].sender_name).toBe("Bob");
    });

    it("respects limit", () => {
      const results = db.search({ query: "report", limit: 1 });
      expect(results).toHaveLength(1);
    });
  });

  describe("getRecent", () => {
    it("returns messages in reverse chronological order", () => {
      db.insertMessage({
        messageId: "r1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "First",
        timestamp: 1000,
      });
      db.insertMessage({
        messageId: "r2",
        accountId: "observer-1",
        sender: "+4917600000002",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "Second",
        timestamp: 2000,
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(2);
      expect(recent[0].content).toBe("Second");
      expect(recent[1].content).toBe("First");
    });

    it("filters by conversationId", () => {
      db.insertMessage({
        messageId: "r3",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "In c1",
        timestamp: 1000,
      });
      db.insertMessage({
        messageId: "r4",
        accountId: "observer-1",
        sender: "+4917600000002",
        conversationId: "c2@s.whatsapp.net",
        isGroup: false,
        content: "In c2",
        timestamp: 2000,
      });

      const recent = db.getRecent({ conversationId: "c1@s.whatsapp.net" });
      expect(recent).toHaveLength(1);
      expect(recent[0].content).toBe("In c1");
    });
  });

  describe("listConversations", () => {
    it("lists conversations with counts", () => {
      db.insertMessage({
        messageId: "lc1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "group1@g.us",
        isGroup: true,
        groupName: "Group A",
        content: "msg1",
        timestamp: 1000,
      });
      db.insertMessage({
        messageId: "lc2",
        accountId: "observer-1",
        sender: "+4917600000002",
        conversationId: "group1@g.us",
        isGroup: true,
        groupName: "Group A",
        content: "msg2",
        timestamp: 2000,
      });
      db.insertMessage({
        messageId: "lc3",
        accountId: "observer-1",
        sender: "+4917600000003",
        conversationId: "dm1@s.whatsapp.net",
        isGroup: false,
        content: "msg3",
        timestamp: 3000,
      });

      const convos = db.listConversations({});
      expect(convos).toHaveLength(2);
      expect(convos[0].conversationId).toBe("dm1@s.whatsapp.net");
      expect(convos[0].messageCount).toBe(1);
      expect(convos[1].conversationId).toBe("group1@g.us");
      expect(convos[1].messageCount).toBe(2);
    });
  });

  describe("getStats", () => {
    it("returns aggregate statistics", () => {
      db.insertMessage({
        messageId: "st1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "msg1",
        timestamp: 1000,
      });
      db.insertMessage({
        messageId: "st2",
        accountId: "observer-1",
        sender: "+4917600000002",
        conversationId: "c2@s.whatsapp.net",
        isGroup: false,
        content: "msg2",
        timestamp: 2000,
      });

      const stats = db.getStats({});
      expect(stats.totalMessages).toBe(2);
      expect(stats.uniqueSenders).toBe(2);
      expect(stats.uniqueConversations).toBe(2);
    });

    it("supports groupBy sender", () => {
      db.insertMessage({
        messageId: "gs1",
        accountId: "observer-1",
        sender: "+4917600000001",
        senderName: "Alice",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "msg1",
        timestamp: 1000,
      });
      db.insertMessage({
        messageId: "gs2",
        accountId: "observer-1",
        sender: "+4917600000001",
        senderName: "Alice",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "msg2",
        timestamp: 2000,
      });
      db.insertMessage({
        messageId: "gs3",
        accountId: "observer-1",
        sender: "+4917600000002",
        senderName: "Bob",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "msg3",
        timestamp: 3000,
      });

      const stats = db.getStats({ groupBy: "sender" });
      expect(stats.grouped).toBeDefined();
      expect(stats.grouped!.length).toBe(2);
      expect(stats.grouped![0].key).toBe("Alice");
      expect(stats.grouped![0].count).toBe(2);
    });
  });

  describe("prune", () => {
    it("removes messages older than retention period", () => {
      const now = Date.now();
      db.insertMessage({
        messageId: "p1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "old",
        timestamp: now - 100 * 24 * 60 * 60 * 1000, // 100 days ago
      });
      db.insertMessage({
        messageId: "p2",
        accountId: "observer-1",
        sender: "+4917600000002",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "recent",
        timestamp: now - 10 * 24 * 60 * 60 * 1000, // 10 days ago
      });

      const pruned = db.prune(90);
      expect(pruned).toBe(1);

      const remaining = db.getRecent({ limit: 10 });
      expect(remaining).toHaveLength(1);
      expect(remaining[0].content).toBe("recent");
    });

    it("does nothing when retentionDays is 0", () => {
      db.insertMessage({
        messageId: "p3",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "keep forever",
        timestamp: 1000,
      });

      const pruned = db.prune(0);
      expect(pruned).toBe(0);
    });
  });

  describe("message types and sources", () => {
    it("inserts a reaction message", () => {
      db.insertMessage({
        messageId: "react-1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "\u{1F44D}",
        messageType: "reaction",
        refMessageId: "original-msg-1",
        source: "observer",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].message_type).toBe("reaction");
      expect(recent[0].ref_message_id).toBe("original-msg-1");
      expect(recent[0].source).toBe("observer");
      expect(recent[0].content).toBe("\u{1F44D}");
    });

    it("inserts a pipeline message", () => {
      db.insertMessage({
        messageId: "pipe-1",
        accountId: "main",
        sender: "+4917600000002",
        conversationId: "c2@s.whatsapp.net",
        isGroup: false,
        content: "Hello from pipeline",
        messageType: "message",
        source: "pipeline",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].source).toBe("pipeline");
      expect(recent[0].message_type).toBe("message");
    });

    it("inserts a poll message", () => {
      db.insertMessage({
        messageId: "poll-1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "group1@g.us",
        isGroup: true,
        content: "[poll] Lunch spot: Pizza, Sushi, Burgers",
        messageType: "poll",
        source: "observer",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].message_type).toBe("poll");
    });

    it("inserts an edit message", () => {
      db.insertMessage({
        messageId: "edit-1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "Corrected text",
        messageType: "edit",
        refMessageId: "original-msg-2",
        source: "observer",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].message_type).toBe("edit");
      expect(recent[0].ref_message_id).toBe("original-msg-2");
    });

    it("inserts a delete message", () => {
      db.insertMessage({
        messageId: "del-1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "[message deleted]",
        messageType: "delete",
        refMessageId: "original-msg-3",
        source: "observer",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].message_type).toBe("delete");
    });

    it("defaults to message type and observer source", () => {
      db.insertMessage({
        messageId: "default-1",
        accountId: "observer-1",
        sender: "+4917600000001",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "Normal message",
        timestamp: Date.now(),
      });

      const recent = db.getRecent({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].message_type).toBe("message");
      expect(recent[0].source).toBe("observer");
      expect(recent[0].ref_message_id).toBeNull();
    });

    it("search returns new columns", () => {
      db.insertMessage({
        messageId: "search-mt-1",
        accountId: "observer-1",
        sender: "+4917600000001",
        senderName: "Alice",
        conversationId: "c1@s.whatsapp.net",
        isGroup: false,
        content: "searchable reaction text",
        messageType: "reaction",
        source: "pipeline",
        timestamp: Date.now(),
      });

      const results = db.search({ query: "searchable" });
      expect(results).toHaveLength(1);
      expect(results[0].message_type).toBe("reaction");
      expect(results[0].source).toBe("pipeline");
    });
  });

  describe("settings", () => {
    it("returns undefined for missing setting", () => {
      expect(db.getSetting("nonexistent")).toBeUndefined();
    });

    it("sets and gets a raw setting", () => {
      db.setSetting("some.key", "value");
      expect(db.getSetting("some.key")).toBe("value");
    });

    it("deletes a setting", () => {
      db.setSetting("key", "value");
      db.deleteSetting("key");
      expect(db.getSetting("key")).toBeUndefined();
    });

    it("getObserverSettings returns defaults when empty", () => {
      const settings = db.getObserverSettings();
      expect(settings.mode).toBe("record-all-retrieve-all");
      expect(settings.filters.blocklist).toEqual([]);
      expect(settings.filters.allowlist).toEqual(["*"]);
      expect(settings.retentionDays).toBe(90);
    });

    it("getObserverSettings reads global values", () => {
      db.setGlobal("mode", "record-all-retrieve-filtered");
      db.setGlobal("filters.blocklist", '["bad@s.whatsapp.net"]');
      db.setGlobal("filters.allowlist", '["+4917600000001"]');
      db.setGlobal("retentionDays", "30");

      const settings = db.getObserverSettings();
      expect(settings.mode).toBe("record-all-retrieve-filtered");
      expect(settings.filters.blocklist).toEqual(["bad@s.whatsapp.net"]);
      expect(settings.filters.allowlist).toEqual(["+4917600000001"]);
      expect(settings.retentionDays).toBe(30);
    });

    it("seedSettings only writes when empty", () => {
      db.seedSettings({
        mode: "record-filtered-retrieve-filtered",
        filters: { blocklist: ["a"], allowlist: ["b"] },
        retentionDays: 60,
      });
      expect(db.getGlobal("mode")).toBe("record-filtered-retrieve-filtered");

      // Second seed should not overwrite
      db.seedSettings({
        mode: "record-all-retrieve-all",
        filters: { blocklist: [], allowlist: ["*"] },
        retentionDays: 90,
      });
      expect(db.getGlobal("mode")).toBe("record-filtered-retrieve-filtered");
    });

    it("hasSettings returns false when empty, true after seed", () => {
      expect(db.hasSettings()).toBe(false);
      db.seedSettings({
        mode: "record-all-retrieve-all",
        filters: { blocklist: [], allowlist: ["*"] },
        retentionDays: 90,
      });
      expect(db.hasSettings()).toBe(true);
    });

    describe("per-account settings", () => {
      it("account overrides global", () => {
        db.setGlobal("mode", "record-all-retrieve-all");
        db.setAccount("michael", "mode", "record-all-retrieve-filtered");

        expect(db.getAccountSettings("michael").mode).toBe("record-all-retrieve-filtered");
        expect(db.getAccountSettings("main").mode).toBe("record-all-retrieve-all");
        expect(db.getObserverSettings().mode).toBe("record-all-retrieve-all");
      });

      it("falls back to global when no account override", () => {
        db.setGlobal("retentionDays", "60");

        expect(db.getAccountSettings("michael").retentionDays).toBe(60);
      });

      it("resetAccount removes override", () => {
        db.setGlobal("mode", "record-all-retrieve-all");
        db.setAccount("michael", "mode", "record-filtered-retrieve-filtered");
        expect(db.getAccountSettings("michael").mode).toBe("record-filtered-retrieve-filtered");

        db.resetAccount("michael", "mode");
        expect(db.getAccountSettings("michael").mode).toBe("record-all-retrieve-all");
      });

      it("per-account filters are independent", () => {
        db.setGlobal("filters.allowlist", '["*"]');
        db.setAccount("michael", "filters.allowlist", '["+4917600000001"]');

        const michael = db.getAccountSettings("michael");
        const main = db.getAccountSettings("main");
        expect(michael.filters.allowlist).toEqual(["+4917600000001"]);
        expect(main.filters.allowlist).toEqual(["*"]);
      });
    });

    describe("migrateToScopedKeys", () => {
      it("migrates unscoped keys to global prefix", () => {
        db.setSetting("mode", "record-all-retrieve-filtered");
        db.setSetting("retentionDays", "30");
        db.migrateToScopedKeys();

        expect(db.getGlobal("mode")).toBe("record-all-retrieve-filtered");
        expect(db.getGlobal("retentionDays")).toBe("30");
        // Original unscoped keys should be removed
        expect(db.getSetting("mode")).toBeUndefined();
        expect(db.getSetting("retentionDays")).toBeUndefined();
      });

      it("does not overwrite existing global keys", () => {
        db.setGlobal("mode", "record-all-retrieve-all");
        db.setSetting("mode", "record-filtered-retrieve-filtered");
        db.migrateToScopedKeys();

        expect(db.getGlobal("mode")).toBe("record-all-retrieve-all");
      });
    });
  });

  describe("contacts", () => {
    it("upserts and retrieves a contact", () => {
      db.upsertContact({
        jid: "4917600000001@s.whatsapp.net",
        accountId: "main",
        phone: "+4917600000001",
        pushName: "Alice",
      });

      const contact = db.getContact("4917600000001@s.whatsapp.net");
      expect(contact).toBeDefined();
      expect(contact?.push_name).toBe("Alice");
      expect(contact?.phone).toBe("+4917600000001");
    });

    it("updates existing contact on re-upsert", () => {
      db.upsertContact({ jid: "test@s.whatsapp.net", accountId: "main", pushName: "Old Name" });
      db.upsertContact({ jid: "test@s.whatsapp.net", accountId: "main", pushName: "New Name" });

      const contact = db.getContact("test@s.whatsapp.net");
      expect(contact?.push_name).toBe("New Name");
    });

    it("upserts a group contact", () => {
      db.upsertContact({
        jid: "120363406173840067@g.us",
        accountId: "main",
        isGroup: true,
        groupSubject: "Team Chat",
      });

      const contact = db.getContact("120363406173840067@g.us");
      expect(contact?.is_group).toBe(1);
      expect(contact?.group_subject).toBe("Team Chat");
    });

    it("lists contacts filtered by account", () => {
      db.upsertContact({ jid: "a@s.whatsapp.net", accountId: "main", pushName: "A" });
      db.upsertContact({ jid: "b@s.whatsapp.net", accountId: "michael", pushName: "B" });

      const mainContacts = db.listContacts({ accountId: "main" });
      expect(mainContacts).toHaveLength(1);
      expect(mainContacts[0].push_name).toBe("A");
    });

    it("lists only groups", () => {
      db.upsertContact({ jid: "person@s.whatsapp.net", accountId: "main", pushName: "Person" });
      db.upsertContact({ jid: "group@g.us", accountId: "main", isGroup: true, groupSubject: "Group" });

      const groups = db.listContacts({ isGroup: true });
      expect(groups).toHaveLength(1);
      expect(groups[0].group_subject).toBe("Group");
    });

    it("resolves contact name", () => {
      db.upsertContact({ jid: "test@s.whatsapp.net", accountId: "main", pushName: "Alice" });
      expect(db.resolveContactName("test@s.whatsapp.net")).toBe("Alice");
      expect(db.resolveContactName("unknown@s.whatsapp.net")).toBeUndefined();
    });

    it("resolves group name from contact", () => {
      db.upsertContact({ jid: "group@g.us", accountId: "main", isGroup: true, groupSubject: "Dev Team" });
      expect(db.resolveContactName("group@g.us")).toBe("Dev Team");
    });
  });

  describe("FTS search", () => {
    it("searchFts returns results (FTS5 or LIKE fallback)", () => {
      db.insertMessage({
        messageId: "fts1",
        accountId: "main",
        sender: "alice@s.whatsapp.net",
        senderName: "Alice",
        conversationId: "alice@s.whatsapp.net",
        isGroup: false,
        content: "Hello world this is a test",
        timestamp: 1000,
      });
      db.insertMessage({
        messageId: "fts2",
        accountId: "main",
        sender: "bob@s.whatsapp.net",
        senderName: "Bob",
        conversationId: "bob@s.whatsapp.net",
        isGroup: false,
        content: "Goodbye world",
        timestamp: 2000,
      });

      const results = db.searchFts({ query: "Hello" });
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0].content).toBe("Hello world this is a test");
    });

    it("searchFts filters by account", () => {
      db.insertMessage({
        messageId: "fa1", accountId: "main", sender: "s1", conversationId: "c1",
        isGroup: false, content: "searchable text", timestamp: 1000,
      });
      db.insertMessage({
        messageId: "fa2", accountId: "other", sender: "s1", conversationId: "c1",
        isGroup: false, content: "searchable text", timestamp: 2000,
      });

      const results = db.searchFts({ query: "searchable", accountId: "main" });
      expect(results).toHaveLength(1);
      expect(results[0].account_id).toBe("main");
    });
  });

  describe("getOldestMessage", () => {
    it("returns the oldest message for a conversation", () => {
      db.insertMessage({ messageId: "o1", accountId: "main", sender: "s", conversationId: "c@s.whatsapp.net", isGroup: false, content: "old", timestamp: 1000 });
      db.insertMessage({ messageId: "o2", accountId: "main", sender: "s", conversationId: "c@s.whatsapp.net", isGroup: false, content: "new", timestamp: 2000 });

      const oldest = db.getOldestMessage("c@s.whatsapp.net");
      expect(oldest?.content).toBe("old");
      expect(oldest?.timestamp).toBe(1000);
    });

    it("returns undefined for empty conversation", () => {
      expect(db.getOldestMessage("nonexistent@s.whatsapp.net")).toBeUndefined();
    });
  });

  describe("getHistory", () => {
    it("returns messages in chronological order", () => {
      const convId = "conv@s.whatsapp.net";
      db.insertMessage({ messageId: "h1", accountId: "a1", sender: "s1", conversationId: convId, isGroup: false, content: "first", timestamp: 1000 });
      db.insertMessage({ messageId: "h2", accountId: "a1", sender: "s2", conversationId: convId, isGroup: false, content: "second", timestamp: 2000 });
      db.insertMessage({ messageId: "h3", accountId: "a1", sender: "s1", conversationId: convId, isGroup: false, content: "third", timestamp: 3000 });

      const history = db.getHistory({ conversationId: convId });
      expect(history).toHaveLength(3);
      expect(history[0].content).toBe("first");
      expect(history[1].content).toBe("second");
      expect(history[2].content).toBe("third");
    });

    it("filters by date range", () => {
      const convId = "conv@s.whatsapp.net";
      db.insertMessage({ messageId: "d1", accountId: "a1", sender: "s1", conversationId: convId, isGroup: false, content: "old", timestamp: 1000 });
      db.insertMessage({ messageId: "d2", accountId: "a1", sender: "s1", conversationId: convId, isGroup: false, content: "mid", timestamp: 2000 });
      db.insertMessage({ messageId: "d3", accountId: "a1", sender: "s1", conversationId: convId, isGroup: false, content: "new", timestamp: 3000 });

      const history = db.getHistory({ conversationId: convId, afterDate: 1500, beforeDate: 2500 });
      expect(history).toHaveLength(1);
      expect(history[0].content).toBe("mid");
    });

    it("filters by account", () => {
      const convId = "conv@s.whatsapp.net";
      db.insertMessage({ messageId: "a1", accountId: "acc1", sender: "s1", conversationId: convId, isGroup: false, content: "from acc1", timestamp: 1000 });
      db.insertMessage({ messageId: "a2", accountId: "acc2", sender: "s1", conversationId: convId, isGroup: false, content: "from acc2", timestamp: 2000 });

      const history = db.getHistory({ conversationId: convId, accountId: "acc1" });
      expect(history).toHaveLength(1);
      expect(history[0].content).toBe("from acc1");
    });
  });
});

describe("ObserverDB chat metadata", () => {
  let db: ObserverDB;

  beforeEach(async () => {
    db = await ObserverDB.create(":memory:");
    db.insertMessage({
      messageId: "meta-1",
      accountId: "default",
      sender: "+15550000001",
      conversationId: "15550000001@s.whatsapp.net",
      isGroup: false,
      content: "hello",
      timestamp: 1000,
    });
  });

  afterEach(() => {
    db.close();
  });

  it("stores labels, list type, and chat associations", () => {
    db.upsertChatLabel({
      labelId: "lbl-work",
      accountId: "default",
      name: "Work",
      color: 3,
      predefinedId: "5",
      listType: 5,
    });
    db.setChatLabelAssociation({
      labelId: "lbl-work",
      targetId: "15550000001@s.whatsapp.net",
      accountId: "default",
      associated: true,
    });

    const labels = db.listChatLabels({ accountId: "default" });
    expect(labels).toHaveLength(1);
    expect(labels[0].name).toBe("Work");
    expect(labels[0].listType).toBe(5);

    const metadata = db.listChatMetadata({ label: "Work" });
    expect(metadata).toHaveLength(1);
    expect(metadata[0].conversationId).toBe("15550000001@s.whatsapp.net");
    expect(metadata[0].labels).toBe("Work");
    expect(metadata[0].labelListTypes).toBe("5");
  });

  it("removes chat associations", () => {
    db.upsertChatLabel({ labelId: "lbl-family", accountId: "default", name: "Family" });
    db.setChatLabelAssociation({
      labelId: "lbl-family",
      targetId: "15550000001@s.whatsapp.net",
      accountId: "default",
      associated: true,
    });
    db.setChatLabelAssociation({
      labelId: "lbl-family",
      targetId: "15550000001@s.whatsapp.net",
      accountId: "default",
      associated: false,
    });

    expect(db.listChatMetadata({ label: "Family" })).toHaveLength(0);
  });

  it("merges chat state partial updates and filters favorites", () => {
    db.upsertChatState({
      conversationId: "15550000001@s.whatsapp.net",
      accountId: "default",
      archived: true,
    });
    db.upsertChatState({
      conversationId: "15550000001@s.whatsapp.net",
      accountId: "default",
      pinnedAt: 12345,
      isFavorite: true,
    });

    const [row] = db.listChatMetadata({ favoritesOnly: true });
    expect(row.archived).toBe(1);
    expect(row.pinnedAt).toBe(12345);
    expect(row.isFavorite).toBe(1);
  });

  it("replaces the favorite set for an account", () => {
    db.insertMessage({
      messageId: "meta-2",
      accountId: "default",
      sender: "+15550000002",
      conversationId: "15550000002@s.whatsapp.net",
      isGroup: false,
      content: "hi",
      timestamp: 2000,
    });
    db.setFavorites("default", ["15550000001@s.whatsapp.net"]);
    expect(db.listChatMetadata({ favoritesOnly: true })).toHaveLength(1);
    db.setFavorites("default", ["15550000002@s.whatsapp.net"]);

    const favorites = db.listChatMetadata({ favoritesOnly: true });
    expect(favorites).toHaveLength(1);
    expect(favorites[0].conversationId).toBe("15550000002@s.whatsapp.net");
  });
});
