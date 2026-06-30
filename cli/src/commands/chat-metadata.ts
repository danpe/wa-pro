import { Args, Command, Flags } from "@oclif/core";
import { resolveDbPath, openDb } from "../lib/db-reader.js";
import { printOutput, type OutputFormat } from "../lib/output.js";

export default class ChatMetadata extends Command {
  static override description = "List WhatsApp chat metadata such as labels, archive/pin/mute state, and favorites when available";

  static override examples = [
    "wa-pro chat-metadata",
    "wa-pro chat-metadata --favorites",
    "wa-pro chat-metadata --label Work --format table",
    "wa-pro chat-metadata --conversation 123456@s.whatsapp.net",
    "wa-pro chat-metadata labels",
  ];

  static override args = {
    view: Args.string({
      options: ["chats", "labels"],
      default: "chats",
      description: "Metadata view to show",
    }),
  };

  static override flags = {
    account: Flags.string({ description: "Filter by observer account ID" }),
    conversation: Flags.string({ description: "Filter to one conversation JID" }),
    label: Flags.string({ description: "Filter chats by label name or ID" }),
    favorites: Flags.boolean({ description: "Show only favorite chats" }),
    limit: Flags.integer({ default: 100, description: "Max results (max 500)" }),
    db: Flags.string({ env: "WA_PRO_DB", description: "Path to observer SQLite database" }),
    format: Flags.string({
      options: ["json", "table"],
      default: "json",
      description: "Output format",
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ChatMetadata);
    const limit = Math.min(Math.max(flags.limit, 1), 500);
    const dbPath = resolveDbPath(flags.db);
    const db = await openDb(dbPath);

    try {
      if (args.view === "labels") {
        const labels = db.listChatLabels({ accountId: flags.account, limit });
        printOutput(labels, flags.format as OutputFormat, [
          { key: "accountId", header: "Account", width: 12 },
          { key: "labelId", header: "Label ID", width: 16 },
          { key: "name", header: "Name", width: 24 },
          { key: "color", header: "Color", width: 8 },
          { key: "deleted", header: "Deleted", width: 8 },
          { key: "predefinedId", header: "Predefined", width: 12 },
        ]);
        return;
      }

      const rows = db.listChatMetadata({
        accountId: flags.account,
        conversationId: flags.conversation,
        label: flags.label,
        favoritesOnly: flags.favorites,
        limit,
      });
      printOutput(rows, flags.format as OutputFormat, [
        { key: "accountId", header: "Account", width: 12 },
        { key: "conversationId", header: "Conversation", width: 35 },
        { key: "groupName", header: "Group", width: 20 },
        { key: "contactName", header: "Contact", width: 20 },
        { key: "isFavorite", header: "Fav", width: 5 },
        { key: "labels", header: "Labels", width: 24 },
        { key: "archived", header: "Arch", width: 5 },
        { key: "pinnedAt", header: "Pinned", width: 14 },
        { key: "muteEndTime", header: "Mute Until", width: 14 },
        { key: "messageCount", header: "Messages", width: 10 },
        { key: "lastMessageAt", header: "Last Message", width: 24 },
      ]);
    } finally {
      db.close();
    }
  }
}
