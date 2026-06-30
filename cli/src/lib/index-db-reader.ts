import { homedir } from "node:os";
import { join } from "node:path";
import { SemanticIndex, deriveIndexPath } from "../../../src/semantic/index-db.js";

/**
 * Resolve the sidecar semantic-index DB path from (priority order):
 *   1. explicit `--index-db` flag
 *   2. `WA_PRO_INDEX_DB` env var
 *   3. derived from the observer DB path (sibling `semantic-index.db`)
 */
export function resolveIndexDbPath(flagValue: string | undefined, observerDbPath: string): string {
  if (flagValue) return resolveHomePath(flagValue);
  if (process.env.WA_PRO_INDEX_DB) return resolveHomePath(process.env.WA_PRO_INDEX_DB);
  return deriveIndexPath(observerDbPath);
}

/** Open (creating if absent) the sidecar index DB. */
export async function openIndexDb(indexDbPath: string): Promise<SemanticIndex> {
  return SemanticIndex.create(indexDbPath);
}

function resolveHomePath(p: string): string {
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}
