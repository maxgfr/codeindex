// Validate persisted extraction records once, at the JSON boundary. Both CLI
// indexing and session preload must reject the same corrupt cache; TypeScript
// assertions alone do not make a stat-matching record safe to reuse.
import { EXTRACTOR_VERSION, SCHEMA_VERSION } from "./types.js";
import type { FileRecord } from "./types.js";
import { grammarFile, grammarKeysForExts, RUNTIME_GRAMMAR_KEY, sameGrammarFile, type GrammarFile } from "./ast/loader.js";

export type PersistedCacheEntry = { hash: string; record: FileRecord; size?: number; mtimeMs?: number };
export type PersistedCacheMap = Map<string, PersistedCacheEntry>;

type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => v !== null && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === "string";
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const line = (v: unknown): v is number => count(v) && v > 0;
const strings = (v: unknown): boolean => Array.isArray(v) && v.every(string);
const sha = (v: unknown): v is string => string(v) && /^[a-f0-9]{40}$/.test(v);
const kinds = new Set(["code", "doc", "config", "asset", "other"]);
const symbolText = ["parent", "parentPath", "signature", "doc"];
const fileText = ["title", "summary", "pkg"];
const fileLists = ["idents", "importedNames", "terms"];

function optionalFields(v: ObjectValue, keys: string[], valid: (value: unknown) => boolean): boolean {
  return keys.every((key) => v[key] === undefined || valid(v[key]));
}

function symbol(v: unknown, rel: string): boolean {
  return object(v) && string(v.name) && string(v.kind) && v.file === rel && line(v.line) &&
    (v.endLine === undefined || (line(v.endLine) && v.endLine >= v.line)) &&
    typeof v.exported === "boolean" && string(v.lang) && optionalFields(v, symbolText, string);
}

function ref(v: unknown): boolean {
  return object(v) && (v.kind === "import" || v.kind === "doc-link") && string(v.spec) &&
    (v.soft === undefined || v.soft === true);
}

// What a C# name is written after starts with a name.
function within(v: unknown): boolean {
  return v === undefined || (string(v) && /^\w/.test(v));
}

function call(v: unknown): boolean {
  return object(v) && string(v.name) && line(v.line) && (v.receiver === undefined || string(v.receiver)) && (v.receiverIs === undefined || v.receiverIs === "new" || v.receiverIs === "value") && within(v.within);
}

function importAlias(v: unknown): boolean {
  return object(v) && string(v.local) && string(v.name) && (v.from === undefined || string(v.from));
}

function relation(v: unknown): boolean {
  return object(v) && (v.kind === "extends" || v.kind === "implements") &&
    string(v.from) && string(v.to) && line(v.line) && within(v.within);
}

function literal(v: unknown): boolean {
  return object(v) && (v.kind === "string" || v.kind === "number" || v.kind === "regex") &&
    string(v.value) && line(v.line);
}

function optionalArray(value: unknown, valid: (item: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.every(valid));
}

function record(v: unknown, rel: string): v is FileRecord {
  return object(v) && v.rel === rel && string(v.ext) && count(v.size) && count(v.lines) &&
    sha(v.hash) && string(v.kind) && kinds.has(v.kind) && string(v.lang) &&
    optionalFields(v, fileText, string) && optionalFields(v, fileLists, strings) &&
    strings(v.headings) && Array.isArray(v.symbols) && v.symbols.every((s) => symbol(s, rel)) &&
    Array.isArray(v.refs) && v.refs.every(ref) &&
    optionalArray(v.calls, call) && optionalArray(v.importAliases, importAlias) && optionalArray(v.relations, relation) && optionalArray(v.literals, literal) &&
    (v.truncated === undefined || v.truncated === true) && (v.callsCapped === undefined || v.callsCapped === true) &&
    (v.astFallback === undefined || v.astFallback === true) && (v.extractFailed === undefined || v.extractFailed === true) && (v.generated === undefined || v.generated === "minified" || v.generated === "bundle");
}

function entry(v: unknown, rel: string): v is PersistedCacheEntry {
  return object(v) && sha(v.hash) && record(v.record, rel) && v.hash === v.record.hash &&
    (v.size === undefined || (count(v.size) && v.size === v.record.size)) &&
    (v.mtimeMs === undefined || (typeof v.mtimeMs === "number" && Number.isFinite(v.mtimeMs)));
}

// An invalid entry invalidates the WHOLE cache, including any artifact fastpath.
// Do not repair records or silently drop bad fields: doing so could turn a
// corrupt cache into a contentUnchanged proof for unrelated graph/symbol bytes.
export function parseCacheEntries(value: unknown): PersistedCacheMap | undefined {
  if (!object(value) || value.schemaVersion !== SCHEMA_VERSION || value.extractorVersion !== EXTRACTOR_VERSION ||
      !object(value.files)) return undefined;
  const cache: PersistedCacheMap = new Map();
  for (const [rel, candidate] of Object.entries(value.files)) {
    if (rel.split("/").some((part) => part === "" || part === "." || part === "..") || !entry(candidate, rel)) {
      return undefined;
    }
    cache.set(rel, candidate);
  }
  return cache;
}

// cache.json as `index` writes it: its head on the first line, then one entry a
// line. Made and read back an entry at a time, never as ONE string: V8 holds
// none above 512 MB, and elasticsearch's 36,000 files need more, so `index`
// stopped there with "Invalid string length" and no run ever had a cache. It is
// plain JSON all the same, for the engines that read it whole.
const HEAD_END = '"files":{';
const PIECE = 1 << 24;
const COMMA = 44;

export function* cacheText(head: object, files: Iterable<[string, PersistedCacheEntry]>): Generator<string> {
  let piece = `${JSON.stringify(head).slice(0, -1)},${HEAD_END}`;
  let sep = "\n";
  for (const [rel, entry] of files) {
    piece += `${sep}${JSON.stringify(rel)}:${JSON.stringify(entry)}`;
    sep = ",\n";
    if (piece.length >= PIECE) {
      yield piece;
      piece = "";
    }
  }
  yield `${piece}\n}}\n`;
}

/** The value of a cache.json's bytes; throws where they are not JSON. */
export function parseCacheText(bytes: Buffer, piece = PIECE): unknown {
  const headEnd = bytes.indexOf(10);
  const head = headEnd === -1 ? "" : bytes.subarray(0, headEnd).toString("utf8");
  if (!head.endsWith(HEAD_END)) return JSON.parse(bytes.toString("utf8")) as unknown;
  const end = bytes.length - "\n}}\n".length;
  if (bytes.subarray(end).toString("utf8") !== "\n}}\n") throw new SyntaxError("cache.json: cut short");
  const value = JSON.parse(`${head}}}`) as ObjectValue;
  // No prototype: a file named `__proto__` is a key like any other.
  const files: ObjectValue = Object.create(null);
  // As many whole lines at a time as fit in a piece, or one that does not.
  for (let from = headEnd + 1; from < end; ) {
    let to = end;
    if (end - from > piece) {
      to = bytes.lastIndexOf(10, from + piece);
      if (to < from) to = bytes.indexOf(10, from);
      if (to > end) to = end;
    }
    const last = to === end;
    if (!last && bytes[to - 1] !== COMMA) throw new SyntaxError("cache.json: an entry follows the last one");
    const entries = JSON.parse(`{${bytes.subarray(from, last ? to : to - 1).toString("utf8")}}`) as ObjectValue;
    for (const rel of Object.keys(entries)) files[rel] = entries[rel];
    from = to + 1;
  }
  value.files = files;
  return value;
}

// How a persisted cache's CODE records were extracted: the part of their
// provenance that (schemaVersion, extractorVersion) does not capture. Those pin
// the extractor's code, not the configuration it ran under — and the same
// engine gives a code file different symbols, calls and relations at the AST
// tier than at the regex tier, and a different call list under another
// --max-calls. Neither shows in the (size, mtime) / content-hash freshness
// keys, so an index built with --no-ast, before a grammar was pulled, or with
// another --max-calls kept serving those records (and "unchanged — artifacts
// reused") until each file happened to be edited. Persisted as cache.json's
// additive `extraction` meta by `codeindex index`.
export interface ExtractionProfile {
  // Grammar keys whose code files were extracted at the AST tier, sorted.
  grammars: string[];
  // ScanOptions.maxCallsPerFile exactly as given; absent = the extractor
  // default. Not normalized on purpose: an explicit value equal to the default
  // costs one re-extraction, never a wrong record.
  maxCallsPerFile?: number;
  // Which build of each grammar in `grammars` parsed the records (see
  // GrammarFile). Absent in an index written before builds were recorded, and
  // then no AST-tier record is trusted: it is re-extracted once.
  grammarFiles?: Record<string, GrammarFile>;
}

// How the checks below ask whether a grammar is still the build an index
// recorded. Replaceable so they can be tested without wasm on disk.
export type SameGrammar = (key: string, stored: GrammarFile | undefined) => boolean;

// The profile a scan's records were extracted under. `ast` answers, per
// grammar key, whether this run extracted at the AST tier — grammarReady when
// the scan has already run, since extractAst gates on exactly that.
//
// `known` is the profile an index already holds. Passing it asks for the
// grammar builds too — the profile is about to be PERSISTED — and lets a build
// whose file has not changed be carried over instead of hashed again. A profile
// built only to be compared needs none: sameExtractionProfile reads the builds
// off the stored side.
export function extractionProfile(
  files: readonly Pick<FileRecord, "kind" | "ext">[],
  maxCallsPerFile: number | undefined,
  ast: (key: string) => boolean,
  known?: { profile: ExtractionProfile | undefined },
): ExtractionProfile {
  const grammars = grammarKeysForExts(files.filter((f) => f.kind === "code").map((f) => f.ext)).filter(ast);
  const profile: ExtractionProfile = maxCallsPerFile === undefined ? { grammars } : { grammars, maxCallsPerFile };
  if (!known) return profile;
  const grammarFiles: Record<string, GrammarFile> = {};
  // The runtime too, whenever any grammar parsed: it is half of every parse.
  for (const key of grammars.length ? [RUNTIME_GRAMMAR_KEY, ...grammars] : []) {
    const file = grammarFile(key, known.profile?.grammarFiles?.[key]);
    if (file) grammarFiles[key] = file;
  }
  return { ...profile, grammarFiles };
}

// Whether the index holding `a` was extracted the way `b` describes: the same
// call cap, the same grammars at the AST tier, each still the build `a` recorded.
export function sameExtractionProfile(a: ExtractionProfile | undefined, b: ExtractionProfile, same: SameGrammar = sameGrammarFile): boolean {
  return (
    a !== undefined &&
    a.maxCallsPerFile === b.maxCallsPerFile &&
    a.grammars.join(",") === b.grammars.join(",") &&
    (b.grammars.length ? [RUNTIME_GRAMMAR_KEY, ...b.grammars] : []).every((key) => same(key, a.grammarFiles?.[key]))
  );
}

// Whether `stored` records the grammar builds exactly as `current` read them —
// engine and stat keys included. When it does not, the index proves the same
// builds by hashing them on every run, and is worth writing again so the next
// run can take the stat shortcut instead. Not where they were read: two
// installs of one version (same bytes, same npm mtime) alternating on one
// index rewrote it on every switch.
export function sameGrammarStamps(stored: ExtractionProfile | undefined, current: ExtractionProfile): boolean {
  const a = stored?.grammarFiles ?? {};
  const b = current.grammarFiles ?? {};
  const keys = Object.keys(b);
  return (
    keys.length === Object.keys(a).length &&
    keys.every((k) => {
      const x = a[k];
      const y = b[k]!;
      return x !== undefined && x.sha1 === y.sha1 && x.size === y.size && x.mtimeMs === y.mtimeMs && x.engine === y.engine;
    })
  );
}

function parseGrammarFiles(value: unknown): Record<string, GrammarFile> | undefined {
  if (!object(value)) return undefined;
  const out: Record<string, GrammarFile> = {};
  for (const [key, file] of Object.entries(value)) {
    // One malformed entry is dropped, not the rest: its grammar then reads as
    // unrecorded and only its records are re-extracted.
    if (object(file) && sha(file.sha1) && count(file.size) && typeof file.mtimeMs === "number" && Number.isFinite(file.mtimeMs)) {
      out[key] = {
        sha1: file.sha1,
        size: file.size,
        mtimeMs: file.mtimeMs,
        ...(typeof file.at === "string" ? { at: file.at } : {}),
        ...(typeof file.engine === "string" ? { engine: file.engine } : {}),
      };
    }
  }
  return out;
}

// Lenient where the entries are strict: a malformed profile says nothing about
// any record, so it reads as absent and compatibleEntries drops the code
// entries — the per-file records it does not describe are never trusted.
export function parseExtractionProfile(value: unknown): ExtractionProfile | undefined {
  if (!object(value) || !Array.isArray(value.grammars) || !value.grammars.every(string)) return undefined;
  const calls = value.maxCallsPerFile;
  if (calls !== undefined && !(typeof calls === "number" && Number.isFinite(calls) && calls > 0)) return undefined;
  const grammars = [...(value.grammars as string[])];
  const grammarFiles = parseGrammarFiles(value.grammarFiles);
  return { grammars, ...(calls === undefined ? {} : { maxCallsPerFile: calls }), ...(grammarFiles ? { grammarFiles } : {}) };
}

// The persisted entries, those a scan extracting under `current` would not
// reproduce made to match nothing: no stat, and a hash no content has. Only
// code records depend on the profile, and only through their own grammar key,
// so those files are re-extracted like changed ones, everything else keeps its
// stat fastpath, and the scan's contentUnchanged (hence every artifact
// fastpath) fails as it must. They stay listed: the last TypeScript file once
// deleted, no TypeScript grammar is loaded, and dropping its entry hid the
// deletion — the index kept its symbols and read as fresh. A
// cache with no profile — written before it was recorded — proves nothing
// about any code record.
export function compatibleEntries(
  cache: PersistedCacheMap,
  stored: ExtractionProfile | undefined,
  current: { maxCallsPerFile?: number; ast: (key: string) => boolean; sameGrammar?: SameGrammar },
): PersistedCacheMap {
  const alike = extractedAlike(stored, current);
  const kept: PersistedCacheMap = new Map();
  for (const [rel, entry] of cache) {
    kept.set(rel, alike(entry.record.kind, entry.record.ext) ? entry : { hash: "", record: entry.record });
  }
  return kept;
}

// The per-file test behind compatibleEntries, on a file's (kind, ext) alone —
// what freshness.json keeps of a record (see freshness.ts).
export function extractedAlike(
  stored: ExtractionProfile | undefined,
  current: { maxCallsPerFile?: number; ast: (key: string) => boolean; sameGrammar?: SameGrammar },
): (kind: string, ext: string) => boolean {
  const astBefore = new Set(stored?.grammars);
  const callsMatch = stored !== undefined && stored.maxCallsPerFile === current.maxCallsPerFile;
  const same = current.sameGrammar ?? sameGrammarFile;
  // One verdict per grammar key, however many files ask: at the AST tier then
  // and now, and still the build the index recorded — or at the regex tier both
  // times, where no grammar is involved.
  const verdicts = new Map<string, boolean>();
  const alike = (key: string): boolean => {
    let verdict = verdicts.get(key);
    if (verdict === undefined) {
      const now = current.ast(key);
      verdict =
        astBefore.has(key) === now &&
        (!now || (same(key, stored?.grammarFiles?.[key]) && same(RUNTIME_GRAMMAR_KEY, stored?.grammarFiles?.[RUNTIME_GRAMMAR_KEY])));
      verdicts.set(key, verdict);
    }
    return verdict;
  };
  return (kind, ext) => {
    if (kind !== "code") return true;
    if (!callsMatch) return false;
    // Every grammar the extension can be parsed with: a .vue/.svelte/.astro
    // file has no grammar of its own but runs its scripts through the TS/JS
    // ones, and a .h may be read as C++. Checking only the extension's own key
    // reused their regex-tier records after the grammars loaded.
    return grammarKeysForExts([ext]).every(alike);
  };
}
