// Everything the long-lived server memoizes: the scan/artifacts LRU keyed on
// (repo, scan options), the embedding corpus index, the static embed model, and
// the per-call grammar warm.
//
// These are the pieces that make a second tool call cheap. They are stateful by
// nature — which is exactly why they belong in one file with the invariants
// written down, rather than scattered through the request handler.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { buildArtifactsFromScan, type IndexArtifacts } from "../pipeline.js";
import { scanRepo, scanSummary, type RepoScan, type ScanOptions, type ScanSummary } from "../scan.js";
import { scanRepoParallel } from "../pool.js";
import { linkTargetsHold } from "../link-targets.js";
import { needsGrammarWarm, preloadSession, preloadSessionLazy, toCacheMap, type PersistedCacheEntry, type PersistedCacheMap } from "../preload.js";
import type { WalkResult } from "../walk.js";
import { ensureGrammars, grammarKeysForExts, grammarLandscape } from "../ast/loader.js";
import { loadEmbedModel, type StaticEmbedModel } from "../embed/model.js";
import { type EmbeddingIndex } from "../embed/index.js";
import { sha1 } from "../hash.js";
import { headCommit } from "../git.js";

// --- embedding index memoization --------------------------------------------
// The MCP server process is long-lived, but every `search` call used to redo
// the FULL corpus embedding build — N `buildEndpointIndex` HTTP round-trips,
// or a full `buildEmbeddingIndex` re-encode pass — even when nothing in the
// repo changed between requests. Memoize the last build behind a fingerprint
// of the scan contents plus the tier's identity, so an unchanged repo reuses
// the cached index and any file add/edit/remove (or a switch of endpoint/model)
// still rebuilds. RepoScan carries no fingerprint of its own (checked
// scan.ts/types.ts) — every FileRecord already carries a content hash, so
// hashing the (rel, hash) pairs is the staleness oracle scan.ts itself uses.
export function scanFingerprint(scan: RepoScan): string {
  return sha1(scan.files.map((f) => `${f.rel}:${f.hash}`).join("\n"));
}

export interface EmbeddingIndexCacheKey {
  mode: "endpoint" | "static";
  // Distinguishes cache entries across configs sharing the same scan: the
  // endpoint URL, or the model dir + modelId for the static tier.
  identity: string;
  scan: RepoScan;
}

// A SINGLE entry — never an unbounded map — holding the most recent build.
let embeddingIndexCache: { key: string; tier: string; index: EmbeddingIndex } | undefined;

// Reuse the cached index when (mode, identity, scanFingerprint) matches the
// last build; otherwise call `build` and cache its result. A failed build is
// NEVER cached (matches today's per-call error behavior: the next request
// retries from scratch, and a still-valid previous entry — under a different
// key — is left untouched).
//
// On a miss where only the SCAN changed (same mode and identity), `build` gets
// the stale index as `previous`: an edit to one file then re-encodes, or
// re-POSTs, that file's units instead of the whole corpus. The builders reuse
// a vector only for an identical unit text under the same model, so this can
// only save work, never change an answer.
export async function memoizedEmbeddingIndex(
  key: EmbeddingIndexCacheKey,
  build: (previous: EmbeddingIndex | undefined) => Promise<EmbeddingIndex> | EmbeddingIndex,
): Promise<EmbeddingIndex> {
  const tier = `${key.mode}:${key.identity}`;
  const cacheKey = `${tier}:${scanFingerprint(key.scan)}`;
  if (embeddingIndexCache && embeddingIndexCache.key === cacheKey) return embeddingIndexCache.index;
  const index = await build(embeddingIndexCache?.tier === tier ? embeddingIndexCache.index : undefined);
  embeddingIndexCache = { key: cacheKey, tier, index };
  return index;
}

// A SINGLE entry — never an unbounded map — holding the most recent parse.
let embedModelCache: { key: string; model: StaticEmbedModel } | undefined;

// model.json is 10-30 MB with the real asset; reading + JSON.parsing it on
// EVERY request dominates static-tier latency, so the parsed model is memoized
// across requests. One statSync per request keys the cache on
// (dir, mtimeMs, size) so an in-place re-pull invalidates on the next call.
// Same discipline as memoizedEmbeddingIndex: a failed load is NEVER cached —
// the throw propagates and the cache is left as it was, so the next request
// retries from scratch. A missing model.json returns undefined (the
// not-present case, exactly like loadEmbedModel).
export function memoizedEmbedModel(modelDir: string): StaticEmbedModel | undefined {
  let stat;
  try {
    stat = statSync(join(modelDir, "model.json"));
  } catch {
    return undefined;
  }
  const key = `${modelDir}:${stat.mtimeMs}:${stat.size}`;
  if (embedModelCache && embedModelCache.key === key) return embedModelCache.model;
  const model = loadEmbedModel(modelDir);
  if (model) embedModelCache = { key, model };
  return model;
}

// --- session-level scan + artifacts memoization ------------------------------
// Same single-entry discipline as the embedding caches above: the MCP server
// process is long-lived, but every tool call used to redo a FULL scanRepo walk
// + read + hash + extraction pass (and, for graph-shaped tools, the whole
// pipeline) even when nothing in the repo changed between requests. Cache the
// last (repo, scan-opts) scan and feed its records back to scanRepo as `cache`
// on the next call — scan.ts's EXISTING stat-fastpath + exact-hash machinery
// is the freshness oracle, so a cache hit costs one walk + per-file stats, not
// reads. When the oracle proves the content unchanged the SAME RepoScan object
// is returned, which keeps the per-scan WeakMap of derived structures
// (src/derived.ts) warm across requests. Artifacts are memoized on scan object
// identity. Rendered strings are NEVER memoized — a big repo's graph.json runs
// tens of MB, so renders stay per-call while the expensive structures behind
// them are reused.
//
// Determinism: reused records come from scan.ts's own reuse paths (stat
// fastpath / exact content-hash match), which produce records value-identical
// to a from-scratch scan — artifacts stay byte-identical; only repeated work
// disappears.

// The scan options a session entry is keyed on. `cache`/`precomputedWalk` are
// excluded from the contract: the session cache OWNS the cache it feeds back,
// and a caller-supplied stale walk would desynchronize the freshness oracle.
export type SessionScanOptions = Omit<ScanOptions, "cache" | "precomputedWalk">;

type SessionCacheEntry = PersistedCacheEntry;
type SessionCacheMap = PersistedCacheMap;

interface SessionEntry {
  key: string;
  scan: RepoScan;
  cacheMap: SessionCacheMap;
  arts?: IndexArtifacts;
  loadArtifacts?: () => IndexArtifacts | undefined;
  // The walk `scan` was last proven against. The same walk object comes back
  // only from the --watch oracle (src/mcp/watch.ts), which hands it out again
  // exactly when no watched directory changed since it was taken: the scan is
  // then still current without re-checking a single file.
  walked?: WalkResult;
  // The grammars available when the records were built (grammarLandscape):
  // see againstGrammars. Set by sessionPut.
  grammars?: string;
}

// `commit` (headCommit(root)) is NOT part of the stat/hash freshness oracle: a
// git HEAD move that leaves the worktree untouched — commit / commit --amend /
// reset --soft / checkout to an identical-tree branch — changes headCommit
// without altering any file's size or mtime. Every reuse path recomputes it
// (exactly what a cold process reports) and syncs it onto the SAME scan object,
// preserving derived indexes, but drops the artifacts because Graph itself
// carries `commit`.
function syncCommit(entry: SessionEntry, commit: string | undefined): void {
  if (entry.scan.commit === commit) return;
  entry.scan.commit = commit;
  entry.arts = undefined;
  entry.loadArtifacts = undefined;
}

// A SMALL bounded LRU — never an unbounded map.
//
// This was a single entry, which made two entirely normal agent behaviours
// pathological: alternating between two repos, and alternating between two
// `scope` values on one repo. Either one evicted the other on every call, so
// every call paid a full cold rebuild. Four entries covers those patterns while
// keeping the memory story the same order of magnitude as before.
const SESSION_CACHE_MAX = 4;
const sessionCaches: SessionEntry[] = []; // most-recently-used first

function sessionGet(key: string): SessionEntry | undefined {
  const i = sessionCaches.findIndex((e) => e.key === key);
  if (i < 0) return undefined;
  const [entry] = sessionCaches.splice(i, 1);
  sessionCaches.unshift(entry!);
  return entry;
}

function sessionPut(entry: SessionEntry): SessionEntry {
  entry.grammars ??= landscapeOf(entry.scan);
  const i = sessionCaches.findIndex((e) => e.key === entry.key);
  if (i >= 0) sessionCaches.splice(i, 1);
  sessionCaches.unshift(entry);
  sessionCaches.length = Math.min(sessionCaches.length, SESSION_CACHE_MAX);
  return entry;
}

// Forget ONE file the server itself just rewrote (the symbolic edits) in every
// entry that indexes it — whatever repo spelling or scan options keyed the
// entry, including one for an enclosing or nested root. Emptying the whole LRU
// instead made the next call on the edited repo re-extract every file, and
// threw away unrelated repos with it.
//
// The record stays; its stat proof goes. An edit landing in the same mtime tick
// with the same byte count would otherwise pass the (size, mtimeMs) fastpath
// and serve the pre-edit record. Without the stat keys the next scan re-reads
// and re-hashes exactly this file — and a no-op edit (same hash) still keeps
// the warm scan object.
//
// The entry's proven walk goes with it: under --watch a call that is handed
// back the same walk object would otherwise return the cached scan without a
// single stat, whatever the write did (see sessionInvalidate, which poisons
// the same way).
export function sessionForgetFile(abs: string): void {
  const real = realpathOr(abs);
  for (const entry of sessionCaches) {
    const rels = new Set([relInside(entry.scan.root, abs), relInside(realpathOr(entry.scan.root), real)]);
    for (const rel of rels) {
      const cached = rel === undefined ? undefined : entry.cacheMap.get(rel);
      if (!cached) continue;
      poison(entry.cacheMap, rel!, cached);
      entry.walked = undefined;
    }
  }
}

// Drop an entry's (size, mtimeMs) stat proof, keeping its hash and record: the
// next scan re-reads and re-hashes the file, and reuses the record when the
// bytes are the same.
function poison(cacheMap: SessionCacheMap, key: string, entry: SessionCacheEntry): void {
  cacheMap.set(key, { hash: entry.hash, record: entry.record });
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// `abs` relative to `root` in the walk's "/"-separated form, or undefined outside it.
function relInside(root: string, abs: string): string | undefined {
  const rel = relative(root, abs);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

// Invalidate only the watched repository while retaining its incremental
// records and every other repo in the LRU. The next request still walks/stats
// and proves the complete repository state before returning anything.
//
// A changed path's cache entry is POISONED, never removed. scanRepo proves a
// scan unchanged when every kept file reused its entry AND the kept count
// equals the cache's size; deleting the entry of a file that was itself
// deleted dropped both sides of that equality by one, so the stale scan was
// proven fresh and served with the vanished file until some other file
// changed. A poisoned entry keeps the count honest and only loses its
// (size, mtimeMs) fastpath: a surviving file is re-read and hash-compared, and
// its record is reused when the bytes are the same. An unknown filename
// poisons every entry, which costs reads but, unlike emptying the map, no
// re-extraction.
export function sessionInvalidate(repo: string, rel?: string): void {
  const prefix = repo + "\0";
  for (const entry of sessionCaches) {
    if (!entry.key.startsWith(prefix)) continue;
    entry.walked = undefined;
    if (rel === undefined) {
      for (const [key, cached] of entry.cacheMap) poison(entry.cacheMap, key, cached);
    } else {
      const cached = entry.cacheMap.get(rel);
      if (cached) poison(entry.cacheMap, rel, cached);
    }
  }
}

// Fixed property order (and JSON.stringify dropping undefined) keeps the key
// deterministic regardless of how the caller assembled the options object.
export function sessionKey(repo: string, opts: SessionScanOptions): string {
  return (
    repo +
    "\0" +
    JSON.stringify({
      scope: opts.scope,
      include: opts.include,
      exclude: opts.exclude,
      gitignore: opts.gitignore,
      ignoreDirs: opts.ignoreDirs,
      maxBytes: opts.maxBytes,
      maxFiles: opts.maxFiles,
      maxCallsPerFile: opts.maxCallsPerFile,
      out: opts.out,
      fullHash: opts.fullHash,
    })
  );
}

// Re-exported for tests and for consumers that imported it from here before the
// preload machinery moved into src/preload.ts.
export { toCacheMap };

// A session's records are the ones the grammars available when they were built
// would produce. When that set has changed since — a grammar pulled, removed or
// replaced beside a running server — the code records say nothing any more:
// kept, they stayed at the regex tier next to new files extracted at the AST
// tier, in an index no cold build would produce, until the server restarted.
// They are dropped (docs and config do not depend on a grammar), so the scan
// that follows re-extracts them; the CLI applies the same rule to cache.json
// through compatibleEntries.
//
// One limit: a grammar this process has already LOADED is not reloaded when its
// file is replaced, so the re-extraction then still runs on the build in memory.
function againstGrammars(entry: SessionEntry): void {
  const now = landscapeOf(entry.scan);
  if (entry.grammars === now) return;
  entry.grammars = now;
  entry.walked = undefined;
  const kept: SessionCacheMap = new Map();
  for (const [rel, cached] of entry.cacheMap) if (cached.record.kind !== "code") kept.set(rel, cached);
  entry.cacheMap = kept;
}

// The grammars this scan's files can be parsed with (and the runtime): one
// pulled for a language the repository does not have leaves its records alone.
function landscapeOf(scan: RepoScan): string {
  return grammarLandscape(grammarKeysForExts(new Set(scan.files.map((f) => f.ext))));
}

// The memoizing replacement for scanRepo inside callTool. Exported for tests.
export function getScan(repo: string, opts: SessionScanOptions = {}, walked?: WalkResult): RepoScan {
  const key = sessionKey(repo, opts);
  const hit = sessionGet(key);
  if (hit) {
    againstGrammars(hit);
    // Asked even when the walk is the entry's own: it says nothing about them.
    const linksHold = linkTargetsHold(repo, hit.scan.linkTargets);
    if (walked && hit.walked === walked && linksHold) {
      syncCommit(hit, headCommit(repo));
      return hit.scan;
    }
    const fresh = scanRepo(repo, { ...opts, cache: hit.cacheMap, precomputedWalk: walked });
    if (fresh.contentUnchanged && linksHold) {
      // Content proven identical → return the SAME object (object identity is
      // what keeps derived.ts's WeakMap and the memoized artifacts warm). A
      // stat-only drift (e.g. a bare touch) still refreshes the cache map so
      // the next call's stat fastpath keys on the new (size, mtimeMs).
      if (fresh.cacheDirty) hit.cacheMap = toCacheMap(fresh);
      syncCommit(hit, fresh.commit);
      hit.walked = walked;
      return hit.scan;
    }
    sessionPut({ key, scan: fresh, cacheMap: toCacheMap(fresh), walked });
    return fresh;
  }
  // First touch of this (repo, opts): try the persisted-index preload before a
  // cold scan. A present, version-compatible .codeindex/cache.json seeds the
  // scan (and, when the guard holds, the artifacts); absent it, fall through to
  // the cold path EXACTLY as before.
  const preloaded = preloadSession(repo, { ...opts, precomputedWalk: walked });
  if (preloaded) {
    sessionPut({
      key,
      scan: preloaded.scan,
      cacheMap: preloaded.cacheMap,
      arts: preloaded.arts,
      walked,
    });
    return preloaded.scan;
  }
  const scan = scanRepo(repo, { ...opts, precomputedWalk: walked });
  sessionPut({ key, scan, cacheMap: toCacheMap(scan), walked });
  return scan;
}

// Async cold-start companion used by the MCP request boundary. Existing warm
// entries and persisted indexes keep their proven cache paths; only a genuinely
// cold repo is extracted across workers. The resulting scan is inserted into
// the same LRU, so every synchronous query helper below observes one object and
// all derived WeakMap caches retain their identity semantics.
export async function getScanParallel(
  repo: string,
  opts: SessionScanOptions = {},
  walked?: WalkResult,
  warm: () => Promise<void> = async () => {},
): Promise<RepoScan> {
  const key = sessionKey(repo, opts);
  const existing = sessionCaches.find((entry) => entry.key === key);
  if (existing) {
    againstGrammars(existing);
    const linksHold = linkTargetsHold(repo, existing.scan.linkTargets);
    if (walked && existing.walked === walked && linksHold) {
      syncCommit(existing, headCommit(repo));
      sessionGet(key);
      return existing.scan;
    }
    const originalCache = existing.cacheMap;
    const reuseUnchanged = (fresh: RepoScan): RepoScan => {
      if (fresh.cacheDirty) existing.cacheMap = toCacheMap(fresh);
      syncCommit(existing, fresh.commit);
      existing.walked = walked;
      sessionGet(key);
      return existing.scan;
    };

    // A metadata change in a code file requires grammars, but not a throwaway
    // provisional extraction. Warm first and perform exactly one parallel scan.
    if (walked && needsGrammarWarm(walked, originalCache, opts.fullHash)) {
      await warm();
      const fresh = await scanRepoParallel(repo, { ...opts, cache: originalCache, precomputedWalk: walked });
      if (fresh.contentUnchanged && linksHold) return reuseUnchanged(fresh);
      sessionPut({ key, scan: fresh, cacheMap: toCacheMap(fresh), walked });
      return fresh;
    }

    const provisional = scanRepo(repo, { ...opts, cache: originalCache, precomputedWalk: walked });
    if (provisional.contentUnchanged && linksHold) {
      return reuseUnchanged(provisional);
    }
    // With a walk, the metadata proof above established that only docs/config,
    // deletions or scope changed; the provisional scan is already final. The
    // no-walk fallback retains the conservative warm + rescan contract.
    if (walked) {
      sessionPut({ key, scan: provisional, cacheMap: toCacheMap(provisional), walked });
      return provisional;
    }
    await warm();
    const scan = await scanRepoParallel(repo, { ...opts, cache: originalCache, precomputedWalk: walked });
    sessionPut({ key, scan, cacheMap: toCacheMap(scan) });
    return scan;
  }

  const preloaded = await preloadSessionLazy(repo, { ...opts, precomputedWalk: walked }, warm);
  if (preloaded) {
    sessionPut({
      key,
      scan: preloaded.scan,
      cacheMap: preloaded.cacheMap,
      arts: preloaded.arts,
      loadArtifacts: preloaded.loadArtifacts,
      walked,
    });
    return preloaded.scan;
  }

  await warm();
  const scan = await scanRepoParallel(repo, { ...opts, precomputedWalk: walked });
  sessionPut({ key, scan, cacheMap: toCacheMap(scan), walked });
  return scan;
}

// The scan_summary numbers, without paying for a scan.
//
// A file count and a language histogram come from the walk plus the path-based
// classifiers — no read, no hash, no tree-sitter. Always use that path-only
// operation, even when the session holds a scan: refreshing a changed file from
// this grammar-free path would replace an AST record with a regex-tier record.
// The summary is NEVER written into the session cache: it carries no
// FileRecords, so caching it would starve every record-shaped tool that ran next.
export function getScanSummary(repo: string, opts: SessionScanOptions = {}, walked?: WalkResult): ScanSummary {
  // Never refresh a record-shaped session here: this path intentionally loads
  // no grammar, so extracting a changed file would poison later AST queries
  // with a regex-tier record. The path-only summary is already the cheap and
  // exact operation this tool needs.
  return scanSummary(repo, { ...opts, precomputedWalk: walked });
}

// Lazy pipeline memoized on scan OBJECT IDENTITY: graph-shaped tools reuse the
// artifacts exactly as long as getScan keeps returning the same scan object.
// Exported for tests.
export function getArtifacts(repo: string, opts: SessionScanOptions = {}, walked?: WalkResult, prepared?: RepoScan): IndexArtifacts {
  const scan = prepared ?? getScan(repo, opts, walked);
  const entry = sessionCaches.find((e) => e.scan === scan);
  if (entry) return (entry.arts ??= entry.loadArtifacts?.() ?? buildArtifactsFromScan(scan, opts));
  // Defensive fallback (getScan always leaves an entry holding `scan`).
  return buildArtifactsFromScan(scan, opts);
}

// Warm the grammars for the languages CURRENTLY present in a walk, re-derived on
// EVERY scan-needing call — never frozen on first touch. The server no longer
// warms every committed grammar at startup; most sessions touch one repo and a
// handful of languages, so each scan-needing tool warms the walk-derived set
// itself. It MUST re-derive per call because the session cache (getScan) is built
// to pick up mid-session file adds/edits/removes: a language whose first file
// appears only AFTER the initial scan-needing call must still get its grammar
// warmed, or that file falls to the regex tier and its symbols diverge from a
// cold build on the identical on-disk state — a byte-identity break. (A per-
// repo-path memo froze the grammar set at first touch and silently missed
// exactly this case.) ensureGrammars is idempotent and near-free once a grammar
// is loaded — it warms only newly-seen keys — so the sole repeated cost is the
// walk; the wasm for a given language loads at most once. Determinism: the walk's
// extension set is a superset of what scanRepo keeps (scope/include/exclude only
// filter further), so every extracted file has its grammar loaded; Language.load
// calls are independent, so warming fewer grammars cannot alter the parse of a
// loaded one.
//
// Against a walk the caller already has: callTool used to walk TWICE per
// scan-needing call: once here to derive the
// present languages, then again inside scanRepo. On a large repo that fixed cost
// dominated every response (the project's own benchmark shows find-symbol,
// references and file-overview all landing within a few ms of each other on a
// 20k-file monorepo — the signature of a per-call constant, not of the query).
// One walk now feeds both.
export async function warmGrammarsForWalk(walked: WalkResult): Promise<void> {
  await ensureGrammars(grammarKeysForExts(walked.files.map((f) => f.ext)));
}
