// Reusing a persisted `.codeindex/` index instead of rebuilding it.
//
// `codeindex index` writes graph.json + symbols.json + cache.json. This module
// reads them back, and it does so in two independent steps:
//
//   * cache.json seeds a scan, so every unchanged file takes scan.ts's stat
//     fastpath instead of a read + hash + extraction pass;
//   * when the freshness guard holds, graph.json/symbols.json are deserialized
//     straight in, so the whole downstream pipeline is skipped too.
//
// Both are pure optimizations. Seeded records come from scan.ts's own reuse
// paths, so they are value-identical to a cold scan's, and the guard is the
// SAME oracle the CLI's index fastpath uses to prove the on-disk artifacts equal
// a fresh build. Anything absent, stale, corrupt, or mismatched falls back to
// the cold path exactly — never a throw.
//
// This started life inside the MCP server, which was the only caller. The CLI's
// read commands (search, symbols, callers, graph, repomap, hotspots, deadcode,
// complexity, mermaid, rules) rebuilt from scratch on every invocation, so
// `codeindex search` cost a full tree-sitter pass over the repo every time it
// ran — 6.3s on a 7k-file repo with a fresh index sitting right next to it.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ENGINE_VERSION, EXTRACTOR_VERSION, SCHEMA_VERSION } from "./types.js";
import type { Graph, SymbolIndex } from "./types.js";
import {
  compatibleEntries,
  parseCacheEntries,
  parseCacheText,
  parseExtractionProfile,
  type ExtractionProfile,
  type PersistedCacheEntry,
  type PersistedCacheMap,
} from "./cache.js";
export type { ExtractionProfile, PersistedCacheEntry, PersistedCacheMap } from "./cache.js";
import { grammarReady, resolvableGrammarKeys } from "./ast/loader.js";
import { scanRepo, scanWalkOptions, type RepoScan, type ScanOptions } from "./scan.js";
import { scanRepoParallel } from "./pool.js";
import type { IndexArtifacts } from "./pipeline.js";
import { sha1 } from "./hash.js";
import { walk, type WalkResult } from "./walk.js";
import { classify } from "./classify.js";
import { linkTargetsHold, parseLinkTargets, type LinkTargets } from "./link-targets.js";

// The default index location, relative to the repo root.
export const INDEX_DIR = ".codeindex";

// ADDITIVE cache.json meta describing the artifacts a prior `index` run wrote
// (see engine-cli.ts's CacheMeta). Old caches lacking these keys simply never
// pass the guard below — their per-file records are still reused to seed the
// scan. Only the graph/symbols shas matter here; the embed sidecar has its own
// memoization path.
export interface PersistedMeta {
  engineVersion?: string;
  commit?: string;
  graphSha1?: string;
  symbolsSha1?: string;
  embed?: { embedVersion?: number; modelId?: string; sha1?: string };
  // How the code records were extracted (see compatibleEntries). Absent in
  // caches written before it was recorded, and then no code record is reused.
  extraction?: ExtractionProfile;
  // The answers graph.json was built on about files outside the index (see
  // link-targets.ts). Absent in an index written before they were recorded,
  // whose artifacts are then never reused.
  linkTargets?: LinkTargets;
}

// Where an index dir lives. RELATIVE to the repo by contract, but an absolute
// --index must be honoured as given: path.join does not reset on an absolute
// segment, so `join(repo, "/abs/idx")` probed <repo>/abs/idx, found nothing,
// and every read command silently paid a full cold build next to a fresh index.
export function indexDirPath(repo: string, indexDir: string = INDEX_DIR): string {
  return resolve(repo, indexDir);
}

export interface PreloadedSession {
  scan: RepoScan;
  cacheMap: PersistedCacheMap;
  arts?: IndexArtifacts;
  /** Async preload callers defer the large graph/symbol JSON read until needed. */
  loadArtifacts?: () => IndexArtifacts | undefined;
  /**
   * The same on-disk artifacts one at a time, for a caller that needs only one
   * of them (or only its bytes). Absent when the freshness guard fails.
   */
  artifacts?: PersistedArtifacts;
}

export type ArtifactName = "graph" | "symbols";

// graph.json/symbols.json as far as the freshness guard vouches for them, read
// one file at a time and only when asked.
//
// `loadArtifacts` reads, sha1s and JSON.parses BOTH files, which is what a
// command using both needs. `codeindex symbols` on typescript-go (55MB graph,
// 80MB symbols) paid for the graph it never used, then re-rendered a
// byte-identical symbols.json out of the parse: 8.3s, where streaming the
// verified bytes needs a read and a sha. Nothing is retained between calls, so
// a long-lived holder (the MCP session) keeps no 100MB buffer alive.
export interface PersistedArtifacts {
  // The artifact's on-disk bytes, when they are EXACTLY what rendering a fresh
  // build here prints (renderGraphJson / renderSymbolsJson): the guard proves
  // the build equal, and the sha proves these bytes are its render. undefined
  // otherwise, including a graph.json whose only difference is its commit stamp
  // (graph() restamps that one).
  bytes(name: ArtifactName): Buffer | undefined;
  graph(): Graph | undefined;
  symbols(): SymbolIndex | undefined;
}

// A scan re-expressed as the `ScanOptions.cache` shape (the exact map the CLI
// persists as cache.json): rel → (hash, record, size, mtimeMs), so the next
// scanRepo can take the stat fastpath / hash-match reuse paths against it.
export function toCacheMap(scan: RepoScan): PersistedCacheMap {
  const m: PersistedCacheMap = new Map();
  for (const f of scan.files) m.set(f.rel, { hash: f.hash, record: f, size: f.size, mtimeMs: scan.mtimes.get(f.rel) });
  return m;
}

// Whether a persisted scan needs grammars BEFORE its next extraction pass.
// Only code files reach tree-sitter. New/stat-changed code may need parsing;
// docs/config changes and deletions do not. fullHash removes the stat proof, so
// any present code file conservatively warms.
export function needsGrammarWarm(
  walked: WalkResult,
  cache: PersistedCacheMap,
  fullHash = false,
): boolean {
  const codeFiles = walked.files.filter((file) => classify(file.rel, file.ext) === "code");
  return (fullHash && codeFiles.length > 0) || codeFiles.some((file) => {
    const cached = cache.get(file.rel);
    return !cached || cached.size !== file.size || cached.mtimeMs !== file.mtimeMs;
  });
}

// Why a persisted index cannot seed a scan: no cache.json, one that cannot be
// read or parsed (or holds an invalid entry — see parseCacheEntries), or one
// written for another schema or extractor version.
export type UnusableIndex = "absent" | "unreadable" | "corrupt" | "schema" | "extractor";

// Read <indexDir>/cache.json into the (cacheMap, meta) the preload needs.
// Per-file records are reusable ONLY when (schemaVersion, extractorVersion)
// match this engine — the exact gate the CLI applies before trusting a cache —
// otherwise the whole cache is discarded (cold scan). Any read/parse failure (no
// index yet, unreadable, malformed) returns undefined: the cold path.
// `indexDir` is repo-relative, or absolute. The map is returned UNFILTERED:
// before seeding a scan with it, narrow it with compatibleEntries against
// meta.extraction, as preloadSession does.
// Git's "racily clean" rule. A file whose mtime is not older than the
// cache.json that recorded it may have been edited again within the same
// timestamp tick — on a filesystem with 1-2 s resolution (HFS+, FAT, some
// network mounts) or a coarse kernel clock — keeping its size and mtime, so
// the (size, mtime) match proves nothing: the file is hashed. Anything written
// before the index was is trusted as before, so a fresh clone costs nothing.
export function untrustedMtime(mtimeMs: number, cacheWrittenMs: number): boolean {
  return mtimeMs >= cacheWrittenMs;
}

export function readPersistedIndex(
  repo: string,
  indexDir: string = INDEX_DIR,
): { cacheMap: PersistedCacheMap; meta: PersistedMeta } | undefined {
  const read = inspectPersistedIndex(repo, indexDir);
  return "unusable" in read ? undefined : read;
}

// readPersistedIndex, saying WHY an index is unusable instead of only that it
// is: every one of these used to degrade to a silent cold build, and `status`
// reports which.
export function inspectPersistedIndex(
  repo: string,
  indexDir: string = INDEX_DIR,
): { cacheMap: PersistedCacheMap; meta: PersistedMeta } | { unusable: UnusableIndex } {
  let bytes: Buffer;
  let written: number;
  try {
    const path = join(indexDirPath(repo, indexDir), "cache.json");
    bytes = readFileSync(path);
    written = statSync(path).mtimeMs;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { unusable: code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unreadable" };
  }
  let parsed:
    | ({ schemaVersion?: number; extractorVersion?: number; files?: Record<string, PersistedCacheEntry>; linkTargets?: unknown } & Omit<PersistedMeta, "linkTargets">)
    | undefined;
  try {
    parsed = parseCacheText(bytes) as typeof parsed;
  } catch {
    return { unusable: "corrupt" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.schemaVersion !== "number") {
    return { unusable: "corrupt" };
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) return { unusable: "schema" };
  if (parsed.extractorVersion !== EXTRACTOR_VERSION) return { unusable: "extractor" };
  const cacheMap = parseCacheEntries(parsed);
  if (!cacheMap) return { unusable: "corrupt" };
  // A racily clean entry keeps its record and hash but loses its stat key, so
  // the scan reads and hashes that file instead of trusting it.
  for (const [rel, entry] of cacheMap) {
    if (entry.mtimeMs !== undefined && untrustedMtime(entry.mtimeMs, written)) {
      const { mtimeMs: _racy, ...rest } = entry;
      cacheMap.set(rel, rest);
    }
  }
  return {
    cacheMap,
    meta: {
      engineVersion: parsed.engineVersion,
      commit: parsed.commit,
      graphSha1: parsed.graphSha1,
      symbolsSha1: parsed.symbolsSha1,
      embed: parsed.embed,
      extraction: parseExtractionProfile(parsed.extraction),
      linkTargets: parseLinkTargets(parsed.linkTargets),
    },
  };
}

// One artifact's on-disk bytes in the index dir `dir`, or undefined when it is
// missing or they are not the bytes cache.json recorded (tampered, partial,
// rewritten since). sha over the raw bytes; sha1(string) hashes the same UTF-8
// bytes writeFileSync put on disk, so this equals the meta sha the CLI
// computed over the render.
export function verifiedBytes(dir: string, name: ArtifactName, sha: string | undefined): Buffer | undefined {
  if (sha === undefined) return undefined;
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(dir, `${name}.json`));
  } catch {
    return undefined; // a sha'd artifact went missing since cache.json — rebuild
  }
  return sha1(bytes) === sha ? bytes : undefined;
}

function parsed<T extends { schemaVersion: number }>(bytes: Buffer | undefined): T | undefined {
  if (!bytes) return undefined;
  try {
    const value = JSON.parse(bytes.toString("utf8")) as T;
    return value.schemaVersion === SCHEMA_VERSION ? value : undefined;
  } catch {
    // Unreachable once the sha matched (the bytes are valid JSON this engine
    // wrote), but the contract is "never throw" — degrade to a rebuild.
    return undefined;
  }
}

// graph.json as a build under `commit` would produce it. The commit stamp is
// the only part of either artifact that is not a function of the records, so
// a HEAD move over an identical tree (a commit of already-indexed edits, an
// amend, a checkout of the same tree) used to rebuild the whole pipeline — 4.5s
// on typescript-go — for one changed field. Rebuilt in buildGraph's key order
// rather than assigned, so a graph indexed outside git, which has no `commit`
// key, does not gain one at the end, where a fresh build would not put it.
function restamped(graph: Graph, commit: string | undefined): Graph {
  if (graph.commit === commit) return graph;
  const { schemaVersion, version, commit: _stale, ...rest } = graph;
  return { schemaVersion, version, commit, ...rest };
}

// The freshness guard, applied to a scan seeded from cache.json:
// contentUnchanged proves this scan's records are the ones that built the
// on-disk artifacts; linkTargets proves the same of the files no record
// describes; engineVersion pins the version stamp graph.json embeds;
// the sha checks prove the on-disk bytes ARE that build's output. All true ⇒
// symbols.json is byte-equal to a build run here, and graph.json is too once
// its commit stamp is brought to this scan's HEAD. Graph/SymbolIndex are pure
// JSON POJOs (no Map/Set/typed fields), so JSON.parse is a lossless round-trip
// — a schemaVersion assert is the only reconstruction needed. undefined when
// the guard fails; a missing/corrupt/partial artifact, or an unexpected
// schemaVersion, makes that artifact's reads undefined. NEVER throws (a
// corrupt artifact must degrade, not crash the caller). Only the scan's
// verdict is read, so a proof reached without a scan (freshness.ts) serves too.
export function persistedArtifacts(
  repo: string,
  scan: Pick<RepoScan, "contentUnchanged" | "commit">,
  meta: PersistedMeta,
  indexDir: string = INDEX_DIR,
): PersistedArtifacts | undefined {
  if (
    !scan.contentUnchanged ||
    meta.engineVersion !== ENGINE_VERSION ||
    meta.graphSha1 === undefined ||
    meta.symbolsSha1 === undefined ||
    !meta.linkTargets ||
    !linkTargetsHold(repo, meta.linkTargets)
  ) {
    return undefined;
  }
  const dir = indexDirPath(repo, indexDir);
  const sha = (name: ArtifactName): string | undefined => (name === "graph" ? meta.graphSha1 : meta.symbolsSha1);
  return {
    bytes: (name) =>
      name === "graph" && meta.commit !== scan.commit ? undefined : verifiedBytes(dir, name, sha(name)),
    graph: () => {
      const graph = parsed<Graph>(verifiedBytes(dir, "graph", meta.graphSha1));
      return graph && restamped(graph, scan.commit);
    },
    symbols: () => parsed<SymbolIndex>(verifiedBytes(dir, "symbols", meta.symbolsSha1)),
  };
}

// Both artifacts at once (see persistedArtifacts): value-equal to
// buildArtifactsFromScan(scan) run here, or undefined so the caller rebuilds.
export function preloadArtifacts(
  repo: string,
  scan: RepoScan,
  meta: PersistedMeta,
  indexDir: string = INDEX_DIR,
): IndexArtifacts | undefined {
  return bothArtifacts(scan, persistedArtifacts(repo, scan, meta, indexDir));
}

function bothArtifacts(scan: RepoScan, onDisk: PersistedArtifacts | undefined): IndexArtifacts | undefined {
  const graph = onDisk?.graph();
  const symbols = graph ? onDisk?.symbols() : undefined;
  return graph && symbols ? { scan, graph, symbols } : undefined;
}

// Artifacts taken from disk resolved no link in this process: the scan they are
// served with answers for the ones they were built on, so that a long-lived
// holder (the MCP session) knows when they stop standing.
function adoptLinkTargets(scan: RepoScan, meta: PersistedMeta): void {
  const answers = (scan.linkTargets ??= new Map());
  for (const [path, exists] of meta.linkTargets!) answers.set(path, exists);
}

// Seed a scan from cache.json and, when the guard holds, the artifacts from
// graph.json/symbols.json. undefined ⇒ no usable persisted index ⇒ the caller
// takes the cold path unchanged.
export function preloadSession(
  repo: string,
  opts: Omit<ScanOptions, "cache">,
  indexDir: string = INDEX_DIR,
): { scan: RepoScan; cacheMap: PersistedCacheMap; arts?: IndexArtifacts } | undefined {
  const persisted = readPersistedIndex(repo, indexDir);
  if (!persisted) return undefined;
  // Seed the scan from the persisted records — scan.ts's stat fastpath + exact
  // content-hash reuse make this value-identical to a cold scan, only cheaper,
  // and it computes the contentUnchanged the artifact guard reads. When the
  // on-disk content drifted from cache.json, changed files are re-read/extracted
  // here exactly as a cold scan would, so the scan stays correct and the guard
  // simply fails (arts undefined → rebuild on demand). A synchronous scan
  // extracts at whatever tier is loaded right now, so that is the tier a
  // reused record must have been extracted at.
  const cache = compatibleEntries(persisted.cacheMap, persisted.meta.extraction, {
    maxCallsPerFile: opts.maxCallsPerFile,
    ast: grammarReady,
  });
  const scan = scanRepo(repo, { ...opts, cache });
  const arts = preloadArtifacts(repo, scan, persisted.meta, indexDir);
  if (arts) adoptLinkTargets(scan, persisted.meta);
  return { scan, cacheMap: toCacheMap(scan), arts };
}

// Async variant for process boundaries that can defer grammar initialization.
// First inspect the persisted records and walk metadata. The common unchanged
// case loads no tree-sitter wasm; a new/stat-changed path warms BEFORE the one
// extraction pass, so changed files land at the AST tier without a provisional
// regex extraction followed by a second scan.
//
// The one extraction pass runs through scanRepoParallel: a persisted index
// whose code files drifted (a branch switch, a pull) used to re-extract every
// changed file on the main thread, so `--workers` / CODEINDEX_WORKERS silently
// meant nothing to a read command as soon as a `.codeindex/` existed. With a
// cache, the pool only ships the files the stat fastpath cannot serve, and
// scanRepo consumes the records exactly as the sequential loop would have
// built them (pool.ts) — an unchanged index still loads no wasm and spawns
// nothing.
//
// `opts.ast: false` declares a caller that extracts at the regex tier (its warm
// loads nothing, e.g. the CLI's --no-ast); by default the warm is expected to
// load every grammar resolvable on disk.
export async function preloadSessionLazy(
  repo: string,
  opts: Omit<ScanOptions, "cache"> & { workers?: number; ast?: boolean },
  warm: () => Promise<void>,
  indexDir: string = INDEX_DIR,
): Promise<PreloadedSession | undefined> {
  const persisted = readPersistedIndex(repo, indexDir);
  if (!persisted) return undefined;
  const { ast, workers, ...scanOpts } = opts;
  const walked = scanOpts.precomputedWalk ?? walk(repo, scanWalkOptions(repo, scanOpts));
  // Records extracted at another tier (or call cap) than this run would use
  // are discounted before anything else looks at the cache. Nothing is loaded
  // yet, so the tier is PREDICTED from what the warm would load; such an entry
  // then reads as a changed code file below, which is exactly what makes the
  // warm happen for it.
  const resolvable = ast === false ? new Set<string>() : resolvableGrammarKeys();
  const compatible = (tier: (key: string) => boolean): PersistedCacheMap =>
    compatibleEntries(persisted.cacheMap, persisted.meta.extraction, { maxCallsPerFile: scanOpts.maxCallsPerFile, ast: tier });
  let cache = compatible((key) => grammarReady(key) || resolvable.has(key));
  // Decide whether grammars are needed from metadata BEFORE extraction. The old
  // flow first extracted every changed code file without grammars, discovered
  // the scan was stale, then warmed and extracted those files again. A new or
  // stat-changed path may need AST work; deletions, scope-only differences and
  // an unchanged index do not. fullHash deliberately warms because equal stats
  // are no longer a freshness proof in that mode.
  const needsWarm = needsGrammarWarm(walked, cache, scanOpts.fullHash);
  if (needsWarm) {
    await warm();
    // Loaded now: filter again against the tier extraction will really use. It
    // differs from the prediction only for a wasm that is present but fails to
    // load, whose records the index built at the regex tier.
    cache = compatible(grammarReady);
  }
  const scan = await scanRepoParallel(repo, { ...scanOpts, workers, cache, precomputedWalk: walked });
  const onDisk = persistedArtifacts(repo, scan, persisted.meta, indexDir);
  if (onDisk) adoptLinkTargets(scan, persisted.meta);
  let artifactsTried = false;
  let artifacts: IndexArtifacts | undefined;
  return {
    scan,
    cacheMap: toCacheMap(scan),
    loadArtifacts: () => {
      if (!artifactsTried) {
        artifactsTried = true;
        artifacts = bothArtifacts(scan, onDisk);
      }
      return artifacts;
    },
    ...(onDisk ? { artifacts: onDisk } : {}),
  };
}
