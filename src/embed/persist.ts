import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isLink, replaceFile } from "../replace-file.js";
import { deserializeEmbeddings, type EmbeddingIndex } from "./index.js";

// Reading a persisted embedding index back, for REUSE only. Node-only (fs), so
// it lives apart from index.ts, which the browser bundle also carries.
//
// Nothing read here is trusted as an answer: buildEmbeddingIndex /
// buildEndpointIndex take it as `previous` and reuse a vector only when the
// EMBED_VERSION and model match and the unit's text hash is identical, so a
// stale, foreign or partial file costs at most a re-encode, never a wrong
// ranking.

// embeddings.bin (or an endpoint cache file) → its index, or undefined when it
// is missing, unreadable, truncated or malformed. NEVER throws: a search that
// finds a broken sidecar just encodes from scratch, as it did before reuse.
export function readEmbeddingsFile(path: string): EmbeddingIndex | undefined {
  try {
    return deserializeEmbeddings(readFileSync(path));
  } catch {
    return undefined;
  }
}

// Write through a temp file + rename, so a concurrent reader (another search,
// the MCP server) sees the old file or the new one, never half of one. Best
// effort: a read-only index dir must not fail the search that tried to cache,
// and a link in place of the cache folder is left alone.
export function writeEmbeddingsFileAtomic(path: string, bytes: Uint8Array): boolean {
  try {
    if (isLink(dirname(path))) return false;
    mkdirSync(dirname(path), { recursive: true });
    replaceFile(path, bytes);
    return true;
  } catch {
    return false;
  }
}
