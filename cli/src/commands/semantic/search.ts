import { Args, Command, Flags } from "@oclif/core";
import { resolveDbPath, openDb } from "../../lib/db-reader.js";
import { resolveIndexDbPath, openIndexDb } from "../../lib/index-db-reader.js";
import { readObserverConfig } from "../../lib/config-reader.js";
import { applyRetrieveFilter } from "../../lib/query-filter.js";
import { printOutput, type OutputFormat } from "../../lib/output.js";
import { createEmbedder, type EmbedProvider } from "../../../../src/semantic/embedder.js";
import { semanticSearch } from "../../../../src/semantic/search.js";

export default class SemanticSearch extends Command {
  static override description =
    "Semantic (vector similarity) search over the embedding index.\n" +
    "Requires the index to be built first: `wa-pro semantic build`.\n" +
    "Use the same embedding provider that built the index.";

  static override examples = [
    'wa-pro semantic search "when is the team offsite"',
    'wa-pro semantic search "invoice payment" --account michael --limit 20',
    'wa-pro semantic search "dinner plans" --conversation 4917600000001@s.whatsapp.net --format table',
  ];

  static override args = {
    query: Args.string({ required: true, description: "Natural-language query" }),
  };

  static override flags = {
    account: Flags.string({ description: "Filter by observer account ID" }),
    conversation: Flags.string({ description: "Filter by conversation JID" }),
    limit: Flags.integer({ default: 50, description: "Max results (max 200)" }),
    "min-score": Flags.string({ description: "Minimum cosine similarity (0-1)" }),
    provider: Flags.string({
      options: ["hash", "openai"],
      description: "Embedding provider (must match the index)",
    }),
    db: Flags.string({ env: "WA_PRO_DB", description: "Path to observer SQLite database" }),
    "index-db": Flags.string({ env: "WA_PRO_INDEX_DB", description: "Path to sidecar semantic index DB" }),
    format: Flags.string({ options: ["json", "table"], default: "json", description: "Output format" }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SemanticSearch);
    const limit = Math.min(Math.max(flags.limit, 1), 200);

    const dbPath = resolveDbPath(flags.db);
    const indexDbPath = resolveIndexDbPath(flags["index-db"], dbPath);
    const db = await openDb(dbPath);
    const index = await openIndexDb(indexDbPath);
    const config = readObserverConfig();
    const embedder = createEmbedder({ provider: flags.provider as EmbedProvider | undefined });

    try {
      const hits = await semanticSearch({
        index,
        embedder,
        query: args.query,
        accountId: flags.account,
        conversationId: flags.conversation,
        limit,
        minScore: flags["min-score"] ? Number(flags["min-score"]) : undefined,
      });

      // Hydrate full message rows, preserving similarity order, and attach the score.
      const rows = db.getMessagesByIds(hits.map((h) => h.refId));
      const byId = new Map(rows.map((r) => [r.id as number, r]));
      const ordered: Array<Record<string, unknown>> = [];
      for (const h of hits) {
        const row = byId.get(h.refId);
        if (row) ordered.push({ ...row, score: Number(h.score.toFixed(4)) });
      }

      const filtered = applyRetrieveFilter(ordered, config.mode, config.filters);

      printOutput(filtered, flags.format as OutputFormat, [
        { key: "score", header: "Score", width: 8 },
        { key: "account_id", header: "Account", width: 12 },
        { key: "timestamp", header: "Time", width: 24 },
        { key: "sender_name", header: "Sender", width: 20 },
        { key: "group_name", header: "Group", width: 20 },
        { key: "content", header: "Content", width: 50 },
      ]);
    } finally {
      index.close();
      db.close();
    }
  }
}
