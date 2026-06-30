import { Args, Command, Flags } from "@oclif/core";
import { resolveDbPath, openDb } from "../lib/db-reader.js";
import { resolveIndexDbPath, openIndexDb } from "../lib/index-db-reader.js";
import { readObserverConfig } from "../lib/config-reader.js";
import { applyRetrieveFilter } from "../lib/query-filter.js";
import { printOutput, type OutputFormat } from "../lib/output.js";
import { createEmbedder, type EmbedProvider } from "../../../src/semantic/embedder.js";
import { hybridSearch } from "../../../src/semantic/search.js";

export default class Hybrid extends Command {
  static override description =
    "Hybrid search — fuse full-text (FTS5) and semantic (vector) results via\n" +
    "Reciprocal Rank Fusion. Requires the semantic index: `wa-pro semantic build`.\n" +
    "Combines exact keyword matches with meaning-based matches in one ranking.";

  static override examples = [
    'wa-pro hybrid "quarterly report deadline"',
    'wa-pro hybrid "lunch" --account michael --limit 20',
    'wa-pro hybrid "payment" --conversation 120363@g.us --format table',
  ];

  static override args = {
    query: Args.string({ required: true, description: "Search query" }),
  };

  static override flags = {
    account: Flags.string({ description: "Filter by observer account ID" }),
    conversation: Flags.string({ description: "Filter by conversation JID" }),
    limit: Flags.integer({ default: 50, description: "Max results (max 200)" }),
    candidates: Flags.integer({
      default: 100,
      description: "Candidates pulled from each retriever before fusing",
    }),
    k: Flags.integer({ default: 60, description: "RRF damping constant" }),
    provider: Flags.string({
      options: ["hash", "openai"],
      description: "Embedding provider (must match the index)",
    }),
    db: Flags.string({ env: "WA_PRO_DB", description: "Path to observer SQLite database" }),
    "index-db": Flags.string({ env: "WA_PRO_INDEX_DB", description: "Path to sidecar semantic index DB" }),
    format: Flags.string({ options: ["json", "table"], default: "json", description: "Output format" }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(Hybrid);
    const limit = Math.min(Math.max(flags.limit, 1), 200);

    const dbPath = resolveDbPath(flags.db);
    const indexDbPath = resolveIndexDbPath(flags["index-db"], dbPath);
    const db = await openDb(dbPath);
    const index = await openIndexDb(indexDbPath);
    const config = readObserverConfig();
    const embedder = createEmbedder({ provider: flags.provider as EmbedProvider | undefined });

    try {
      const results = await hybridSearch({
        db,
        index,
        embedder,
        query: args.query,
        accountId: flags.account,
        conversationId: flags.conversation,
        limit,
        candidates: flags.candidates,
        k: flags.k,
      });

      const withScore = results.map((r) => ({
        ...r,
        fused_score: Number((r.fused_score as number).toFixed(5)),
      }));
      const filtered = applyRetrieveFilter(withScore, config.mode, config.filters);

      printOutput(filtered, flags.format as OutputFormat, [
        { key: "fused_score", header: "Score", width: 9 },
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
