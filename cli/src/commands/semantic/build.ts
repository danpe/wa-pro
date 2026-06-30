import { Command, Flags } from "@oclif/core";
import { resolveDbPath, openDb } from "../../lib/db-reader.js";
import { resolveIndexDbPath, openIndexDb } from "../../lib/index-db-reader.js";
import { createEmbedder, type EmbedProvider } from "../../../../src/semantic/embedder.js";
import { indexMessages } from "../../../../src/semantic/indexer.js";

export default class SemanticBuild extends Command {
  static override description =
    "Build/update the semantic embedding index (sidecar vector DB).\n" +
    "Reads messages from the observer DB and writes embeddings to a separate index DB.\n" +
    "Incremental by default (resumes from a high-water mark); use --rebuild to start over.\n\n" +
    "Embedding provider defaults to a deterministic offline 'hash' embedder. For real\n" +
    "semantic embeddings set WA_PRO_EMBED_PROVIDER=openai and OPENAI_API_KEY.";

  static override examples = [
    "wa-pro semantic build",
    "wa-pro semantic build --account michael --limit 5000",
    "wa-pro semantic build --rebuild",
    "WA_PRO_EMBED_PROVIDER=openai OPENAI_API_KEY=sk-... wa-pro semantic build",
  ];

  static override flags = {
    account: Flags.string({ description: "Only index messages for this observer account" }),
    limit: Flags.integer({ default: 1000, description: "Max messages to embed in this run" }),
    "batch-size": Flags.integer({ default: 64, description: "Embedding batch size" }),
    rebuild: Flags.boolean({ default: false, description: "Wipe the index and re-embed from scratch" }),
    provider: Flags.string({
      options: ["hash", "openai"],
      description: "Embedding provider (overrides WA_PRO_EMBED_PROVIDER)",
    }),
    db: Flags.string({ env: "WA_PRO_DB", description: "Path to observer SQLite database" }),
    "index-db": Flags.string({
      env: "WA_PRO_INDEX_DB",
      description: "Path to sidecar semantic index DB",
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SemanticBuild);

    const dbPath = resolveDbPath(flags.db);
    const indexDbPath = resolveIndexDbPath(flags["index-db"], dbPath);
    const db = await openDb(dbPath);
    const index = await openIndexDb(indexDbPath);
    const embedder = createEmbedder({ provider: flags.provider as EmbedProvider | undefined });

    try {
      const result = await indexMessages({
        source: db,
        index,
        embedder,
        accountId: flags.account,
        limit: flags.limit,
        batchSize: flags["batch-size"],
        rebuild: flags.rebuild,
      });

      process.stdout.write(
        JSON.stringify(
          {
            indexDb: indexDbPath,
            provider: embedder.model,
            dim: result.dim,
            scanned: result.scanned,
            embedded: result.embedded,
            totalIndexed: index.count(flags.account),
            watermark: result.watermark,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      index.close();
      db.close();
    }
  }
}
