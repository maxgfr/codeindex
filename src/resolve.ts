import { posix } from "node:path";
import { join } from "node:path";
import type { RepoScan } from "./scan.js";
import type { FileRecord } from "./types.js";
import { readText } from "./walk.js";
import { byStr } from "./sort.js";
import { linkTargetExists, type LinkTargets } from "./link-targets.js";

// Resolution outcome for a single ref. `external` ⇒ no edge (third-party,
// stdlib, URL, in-page anchor). `dangling` ⇒ an edge that points nowhere real
// (a local target that doesn't exist) — surfaced, never silently dropped.
export type Resolution =
  | { kind: "resolved"; target: string }
  | { kind: "external" }
  | { kind: "dangling"; reason: string };

interface TsPath {
  prefix: string; // text before a trailing "*", or the whole alias if exact
  star: boolean;
  targets: string[]; // path-relative-to-baseUrl, "*" preserved
}

// One tsconfig/jsconfig's alias scope. In a monorepo each package can declare its
// own baseUrl/paths, so we keep them per-config and resolve an import against the
// NEAREST enclosing config (deepest dir first) rather than a single root config.
interface TsConfigScope {
  dir: string; // the config's own directory (posix, "" = repo root) — scope test
  file: string; // tsconfig.json | jsconfig.json | tsconfig.base.json (root only)
  baseUrl: string; // repo-relative posix dir the `targets` resolve against
  // True only when the config (or its extends chain) DECLARES baseUrl: tsc then
  // also resolves a bare name (`components/Card`) against it. `paths` without
  // baseUrl (TS 4.1+) anchors the targets but gives bare names no such base.
  baseUrlSet: boolean;
  paths: TsPath[]; // tsc precedence order: exact aliases, then longest prefix
}

// One subpath of a package.json `exports` map, conditions already flattened into
// an ordered target list (source-ish conditions first, `types` last).
interface ExportEntry {
  key: string; // "." | "./utils" | "./features/*"
  star: boolean;
  targets: string[]; // pkg-dir-relative, "*" preserved in star entries
}

interface WorkspacePackage {
  name: string;
  dir: string; // posix dir of its package.json, "" for root
  exportEntries: ExportEntry[]; // empty when the package declares no `exports`
  mainCandidates: string[]; // source/main/module/types fields, priority order
  tsconfig?: string; // the `tsconfig` field — what `"extends": "<name>"` loads
}

// One package.json's scope for `#subpath` imports. Node resolves `#x` against
// the NEAREST package.json only (named or not), never a further-up one.
interface PackageScope {
  dir: string; // posix dir of the package.json, "" for root
  importEntries: ExportEntry[]; // its `imports` map; empty when it declares none
}

interface GoModule {
  module: string;
  dir: string; // posix dir of go.mod, "" for root
  replaces: { from: string; toDir: string }[]; // in-repo relative replaces only
}

interface RustCrate {
  name: string; // [lib].name, else [package].name, "-" mapped to "_" (the in-code identifier)
  dir: string; // posix dir of Cargo.toml, "" for root
  srcDir: string; // the dir of the [lib] path when one is set, else dir/src
  rootFile?: string; // the [lib] path, else src/lib.rs or src/main.rs, whichever exists
  // Renamed dependencies (`alias = { package = "x", … }`, directly or through
  // `[workspace.dependencies]`) onto an in-repo crate: in-code alias -> that
  // crate's dir. Code names a renamed crate by the alias, never by its own name.
  renames?: Map<string, string>;
  // Edition 2015 (cargo's default when `edition` is absent): a `use` path is
  // crate-relative there, where 2018+ reads it from the current module.
  edition2015?: boolean;
}

// The index a JVM import resolves against, one for .java, .kt and .scala
// together so a Kotlin file importing a Java class (or the reverse) links.
// Every lookup is one Map read, where probing each source root per import cost
// a Maven repo with hundreds of roots ~0.5ms a spec (and `java.util.List`
// probes them all before going external).
interface JvmIndex {
  // Fully-qualified name -> the file declaring it. A .java file answers by its
  // path under a source root (the shortest root wins, as the root order always
  // did). A Kotlin/Scala file need not sit in a dir matching its package, so
  // it answers by its `package` plus each top-level declaration, then plus its
  // own stem (and Kotlin's `<Stem>Kt` file facade, the class Java sees), where
  // no .java file or declaration claimed the name.
  types: Map<string, string>;
  // Package -> its representative file, for wildcard imports: the first .java
  // file of the package dir under the shortest root holding one, else the
  // byStr-first Kotlin/Scala file declaring the package.
  packages: Map<string, string>;
  // Scala file -> its package: Scala resolves an import relative to the
  // enclosing packages when the absolute name finds nothing.
  scalaPkg: Map<string, string>;
}

export interface ResolveContext {
  fileSet: Set<string>;
  dirSet: Set<string>; // every directory that has any file beneath it
  filesByDir: Map<string, string[]>; // dir (posix, "" for root) -> rel files
  tsConfigs: TsConfigScope[]; // nearest-enclosing first (deepest dir wins)
  goModules: GoModule[]; // every in-repo go.mod, deepest dir first
  rustCrates: RustCrate[]; // every in-repo Cargo.toml [package], deepest dir first
  javaRoots: string[]; // dirs that java package paths resolve against
  pyRoots: string[]; // python import roots (sys.path entries), shortest first ("" allowed)
  workspacePackages: WorkspacePackage[]; // monorepo pkg name -> its dir + entry points
  packageScopes: PackageScope[]; // every package.json with its `imports` map, deepest dir first
  cIncludeRoots: string[]; // dirs a C/C++ `#include "x"` resolves against (besides the file's dir)
  rubyLibRoots: string[]; // dirs a Ruby bare `require` resolves against
  phpPsr4: { prefix: string; dir: string }[]; // composer PSR-4 namespace prefix -> dir, longest first
  csharpNamespaces: Map<string, string[]>; // C# namespace -> files declaring it (sorted)
  // Both indexes below are derived from the fields above, and built on first
  // use when absent, so a hand-built context still resolves (its JVM index
  // then Java-only: Kotlin/Scala need the scan's packages and symbols).
  jvm?: JvmIndex;
  // Every dotted prefix of a C# namespace -> the byStr-first file of any
  // namespace at or under it: `using System;` is one lookup, not a scan.
  csharpPrefix?: Map<string, string>;
  // Full name of a C# type -> the byStr-first file declaring it, for the
  // `using static A.B.Type;` that names no namespace. Optional like the rest.
  csharpTypes?: Map<string, string>;
  // Optional for the same reason; absent, those imports resolve as external.
  dartPackages?: Map<string, string>; // pubspec.yaml `name` -> its dir
  luaRoots?: string[]; // dirs a Lua `require("a.b")` resolves against, shortest first
  // Dirs holding a svelte.config.*, deepest first: SvelteKit projects, whose
  // `$lib` alias is their src/lib and whose `./$types` modules are generated.
  svelteKitRoots?: string[];
  // The repository on disk, for a doc link to a file the index does not hold
  // (an image, a binary): absent in a hand-built context.
  root?: string;
  linkTargets?: LinkTargets; // the scan's record of what the disk answered there
  outputs?: ReadonlySet<string>; // see RepoScan.outputs
  elixirModules?: Map<string, string>; // defmodule name -> the byStr-first file declaring it
  warnings: string[]; // build-time config issues (e.g. an unparseable tsconfig)
  // Memo of JS/TS resolutions keyed by "<importing dir>\0<spec>" — resolveJs is
  // a pure function of those two (its tsconfig scope, workspace and probe
  // logic only ever look at the importer's DIRECTORY), and a package's files
  // import the same handful of specifiers over and over. Each hit skips ~20
  // normalize+probe rounds. Optional so a hand-built context still works.
  jsMemo?: Map<string, Resolution>;
  // The same memo for Python, same key: resolvePython also only reads the
  // importer's directory (relative base, enclosing roots).
  pyMemo?: Map<string, Resolution>;
  // Absolute Python imports no root holds. Every root is probed whoever asks,
  // so a miss is one for the whole repo; a hit depends on the importer's roots.
  pyMisses?: Set<string>;
  // Go: the module enclosing an importing dir (null: none), and the resolution
  // of an import path per such module, the only thing it depends on besides.
  goHomeMemo?: Map<string, GoModule | null>;
  goMemo?: Map<string, Resolution>;
  // C/C++: the file an include spec reaches through cIncludeRoots (null: none),
  // keyed by spec — that probe never looks at the including file.
  cRootMemo?: Map<string, string | null>;
  // The same for a Ruby bare `require` through rubyLibRoots, and for a PHP
  // namespace through composer's PSR-4 map: neither looks at the requiring file.
  rubyRootMemo?: Map<string, string | null>;
  phpPsr4Memo?: Map<string, string | null>;
  // Per-directory sorted file lists by extension ("<ext>\0<dir>"), for the
  // Go-package "first file in the directory" rule.
  dirFilesMemo?: Map<string, string[]>;
}

// Files of `dir` ending in `ext`, sorted — computed once per (ext, dir).
function filesInDir(ctx: ResolveContext, dir: string, ext: string): string[] {
  const memo = (ctx.dirFilesMemo ??= new Map());
  const key = ext + "\0" + dir;
  let list = memo.get(key);
  if (!list) memo.set(key, (list = (ctx.filesByDir.get(dir) ?? []).filter((f) => f.endsWith(ext)).sort()));
  return list;
}

// Extensions walk() skips (images, fonts, media, maps). An import of one of these
// is a real asset dependency handled by a bundler — NOT a broken code edge — so
// it resolves as `external`, never dangling.
const ASSET_EXT = new Set([
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns", ".pdf",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".avi", ".webm",
  ".wav", ".flac", ".ogg", ".map",
]);

// Extensionless-import probe order. `.ts` before `.tsx` is deliberate (it
// mirrors tsc's own resolution order, and pinned output bytes depend on it) —
// when both `x.ts` and `x.tsx` exist, the plain `.ts` module wins; do NOT
// reorder. The SFC/HTML candidates (.vue/.svelte/.astro/.html/.htm) sit AFTER
// every JS-family extension so they only match when no JS/TS source does —
// appending keeps every pre-existing resolution byte-identical.
const JS_EXT_PROBES = [
  "", ".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".vue", ".svelte", ".astro", ".html", ".htm",
];
// `index.d.ts` last, for the same reason: beside an `index.js` the directory
// keeps resolving to the module that runs.
const JS_INDEX = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs", "index.d.ts"];
const JS_TS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
// SFC/HTML importers: a .vue/.svelte/.astro/.html/.htm file's <script> block
// carries ordinary ES imports, so those files resolve through the JS-family
// path exactly like a .tsx file — not through the external/dangling fallback.
const SFC_HTML = new Set([".vue", ".svelte", ".astro", ".html", ".htm"]);
const PY = new Set([".py", ".pyi"]);
const C_CPP = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"]);
const KOTLIN = new Set([".kt", ".kts"]);
const SCALA = new Set([".scala", ".sc"]);
const JVM_OTHER = new Set([...KOTLIN, ...SCALA]); // the JVM languages besides Java
const SHELL = new Set([".sh", ".bash", ".zsh", ".ksh", ".fish"]);

// Directory names that hold build output. An exports-map target under one of
// these usually has its source under `src/` (or at the package root) instead.
const BUILD_DIRS = new Set(["dist", "build", "lib", "out", "output", "esm", "cjs", "umd"]);

// "./dist/esm/index.js" → ["src/esm/index.js", "esm/index.js", "src/index.js",
// "index.js"] — peel leading build dirs one at a time, trying both a `src/`
// substitute and a plain drop at each step.
export function distToSrcCandidates(target: string): string[] {
  const segs = norm(target).split("/").filter((s) => s !== ".");
  const out: string[] = [];
  let i = 0;
  while (i < segs.length - 1 && BUILD_DIRS.has(segs[i]!)) {
    i++;
    const rest = segs.slice(i).join("/");
    out.push("src/" + rest, rest);
  }
  return out;
}

function norm(p: string): string {
  // posix.normalize keeps ".." that escape the root as a leading "../"; callers
  // treat an escaping path as unresolved.
  return posix.normalize(p).replace(/\/$/, "");
}

function firstThat(fileSet: Set<string>, candidates: string[]): string | undefined {
  for (const c of candidates) {
    const n = norm(c);
    if (fileSet.has(n)) return n;
  }
  return undefined;
}

function byLen(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export function tolerantJsonParse(text: string): unknown {
  // tsconfig.json is JSONC: strip // and /* */ comments and trailing commas. This
  // MUST be string-aware — tsconfig glob values like "**/*.ts" or
  // "./src/styled-system/*" contain `/*`, `*/` and `//` that a naive regex
  // stripper mistakes for comment delimiters and shreds the document (a real
  // failure on Next.js tsconfigs that mix a `…/*` path alias with `**/*.ts`
  // includes). So scan char-by-char and only strip comments OUTSIDE strings.
  let stripped = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      stripped += c;
      if (c === "\\") stripped += text[++i] ?? ""; // keep the escaped char verbatim
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      stripped += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      stripped += "\n"; // preserve line structure
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++; // skip the closing '/'
    } else {
      stripped += c;
    }
  }
  // Drop trailing commas (a `,` right before a `}` or `]`) — also string-aware,
  // so a path glob value that literally contains `,}` or `,]` is left intact.
  let out = "";
  inStr = false;
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += stripped[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < stripped.length && (stripped[j] === " " || stripped[j] === "\t" || stripped[j] === "\n" || stripped[j] === "\r")) j++;
      if (stripped[j] === "}" || stripped[j] === "]") continue; // trailing comma → drop
    }
    out += c;
  }
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

// A manifest is an object: `null`, `[]` or a bare string is as unusable as text
// that does not parse, and reading a field of `null` stopped the whole index.
function parseManifest(text: string): unknown {
  const value = tolerantJsonParse(text);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

// Resolve a tsconfig `extends` target to an in-repo config path, or undefined for
// a package specifier (a node_modules base we don't index) or a missing file.
// A bare non-relative target ("base.json", written without the "./" prefix —
// tsc accepts it) is probed relative to the config's own directory too; only
// when no such file exists is it treated as a package base, so a true package
// extends like "@tsconfig/node18" stays external.
//
// A package base can still be IN the repo: Turborepo's layout is a
// `packages/typescript-config` workspace named `@repo/typescript-config` that
// apps extend as "@repo/typescript-config/base.json". tsc resolves that like a
// module, so we do too against the workspace packages: `<name>` loads the
// package's `tsconfig` field or its tsconfig.json, `<name>/<sub>` loads
// <sub>(.json) or <sub>/tsconfig.json inside it.
function resolveExtends(
  fileSet: Set<string>,
  fromDir: string,
  ext: string,
  packages: WorkspacePackage[],
): string | undefined {
  const base = norm(posix.join(fromDir, ext));
  const cands = ext.endsWith(".json") ? [base] : [base + ".json", posix.join(base, "tsconfig.json")];
  for (const c of cands) if (fileSet.has(c)) return c;
  if (ext.startsWith(".") || ext.startsWith("/")) return undefined;
  for (const pkg of packages) {
    let pkgCands: string[];
    if (ext === pkg.name) {
      pkgCands = [...(pkg.tsconfig ? [pkg.tsconfig] : []), "tsconfig.json"];
    } else if (ext.startsWith(pkg.name + "/")) {
      const sub = ext.slice(pkg.name.length + 1);
      pkgCands = sub.endsWith(".json") ? [sub] : [sub + ".json", posix.join(sub, "tsconfig.json")];
    } else continue;
    for (const c of pkgCands) {
      const p = norm(posix.join(pkg.dir, c));
      if (!p.startsWith("..") && fileSet.has(p)) return p;
    }
    return undefined; // the longest matching package name owns the specifier
  }
  return undefined;
}

interface TsEffective {
  baseUrl?: string; // as written, relative to baseUrlDir (a `${configDir}` prefix kept verbatim)
  baseUrlDir: string; // dir of the config that DECLARED baseUrl
  paths?: Record<string, string[]>; // targets as written, `${configDir}` kept verbatim
  pathsDir: string; // dir of the config that DECLARED paths
}

// The TS 5.5 `${configDir}` template: a path starting with it is relative to
// the config being COMPILED — the leaf that extends a shared base — not to the
// base that wrote it. That is its whole point: one shared base serving many
// projects. So it is carried verbatim through the extends fold and substituted
// per leaf.
const CONFIG_DIR = "${configDir}";

// Read a tsconfig/jsconfig and fold in its `extends` chain (in-repo bases only:
// relative files or workspace packages), child overriding base — so a monorepo
// package whose baseUrl/paths live in a shared base (the dominant
// Nx/Turborepo/lerna layout) still contributes its aliases. baseUrl and paths
// are each tracked with the dir of the config that DECLARED them (TS resolves
// them relative to that file, `${configDir}` aside). Cycles are broken via
// `seen`, the chain of configs being read — not every config read so far: in
// a diamond (`extends: ["./a", "./b"]`, both extending ./base) the second
// visit of base is no cycle, and returning nothing there kept a's paths where
// tsc lets b's inherited ones win. A missing relative base is surfaced as a
// warning.
//
// `known` keeps what each config comes to, so a base shared by many is read
// once: a chain of ten, each extending the next twice, was read 512 times. A
// result a cycle cut short depends on where the chain began, and is not kept.
function readTsConfig(
  root: string,
  fileSet: Set<string>,
  rel: string,
  warnings: string[],
  seen: Set<string>,
  packages: WorkspacePackage[],
  known: { configs: Map<string, TsEffective | undefined>; cuts: number },
): TsEffective | undefined {
  if (known.configs.has(rel)) return known.configs.get(rel);
  if (seen.has(rel)) {
    known.cuts++;
    return undefined;
  }
  seen.add(rel);
  const cuts = known.cuts;
  try {
    const eff = readTsConfigOnce(root, fileSet, rel, warnings, seen, packages, known);
    if (known.cuts === cuts) known.configs.set(rel, eff);
    return eff;
  } finally {
    seen.delete(rel);
  }
}

function readTsConfigOnce(
  root: string,
  fileSet: Set<string>,
  rel: string,
  warnings: string[],
  seen: Set<string>,
  packages: WorkspacePackage[],
  known: { configs: Map<string, TsEffective | undefined>; cuts: number },
): TsEffective | undefined {
  const cfg = parseManifest(readText(join(root, rel))) as
    | { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }; extends?: string | string[] }
    | undefined;
  if (cfg === undefined) {
    warnings.push(`unparseable ${rel} — its path aliases were ignored`);
    return undefined;
  }
  const dir = rel.includes("/") ? posix.dirname(rel) : "";
  const eff: TsEffective = { baseUrlDir: "", pathsDir: "" };
  const exts = cfg.extends === undefined ? [] : Array.isArray(cfg.extends) ? cfg.extends : [cfg.extends];
  for (const ext of exts) {
    if (typeof ext !== "string") continue;
    const baseRel = resolveExtends(fileSet, dir, ext, packages);
    if (!baseRel) {
      if (/^\.\.?\//.test(ext)) warnings.push(`${rel} extends "${ext}" which is missing — its path aliases were ignored`);
      continue; // bare specifiers (node_modules tooling bases) carry no repo paths
    }
    const inherited = readTsConfig(root, fileSet, baseRel, warnings, seen, packages, known);
    if (inherited?.baseUrl !== undefined) {
      eff.baseUrl = inherited.baseUrl;
      eff.baseUrlDir = inherited.baseUrlDir;
    }
    if (inherited?.paths) {
      eff.paths = inherited.paths;
      eff.pathsDir = inherited.pathsDir;
    }
  }
  const co = cfg.compilerOptions;
  if (typeof co?.baseUrl === "string") {
    eff.baseUrl = co.baseUrl;
    eff.baseUrlDir = dir;
  }
  if (co?.paths) {
    eff.paths = co.paths;
    eff.pathsDir = dir;
  }
  return eff;
}

// Conditions ordered by how likely they are to point at committed source rather
// than build output. `types` goes dead last: a stray .d.ts is a worse node than
// any runtime entry. Unknown conditions (browser, deno, …) sit in between.
const CONDITION_PRIORITY = ["source", "ts", "import", "module", "require", "node", "default"];
const MAX_EXPORT_TARGETS = 8; // cap leaves per subpath — exports maps can be deep

function conditionRank(key: string): number {
  const i = CONDITION_PRIORITY.indexOf(key);
  if (i !== -1) return i;
  return key === "types" ? CONDITION_PRIORITY.length + 1 : CONDITION_PRIORITY.length;
}

// Flatten one subpath's value (string | array | nested conditions object) into an
// ordered candidate list. We collect EVERY string leaf rather than picking one
// condition: an indexer wants "the first candidate that exists in the repo", not
// Node's single runtime answer.
function flattenExportTargets(value: unknown, out: string[]): void {
  if (out.length >= MAX_EXPORT_TARGETS) return;
  if (typeof value === "string") {
    if (!out.includes(value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) flattenExportTargets(v, out);
  } else if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort((a, b) => conditionRank(a) - conditionRank(b) || (a < b ? -1 : a > b ? 1 : 0));
    for (const k of keys) flattenExportTargets((value as Record<string, unknown>)[k], out);
  }
}

// Node's precedence (PATTERN_KEY_COMPARE): exact keys, then the pattern with
// the most before its `*`, then the longest.
function byPrecedence(a: ExportEntry, b: ExportEntry): number {
  return Number(a.star) - Number(b.star) || b.key.indexOf("*") - a.key.indexOf("*") || b.key.length - a.key.length || byStr(a.key, b.key);
}

// Parse a package.json `exports` field into ordered entries (byPrecedence).
function parseExportEntries(exportsField: unknown): ExportEntry[] {
  if (exportsField === undefined || exportsField === null) return [];
  const entries: ExportEntry[] = [];
  const push = (key: string, value: unknown) => {
    const targets: string[] = [];
    flattenExportTargets(value, targets);
    if (targets.length) entries.push({ key, star: key.includes("*"), targets });
  };
  if (typeof exportsField === "string" || Array.isArray(exportsField)) {
    push(".", exportsField);
  } else if (typeof exportsField === "object") {
    const keys = Object.keys(exportsField);
    if (keys.every((k) => k === "." || k.startsWith("./"))) {
      for (const k of keys) push(k, (exportsField as Record<string, unknown>)[k]);
    } else {
      // A bare conditions object ({"import": …, "require": …}) describes ".".
      push(".", exportsField);
    }
  }
  entries.sort(byPrecedence);
  return entries;
}

// Parse a package.json `imports` field (`"#internal/*": "./src/lib/*.ts"`) into
// the same ordered entries as `exports` — same value grammar, same precedence;
// only the keys differ (`#…` instead of `./…`).
function parseImportEntries(importsField: unknown): ExportEntry[] {
  if (importsField === null || typeof importsField !== "object" || Array.isArray(importsField)) return [];
  const entries: ExportEntry[] = [];
  for (const [key, value] of Object.entries(importsField)) {
    if (!key.startsWith("#")) continue;
    const targets: string[] = [];
    flattenExportTargets(value, targets);
    if (targets.length) entries.push({ key, star: key.includes("*"), targets });
  }
  entries.sort(byPrecedence);
  return entries;
}

// The targets of the first entry matching `key` (entries are already in
// precedence order), with a wildcard entry's `*` filled in; undefined when no
// entry matches. Shared by `exports` subpaths and `imports` specifiers.
function matchEntryTargets(entries: ExportEntry[], key: string): string[] | undefined {
  for (const entry of entries) {
    if (!entry.star) {
      if (entry.key === key) return entry.targets;
      continue;
    }
    const starAt = entry.key.indexOf("*");
    const pre = entry.key.slice(0, starAt);
    const post = entry.key.slice(starAt + 1);
    if (!key.startsWith(pre) || !key.endsWith(post) || key.length < pre.length + post.length) continue;
    const fill = key.slice(pre.length, key.length - post.length);
    // A function, never a replacement string: `$&`, `$'` or `$$` in the
    // specifier are characters of a path, not substitution patterns.
    return entry.targets.map((t) => t.replace(/\*/g, () => fill));
  }
  return undefined;
}

// Parse a go.mod's `replace` directives (single-line and block form), keeping
// only relative targets that stay inside the repo — those are the directives
// that rewire one in-repo module onto another's source tree.
function parseGoReplaces(text: string, modDir: string): { from: string; toDir: string }[] {
  const out: { from: string; toDir: string }[] = [];
  const addLine = (line: string) => {
    const m = /^\s*([^\s=]+)(?:\s+v\S+)?\s*=>\s*(\S+)(?:\s+v\S+)?\s*$/.exec(line);
    if (!m) return;
    const target = m[2]!;
    if (!/^\.\.?\//.test(target)) return; // a module-path replacement, not a local dir
    const toDir = norm(posix.join(modDir, target));
    if (toDir.startsWith("..")) return; // escapes the repo — nothing to link to
    out.push({ from: m[1]!, toDir });
  };
  for (const m of text.matchAll(/^[ \t]*replace[ \t]+([^(\r\n][^\r\n]*)$/gm)) addLine(m[1]!);
  for (const b of text.matchAll(/^[ \t]*replace[ \t]*\(([\s\S]*?)\)/gm)) {
    for (const line of b[1]!.split(/\r?\n/)) addLine(line);
  }
  return out;
}

interface CargoDep {
  package?: string; // the real package name when the key is a rename
  path?: string;
  workspace?: boolean; // `x.workspace = true`: the entry lives in [workspace.dependencies]
}

interface CargoManifest {
  dir: string;
  packageName?: string;
  libName?: string;
  libPath?: string;
  edition?: string; // as written; "workspace" when inherited, undefined when absent
  deps: Map<string, CargoDep>; // every [*dependencies] table, keyed by the name as written
  workspaceDeps?: Map<string, CargoDep>; // set when the manifest has a [workspace]
}

// The few Cargo.toml facts resolution needs, read line by line: `[section]`
// headers and their `key = value` lines, values read as a quoted string,
// `true`, or a one-line inline table. Not a TOML parser — a multi-line value
// is skipped, and nothing here needs one.
function parseCargoManifest(text: string, dir: string): CargoManifest {
  const out: CargoManifest = { dir, deps: new Map() };
  const str = (v: string): string | undefined => {
    const m = /^(?:"([^"]*)"|'([^']*)')$/.exec(v);
    return m ? (m[1] ?? m[2]) : undefined;
  };
  const entry = (table: Map<string, CargoDep>, name: string): CargoDep => {
    let d = table.get(name);
    if (!d) table.set(name, (d = {}));
    return d;
  };
  // One `key = value` of a dependency, whichever TOML shape carried it.
  const setDep = (dep: CargoDep, key: string, value: string): void => {
    if (key === "package" || key === "path") dep[key] = str(value) ?? dep[key];
    else if (key === "workspace") dep.workspace = value === "true";
  };
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    // Drop a trailing comment, keeping a `#` inside a quoted string.
    const line = raw.replace(/^((?:[^"'#]|"[^"]*"|'[^']*')*)#.*$/, "$1").trim();
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      section = header[1]!.replace(/["'\s]/g, "");
      if (section === "workspace" || section.startsWith("workspace.")) out.workspaceDeps ??= new Map();
      continue;
    }
    const kv = /^([\w.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const value = kv[2]!;
    if (section === "package") {
      if (key === "name") out.packageName = str(value) ?? out.packageName;
      else if (key === "edition") out.edition = str(value) ?? (/workspace\s*=\s*true/.test(value) ? "workspace" : undefined);
      else if (key === "edition.workspace") out.edition = "workspace";
      continue;
    }
    if (section === "lib") {
      if (key === "name") out.libName = str(value) ?? out.libName;
      else if (key === "path") out.libPath = str(value) ?? out.libPath;
      continue;
    }
    // [dependencies], [dev-dependencies], [build-dependencies], their
    // [target.'cfg(…)'.*] forms and [workspace.dependencies]; a `.x` suffix
    // is the `[dependencies.x]` table form of one entry.
    const deps = /^(?:(workspace)\.|target\..+\.)?(?:dev-|build-)?dependencies(?:\.(.+))?$/.exec(section);
    if (!deps) continue;
    const table = deps[1] ? out.workspaceDeps! : out.deps;
    if (deps[2]) {
      setDep(entry(table, deps[2]), key, value);
      continue;
    }
    const dot = /^([\w-]+)\.(package|path|workspace)$/.exec(key);
    if (dot) setDep(entry(table, dot[1]!), dot[2]!, value);
    else if (value.startsWith("{")) {
      const dep = entry(table, key);
      for (const m of value.matchAll(/\b(package|path|workspace)\s*=\s*("[^"]*"|'[^']*'|true|false)/g)) {
        setDep(dep, m[1]!, m[2]!);
      }
    }
  }
  return out;
}

// Every Cargo.toml with a [package] as a crate, each with the renamed
// dependencies it can name. Deepest dir first so the crate enclosing an
// importing file is found by a simple scan.
function buildRustCrates(root: string, fileSet: Set<string>): RustCrate[] {
  const manifests: CargoManifest[] = [];
  const rels = [...fileSet].filter((rel) => rel === "Cargo.toml" || rel.endsWith("/Cargo.toml"));
  for (const rel of rels.sort(byStr)) {
    manifests.push(parseCargoManifest(readText(join(root, rel)), rel.includes("/") ? posix.dirname(rel) : ""));
  }
  // A virtual workspace manifest has no crate of its own.
  const packages = manifests.filter((m) => m.packageName !== undefined);
  const byDir = new Map(packages.map((m) => [m.dir, m]));
  const within = (dir: string, anc: string): boolean => !anc || dir === anc || dir.startsWith(anc + "/");
  const crates: RustCrate[] = [];
  for (const m of packages) {
    const defaultSrc = norm(posix.join(m.dir, "src")).replace(/^\.$/, "");
    const libPath = m.libPath ? norm(posix.join(m.dir, m.libPath)) : undefined;
    const lib = libPath && !libPath.startsWith("..") && fileSet.has(libPath) ? libPath : undefined;
    const srcDir = lib ? (lib.includes("/") ? posix.dirname(lib) : "") : defaultSrc;
    const rootFile = lib ?? firstThat(fileSet, [posix.join(defaultSrc, "lib.rs"), posix.join(defaultSrc, "main.rs")]);
    // The workspace this crate inherits `{ workspace = true }` entries from:
    // the nearest manifest at or above it declaring [workspace].
    const ws = manifests
      .filter((w) => w.workspaceDeps && within(m.dir, w.dir))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
    const renames = new Map<string, string>();
    for (const [alias, dep] of [...m.deps].sort((a, b) => byStr(a[0], b[0]))) {
      const src = dep.workspace ? ws?.workspaceDeps?.get(alias) : dep;
      if (!src?.package) continue; // not a rename: code uses the crate's own name
      const base = dep.workspace ? ws!.dir : m.dir;
      const target = src.path
        ? byDir.get(norm(posix.join(base, src.path)).replace(/^\.$/, ""))
        : packages.find((p) => p.packageName === src.package);
      if (target) renames.set(alias.replace(/-/g, "_"), target.dir);
    }
    crates.push({
      name: (m.libName ?? m.packageName!).replace(/-/g, "_"),
      dir: m.dir,
      srcDir,
      rootFile,
      ...(renames.size ? { renames } : {}),
      // An inherited edition (`edition.workspace = true`) is 2021+: workspace
      // inheritance itself only arrived with Rust 1.64.
      ...(m.edition === undefined || m.edition === "2015" ? { edition2015: true } : {}),
    });
  }
  return crates.sort((a, b) => b.dir.length - a.dir.length || (a.dir < b.dir ? -1 : 1));
}

// Build the repo-wide context resolution needs: the file set, a dir→files index,
// tsconfig path aliases, the go module paths, and python roots. Read once.
export function buildResolveContext(scan: RepoScan): ResolveContext {
  const fileSet = new Set(scan.files.map((f) => f.rel));
  const filesByDir = new Map<string, string[]>();
  const dirSet = new Set<string>();
  for (const f of scan.files) {
    const dir = f.rel.includes("/") ? posix.dirname(f.rel) : "";
    let list = filesByDir.get(dir);
    if (!list) filesByDir.set(dir, (list = []));
    list.push(f.rel);
    // Record every ancestor directory so a doc link to a real folder (even one
    // with no README) isn't mistaken for a broken link.
    let d = dir;
    while (d) {
      if (dirSet.has(d)) break;
      dirSet.add(d);
      d = d.includes("/") ? posix.dirname(d) : "";
    }
  }

  // Workspace packages: map each in-repo package.json `name` to its directory so
  // bare cross-package imports (`@scope/pkg`) resolve to in-repo source, not
  // "external". Longest name first so `@scope/a-b` wins over `@scope/a`. Also
  // keep its `exports` map and main-ish fields — modern monorepo packages route
  // subpath imports (`@scope/pkg/utils`) through `exports`, and probing those
  // declared entry points beats guessing `src/index`. Parsed BEFORE tsconfigs:
  // a tsconfig may `extends` a config shipped by one of these packages.
  const warnings: string[] = [];
  const pkgWarnings: string[] = []; // appended after the tsconfig ones (their historic order)
  const workspacePackages: WorkspacePackage[] = [];
  const packageScopes: PackageScope[] = [];
  for (const rel of fileSet) {
    if (rel !== "package.json" && !rel.endsWith("/package.json")) continue;
    // Parse with the same JSONC-tolerant path as tsconfig (some package.json carry
    // comments/trailing commas); a truly unparseable one is surfaced, not silently
    // dropped — losing it erases every cross-package edge for that workspace.
    const pkg = parseManifest(readText(join(scan.root, rel))) as
      | {
          name?: string;
          exports?: unknown;
          imports?: unknown;
          source?: unknown;
          main?: unknown;
          module?: unknown;
          types?: unknown;
          tsconfig?: unknown;
        }
      | undefined;
    if (pkg === undefined) {
      pkgWarnings.push(`unparseable ${rel} — skipped for workspace resolution`);
      continue;
    }
    const dir = rel.includes("/") ? posix.dirname(rel) : "";
    // Every package.json bounds a `#subpath` scope, named or not.
    packageScopes.push({ dir, importEntries: parseImportEntries(pkg.imports) });
    if (typeof pkg.name !== "string") continue;
    const mainCandidates = [pkg.source, pkg.main, pkg.module, pkg.types].filter(
      (v): v is string => typeof v === "string",
    );
    workspacePackages.push({
      name: pkg.name,
      dir,
      exportEntries: parseExportEntries(pkg.exports),
      mainCandidates,
      ...(typeof pkg.tsconfig === "string" ? { tsconfig: pkg.tsconfig } : {}),
    });
  }
  workspacePackages.sort((a, b) => b.name.length - a.name.length);
  packageScopes.sort((a, b) => b.dir.length - a.dir.length || byStr(a.dir, b.dir));

  // tsconfig/jsconfig path aliases. Collect EVERY config, not just the root one
  // (each monorepo package declares its own baseUrl/paths), and fold in each
  // config's `extends` chain so aliases declared in a shared base config still
  // resolve. An import resolves against the nearest enclosing config. Unparseable
  // or missing configs surface as build warnings rather than vanishing silently.
  const tsConfigs: TsConfigScope[] = [];
  const known = { configs: new Map<string, TsEffective | undefined>(), cuts: 0 };
  for (const rel of fileSet) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    // Nx-style repos often have NO root tsconfig.json — only a tsconfig.base.json
    // that per-project configs extend. Accept it as a root-scope config so its
    // `@org/*` aliases resolve even for files outside any per-project config.
    // Root only: a nested tsconfig.base.json is always reached via `extends`.
    const isRootBase = rel === "tsconfig.base.json";
    if (base !== "tsconfig.json" && base !== "jsconfig.json" && !isRootBase) continue;
    const dir = rel.includes("/") ? posix.dirname(rel) : "";
    const eff = readTsConfig(scan.root, fileSet, rel, warnings, new Set<string>(), workspacePackages, known);
    // A config contributes when it declares aliases OR a baseUrl: CRA/Next.js
    // style `"baseUrl": "src"` with no `paths` is how `import "components/Card"`
    // resolves, and dropping it lost every such import without a trace.
    if (!eff || (!eff.paths && eff.baseUrl === undefined)) continue;
    // `paths` resolve against baseUrl when set (relative to the config that
    // declared baseUrl), else relative to the config that declared `paths`.
    const baseUrl =
      eff.baseUrl === undefined
        ? eff.pathsDir
        : eff.baseUrl.startsWith(CONFIG_DIR)
          ? norm(posix.join(dir, eff.baseUrl.slice(CONFIG_DIR.length))).replace(/^\.$/, "")
          : norm(posix.join(eff.baseUrlDir, eff.baseUrl)).replace(/^\.$/, "");
    // A `${configDir}` target is this leaf's dir, re-expressed relative to
    // baseUrl so resolveJs keeps joining every target the same way.
    const fromBase = posix.relative(baseUrl, dir) || ".";
    const tsPaths: TsPath[] = [];
    for (const [alias, targets] of Object.entries(eff.paths ?? {})) {
      if (!Array.isArray(targets)) continue;
      const star = alias.endsWith("*");
      tsPaths.push({
        prefix: star ? alias.slice(0, -1) : alias,
        star,
        targets: targets
          .filter((t): t is string => typeof t === "string")
          .map((t) => (t.startsWith(CONFIG_DIR) ? posix.join(fromBase, t.slice(CONFIG_DIR.length)) : t)),
      });
    }
    // tsc's precedence, not object order: an exact alias beats any pattern, and
    // among patterns the longest prefix wins (findBestPatternMatch). First-match
    // in declaration order sent "@/components/Button" to "@/*" whenever that
    // broader pattern happened to be listed first.
    tsPaths.sort(
      (a, b) => Number(a.star) - Number(b.star) || b.prefix.length - a.prefix.length || byStr(a.prefix, b.prefix),
    );
    if (!tsPaths.length && eff.baseUrl === undefined) continue; // nothing affects resolution
    tsConfigs.push({ dir, file: base, baseUrl, baseUrlSet: eff.baseUrl !== undefined, paths: tsPaths });
  }
  // Nearest-enclosing first: deepest dir wins; the root ("") is the fallback.
  // In one dir the project config wins over the root tsconfig.base.json it
  // usually extends: the base sorted first and its aliases shadowed the
  // project's own overrides (tsc compiles tsconfig.json).
  const fileRank = (f: string): number => (f === "tsconfig.json" ? 0 : f === "jsconfig.json" ? 1 : 2);
  tsConfigs.sort((a, b) => b.dir.length - a.dir.length || fileRank(a.file) - fileRank(b.file));
  warnings.push(...pkgWarnings);

  // Every go.mod, not just the one nearest the root — multi-module repos (a Go
  // service beside a Go CLI) are normal. Deepest dir first so the module
  // enclosing an importing file is found by a simple scan.
  const goModules: GoModule[] = [];
  for (const rel of fileSet) {
    if (rel !== "go.mod" && !rel.endsWith("/go.mod")) continue;
    const text = readText(join(scan.root, rel));
    const m = /^\s*module\s+(\S+)/m.exec(text);
    if (!m) continue;
    const dir = rel.includes("/") ? posix.dirname(rel) : "";
    goModules.push({ module: m[1]!, dir, replaces: parseGoReplaces(text, dir) });
  }
  goModules.sort((a, b) => b.dir.length - a.dir.length || (a.dir < b.dir ? -1 : 1));

  // Rust crates. The crate's in-code name is its [lib] name, else its package
  // name, "-" mapped to "_" (cargo's identifier rule).
  const rustCrates = buildRustCrates(scan.root, fileSet);

  // Java source roots: a file at X/com/a/b/C.java declaring `package com.a.b`
  // anchors X as a root — covers src/main/java, Maven/Gradle multi-module, any
  // layout, with zero extra file reads (the package came along with the scan).
  const javaRoots = new Set<string>();
  for (const f of scan.files) {
    if (f.ext !== ".java" || !f.pkg) continue;
    const dir = f.rel.includes("/") ? posix.dirname(f.rel) : "";
    const pkgPath = f.pkg.replace(/\./g, "/");
    if (dir === pkgPath) javaRoots.add("");
    else if (dir.endsWith("/" + pkgPath)) javaRoots.add(dir.slice(0, -pkgPath.length - 1));
  }

  // Python import roots: the sys.path entries an absolute `import a.b` resolves
  // against. A package dir is NOT one — Python 3 has no implicit relative
  // imports, and treating `src/flask/` as a root bound the stdlib's
  // `import typing` to src/flask/typing.py (and every other stdlib name to a
  // same-named package module), while never adding the `src/` that `import
  // flask` actually needs. The roots are, as mypy's crawl-up finds them:
  //  - the repo root;
  //  - the dir holding a TOP-LEVEL package: a dir with __init__.py whose parent
  //    has none and sits inside no regular package (`src/` in a src layout,
  //    `lib/` in ansible's);
  //  - every pyproject.toml / setup.py / setup.cfg dir, and its `src/` if any
  //    (src-layout single modules and namespace packages have no __init__.py to
  //    anchor on).
  // Known gap, shared with mypy: a PEP 420 namespace dir (`google/cloud/`, no
  // __init__.py) looks like a root too, so a stdlib-named package under it
  // (`google/cloud/logging/`) still captures `import logging`.
  const pyPkgDirs = new Set<string>();
  const pyRootSet = new Set<string>([""]);
  for (const rel of fileSet) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    const dir = rel.includes("/") ? posix.dirname(rel) : "";
    if (base === "__init__.py" || base === "__init__.pyi") pyPkgDirs.add(dir);
    else if (base === "pyproject.toml" || base === "setup.py" || base === "setup.cfg") {
      pyRootSet.add(dir);
      const src = dir ? dir + "/src" : "src";
      if (dirSet.has(src)) pyRootSet.add(src);
    }
  }
  for (const pkgDir of pyPkgDirs) {
    if (!pkgDir) continue; // a package AT the repo root: nothing above it to hold it
    const parent = pkgDir.includes("/") ? posix.dirname(pkgDir) : "";
    let inPackage = false;
    for (let d = parent; d && !inPackage; d = d.includes("/") ? posix.dirname(d) : "") inPackage = pyPkgDirs.has(d);
    if (!inPackage) pyRootSet.add(parent);
  }

  // C/C++ include roots: dirs literally named include/inc, plus the repo root, so
  // `#include "a/b.h"` resolves whether written relative to the file or to a root.
  const cIncludeRoots = new Set<string>([""]);
  for (const d of dirSet) {
    const base = d.slice(d.lastIndexOf("/") + 1);
    if (base === "include" || base === "inc" || base === "src") cIncludeRoots.add(d);
  }

  // Ruby lib roots: dirs named lib, plus the repo root, for bare `require`.
  const rubyLibRoots = new Set<string>([""]);
  for (const d of dirSet) if (d.slice(d.lastIndexOf("/") + 1) === "lib") rubyLibRoots.add(d);

  // PHP PSR-4: every composer.json's autoload(+autoload-dev).psr-4 maps a
  // namespace prefix onto a directory (relative to the composer.json). Longest
  // prefix first so a more specific mapping wins.
  const phpPsr4: { prefix: string; dir: string }[] = [];
  for (const rel of fileSet) {
    if (rel !== "composer.json" && !rel.endsWith("/composer.json")) continue;
    const composer = parseManifest(readText(join(scan.root, rel))) as
      | { autoload?: { "psr-4"?: Record<string, string | string[]> }; "autoload-dev"?: { "psr-4"?: Record<string, string | string[]> } }
      | undefined;
    if (!composer) {
      warnings.push(`unparseable ${rel} — skipped for PHP PSR-4 resolution`);
      continue;
    }
    const baseDir = rel.includes("/") ? posix.dirname(rel) : "";
    for (const block of [composer.autoload?.["psr-4"], composer["autoload-dev"]?.["psr-4"]]) {
      if (!block) continue;
      for (const [prefix, dirs] of Object.entries(block)) {
        for (const d of Array.isArray(dirs) ? dirs : [dirs]) {
          if (typeof d !== "string") continue;
          phpPsr4.push({ prefix: prefix.replace(/\\+$/, ""), dir: norm(posix.join(baseDir, d)).replace(/^\.$/, "") });
        }
      }
    }
  }
  phpPsr4.sort((a, b) => b.prefix.length - a.prefix.length);

  // C# namespaces: file's `namespace X.Y` (captured as pkg) → the files declaring
  // it, so `using X.Y;` resolves to in-repo source (Java's model, applied to C#).
  const csharpNamespaces = new Map<string, string[]>();
  const csharpTypes = new Map<string, string>();
  for (const f of scan.files) {
    if (f.ext !== ".cs" || !f.pkg) continue;
    for (const s of f.symbols) {
      if (s.parent || !CSHARP_TYPE_KINDS.has(s.kind)) continue;
      const name = `${f.pkg}.${s.name}`;
      const cur = csharpTypes.get(name);
      if (cur === undefined || byStr(f.rel, cur) < 0) csharpTypes.set(name, f.rel);
    }
    let arr = csharpNamespaces.get(f.pkg);
    if (!arr) csharpNamespaces.set(f.pkg, (arr = []));
    arr.push(f.rel);
  }
  for (const arr of csharpNamespaces.values()) arr.sort(byStr);

  const javaRootList = [...javaRoots].sort(byLen);

  // Dart packages: each pubspec.yaml's top-level `name`, so `package:x/y.dart`
  // resolves to <that dir>/lib/y.dart when x is a package of this repo.
  const dartPackages = new Map<string, string>();
  const pubspecs = [...fileSet].filter((rel) => rel === "pubspec.yaml" || rel.endsWith("/pubspec.yaml"));
  for (const rel of pubspecs.sort(byStr)) {
    const m = /^name:[ \t]*["']?(\w+)["']?[ \t]*(?:#.*)?$/m.exec(readText(join(scan.root, rel)));
    if (m && !dartPackages.has(m[1]!)) dartPackages.set(m[1]!, rel.includes("/") ? posix.dirname(rel) : "");
  }

  // Lua roots for `require("a.b")`: package.path's default `./?.lua` read from
  // the repo root, plus the dirs Lua code conventionally lives under — `lua/`
  // (Neovim plugins and configs), `src/`, `lib/`.
  const luaRoots = new Set<string>([""]);
  for (const d of dirSet) {
    const base = d.slice(d.lastIndexOf("/") + 1);
    if (base === "lua" || base === "src" || base === "lib") luaRoots.add(d);
  }

  // Elixir modules: `defmodule A.B` -> its file. A nested `defmodule C` inside
  // it is A.B.C (the AST tier reports it with its parent chain).
  const elixirModules = new Map<string, string>();
  for (const f of scan.files) {
    if (f.ext !== ".ex" && f.ext !== ".exs") continue;
    for (const s of f.symbols) {
      if (s.kind !== "module") continue;
      const outer = s.parentPath ? s.parentPath.replace(/\//g, ".") : s.parent;
      const name = outer ? outer + "." + s.name : s.name;
      const cur = elixirModules.get(name);
      if (cur === undefined || byStr(f.rel, cur) < 0) elixirModules.set(name, f.rel);
    }
  }

  return {
    fileSet,
    dirSet,
    filesByDir,
    tsConfigs,
    goModules,
    rustCrates,
    javaRoots: javaRootList,
    jvm: buildJvmIndex({ filesByDir, javaRoots: javaRootList }, scan.files),
    dartPackages,
    luaRoots: [...luaRoots].sort(byLen),
    root: scan.root,
    linkTargets: scan.linkTargets,
    outputs: scan.outputs,
    svelteKitRoots: [...fileSet]
      .filter((rel) => /(?:^|\/)svelte\.config\.(?:js|ts|mjs|cjs)$/.test(rel))
      .map((rel) => (rel.includes("/") ? posix.dirname(rel) : ""))
      .sort((a, b) => b.length - a.length || byStr(a, b)),
    elixirModules,
    pyRoots: [...pyRootSet].sort(byLen),
    workspacePackages,
    packageScopes,
    cIncludeRoots: [...cIncludeRoots].sort(byLen),
    rubyLibRoots: [...rubyLibRoots].sort(byLen),
    phpPsr4,
    csharpNamespaces,
    csharpTypes,
    warnings,
  };
}

function firstExisting(ctx: ResolveContext, candidates: string[]): string | undefined {
  for (const c of candidates) {
    const n = norm(c);
    if (n && !n.startsWith("..") && ctx.fileSet.has(n)) return n;
  }
  return undefined;
}

// Markdown relative link → a real file. Strips anchors/queries; probes .md/.mdx
// and directory README/index. External/anchor targets return `external`.
export function resolveDocLink(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  const target = spec.split("#")[0]!.split("?")[0]!;
  if (!target) return { kind: "external" }; // pure in-page anchor
  if (target.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(target)) return { kind: "external" };
  // A leading "/" is repo-root-relative — how GitHub/GitLab render
  // `[bench](/BENCHMARKS.md)` — not relative to the linking file's dir.
  const at = (path: string): string => {
    const base = path.startsWith("/") || !fromRel.includes("/") ? "" : posix.dirname(fromRel);
    const q = norm(posix.join(base, path.replace(/^\/+/, "")));
    return q === "." ? "" : q; // the repo root itself (`/`, or `./` from a root doc)
  };
  const p = at(target);
  if (p.startsWith("..")) return { kind: "dangling", reason: "escapes-repo-root" };
  const probes = (q: string): string[] => [
    q, q + ".md", q + ".mdx",
    posix.join(q, "README.md"), posix.join(q, "readme.md"),
    posix.join(q, "index.md"), posix.join(q, "index.mdx"),
  ];
  // A URL path is percent-encoded (`my%20file.md`): the file is probed as
  // written, then decoded. The link is what is decoded, before it is placed:
  // `%2Fa.png` is rooted like `/a.png`.
  let decoded = p;
  try {
    decoded = at(decodeURIComponent(target));
  } catch {
    // a lone "%": not an encoding, keep the text as written
  }
  // Checked again once decoded: `%2e%2e/x.md` climbs out of the repo as
  // surely as `../x.md`, and must not be probed on disk out there.
  if (decoded.startsWith("..")) return { kind: "dangling", reason: "escapes-repo-root" };
  const hit = firstExisting(ctx, decoded === p ? probes(p) : [...probes(p), ...probes(decoded)]);
  if (hit) return { kind: "resolved", target: hit };
  // A link to a real directory (even one without a README/index) is valid — it's
  // just not a file-node edge. Don't cry "broken link".
  if ([p, decoded].some((q) => !q || ctx.dirSet.has(q))) return { kind: "external" };
  // Nor to a file that exists but is not indexed — an image, a PDF, a file the
  // walk skips: no node to link to, and nothing broken. Every `![…](x.png)`
  // of a README read as a missing target.
  if (ctx.root && [p, decoded].some((q) => linkTargetExists(ctx.root!, q, ctx.linkTargets, ctx.outputs))) return { kind: "external" };
  return { kind: "dangling", reason: "missing-target" };
}

function resolveJs(fromRel: string, rawSpec: string, ctx: ResolveContext): Resolution {
  const probe = (p: string): string | undefined =>
    firstExisting(ctx, [...JS_EXT_PROBES.map((e) => p + e), ...JS_INDEX.map((i) => posix.join(p, i))]);
  // TS/NodeNext style writes `import "./x.js"` for a source file `x.ts` — so if a
  // direct probe misses, retry with the JS-ish extension stripped.
  const tryResolve = (p: string): string | undefined => {
    const hit = probe(p);
    if (hit) return hit;
    const noJs = p.replace(/\.(js|jsx|mjs|cjs)$/, "");
    return noJs !== p ? probe(noJs) : undefined;
  };
  // Probe a package-dir-relative entry-point path, then dist→src remaps of it:
  // exports/imports maps usually point at compiled output (`./dist/esm/index.js`)
  // while only the source tree is committed — peel build dirs and retry under `src/`.
  const probeEntry = (pkgDir: string, entry: string): string | undefined => {
    for (const cand of [entry, ...distToSrcCandidates(entry)]) {
      const hit = tryResolve(norm(posix.join(pkgDir, cand)));
      if (hit) return hit;
    }
    return undefined;
  };

  // A bundler resource query (Vite `?worker`/`?inline`/`?url`/`?raw`, webpack
  // `?raw`) picks HOW a file loads, not WHICH file: probe without it. The raw
  // specifier still names a dangling edge (graph.ts writes `ref.spec`).
  const q = rawSpec.indexOf("?");
  const spec = q === -1 ? rawSpec : rawSpec.slice(0, q);
  if (!spec) return { kind: "external" };

  // The SvelteKit project around the importer, when there is one.
  const kit = ctx.svelteKitRoots?.find((d) => !d || fromRel.startsWith(d + "/"));

  if (spec.startsWith(".")) {
    const base = fromRel.includes("/") ? posix.dirname(fromRel) : "";
    const p = norm(posix.join(base, spec));
    if (p.startsWith("..")) return { kind: "dangling", reason: "escapes-repo-root" };
    const hit = tryResolve(p);
    if (hit) return { kind: "resolved", target: hit };
    // `import type { PageLoad } from "./$types"`: SvelteKit generates that
    // module per route, under .svelte-kit/ — never a missing file.
    if (kit !== undefined && /(?:^|\/)\$types(?:\.d\.ts|\.js)?$/.test(spec)) return { kind: "external" };
    return { kind: "dangling", reason: "missing-module" };
  }

  // tsconfig path aliases (e.g. "@/x" -> "src/x"), nearest enclosing config first.
  let aliasFallback: Resolution | undefined;
  let bareBase: string | undefined; // baseUrl of the nearest in-scope config declaring one
  for (const cfg of ctx.tsConfigs) {
    if (cfg.dir && fromRel !== cfg.dir && !fromRel.startsWith(cfg.dir + "/")) continue; // out of scope
    if (bareBase === undefined && cfg.baseUrlSet) bareBase = cfg.baseUrl;
    let matched = false;
    for (const tp of cfg.paths) {
      if (!(tp.star ? spec.startsWith(tp.prefix) : spec === tp.prefix)) continue;
      matched = true;
      const suffix = tp.star ? spec.slice(tp.prefix.length) : "";
      let targetTreeExists = false;
      for (const t of tp.targets) {
        const resolved = tp.star ? t.replace(/\*/, () => suffix) : t; // see matchEntryTargets
        const p = norm(posix.join(cfg.baseUrl, resolved));
        const hit = tryResolve(p);
        if (hit) return { kind: "resolved", target: hit };
        const tdir = p.includes("/") ? posix.dirname(p) : "";
        if (ctx.dirSet.has(tdir) || ctx.fileSet.has(p)) targetTreeExists = true;
      }
      // Prefix matched but nothing resolved. Remember the verdict — a real broken
      // import into an in-repo dir is dangling; an absent target tree (a generated
      // `styled-system/` codegen dir, not committed) is external (no false
      // dangling) — but DON'T return yet: a workspace package may still claim this
      // specifier (an alias prefix like "@app/*" can overlap a workspace pkg name).
      aliasFallback = targetTreeExists ? { kind: "dangling", reason: "alias-unresolved" } : { kind: "external" };
      break;
    }
    if (matched) break; // the nearest matching config wins; stop scanning broader ones
  }

  // baseUrl: tsc resolves any bare name against it after `paths` — even after a
  // pattern matched and missed. Only a hit counts: third-party names come
  // through here too, and a miss must stay external, never dangling. A rooted
  // "/x" is not a bare name (tsc never applies baseUrl to it).
  if (bareBase !== undefined && !spec.startsWith("/")) {
    const hit = tryResolve(norm(posix.join(bareBase, spec)));
    if (hit) return { kind: "resolved", target: hit };
  }

  // SvelteKit's `$lib` alias: the project's src/lib, unless a tsconfig
  // `paths` entry above already said otherwise (its generated tsconfig lives
  // under the uncommitted .svelte-kit/). sveltejs/realworld's every `$lib`
  // import was external, and no route reached src/lib.
  if (kit !== undefined && !aliasFallback && (spec === "$lib" || spec.startsWith("$lib/"))) {
    const p = norm(posix.join(kit, "src/lib", spec.slice("$lib".length)));
    const hit = tryResolve(p);
    if (hit) return { kind: "resolved", target: hit };
    if (ctx.dirSet.has(norm(posix.join(kit, "src/lib")))) return { kind: "dangling", reason: "alias-unresolved" };
  }

  // package.json `imports` (`#internal/x`): matched in the nearest package.json
  // only — Node never consults a further-up one — with the same target
  // flattening and dist→src probing as `exports`. A bare-package target, or one
  // resolving nowhere, stays external: a '#' name is never a workspace package.
  if (spec.startsWith("#")) {
    const scope = ctx.packageScopes.find((s) => !s.dir || fromRel.startsWith(s.dir + "/"));
    const targets = scope ? matchEntryTargets(scope.importEntries, spec) : undefined;
    for (const t of targets ?? []) {
      const hit = scope && t.startsWith("./") ? probeEntry(scope.dir, t) : undefined;
      if (hit) return { kind: "resolved", target: hit };
    }
    return aliasFallback ?? { kind: "external" };
  }

  // Monorepo workspace package: resolve `@scope/pkg`(`/subpath`) to in-repo source.
  for (const pkg of ctx.workspacePackages) {
    if (spec !== pkg.name && !spec.startsWith(pkg.name + "/")) continue;
    const sub = spec.slice(pkg.name.length).replace(/^\//, "");
    // 1) The declared `exports` map — first matching key wins (Node precedence:
    //    exact before wildcard, longest first — already sorted at parse time).
    //    A matching key that resolves nowhere falls through to the heuristics.
    for (const t of matchEntryTargets(pkg.exportEntries, sub ? "./" + sub : ".") ?? []) {
      const hit = probeEntry(pkg.dir, t);
      if (hit) return { kind: "resolved", target: hit };
    }
    // 2) Declared main-ish fields for the bare specifier.
    if (!sub) {
      for (const m of pkg.mainCandidates) {
        const hit = probeEntry(pkg.dir, m);
        if (hit) return { kind: "resolved", target: hit };
      }
    }
    // 3) Naive convention probing — bundler/tsconfig setups legitimately bypass
    //    `exports`, so this stays as the final fallback (no false dangling).
    const bases = sub
      ? [posix.join(pkg.dir, "src", sub), posix.join(pkg.dir, sub)]
      : [posix.join(pkg.dir, "src", "index"), posix.join(pkg.dir, "index"), posix.join(pkg.dir, "src")];
    for (const b of bases) {
      const hit = tryResolve(norm(b));
      if (hit) return { kind: "resolved", target: hit };
    }
    return { kind: "external" }; // workspace pkg, but compiled-only/unmapped — no false dangling
  }

  // An alias prefix matched but neither it nor a workspace package resolved.
  return aliasFallback ?? { kind: "external" }; // else a bare third-party / built-in
}

function resolvePython(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  const probeModule = (dir: string, dotted: string): string | undefined => {
    const sub = dotted ? dotted.replace(/\./g, "/") : "";
    const base = norm(posix.join(dir, sub));
    return firstExisting(ctx, [base + ".py", base + ".pyi", posix.join(base, "__init__.py")]);
  };

  if (spec.startsWith(".")) {
    const dots = /^\.+/.exec(spec)![0].length;
    const rest = spec.slice(dots);
    const base = fromRel.includes("/") ? posix.dirname(fromRel) : "";
    // 1 dot = current package (the file's dir); each extra dot goes up one.
    // Past the repository root is Python's "attempted relative import beyond
    // top-level package", never a file there (the climb used to stop at the
    // root and resolve `from ... import util` to the root's util.py).
    const segs = base ? base.split("/") : [];
    if (dots - 1 > segs.length) return { kind: "dangling", reason: "escapes-repo-root" };
    const dir = segs.slice(0, segs.length - (dots - 1)).join("/");
    if (rest) {
      const hit = probeModule(dir, rest);
      return hit ? { kind: "resolved", target: hit } : { kind: "dangling", reason: "missing-module" };
    }
    // `from . import x` names the package itself: its __init__.py when it has
    // one, else a PEP 420 namespace package — a directory, no file to link,
    // and no broken import either.
    const init = firstExisting(ctx, [posix.join(dir, "__init__.py")]);
    return init ? { kind: "resolved", target: init } : { kind: "external" };
  }

  // Absolute import: only an edge if it resolves inside the repo; otherwise it
  // is a third-party/stdlib import — external, not dangling. Roots enclosing the
  // importer go first, nearest first, so in a multi-project repo a file's own
  // project wins a top-level name two projects share; then every other root,
  // shortest first (pyRoots' order).
  if (ctx.pyMisses?.has(spec)) return { kind: "external" };
  const enclosing: string[] = [];
  const others: string[] = [];
  for (const root of ctx.pyRoots) {
    (!root || fromRel.startsWith(root + "/") ? enclosing : others).push(root);
  }
  for (const root of [...enclosing.reverse(), ...others]) {
    const hit = probeModule(root, spec);
    if (hit) return { kind: "resolved", target: hit };
  }
  (ctx.pyMisses ??= new Set()).add(spec);
  return { kind: "external" };
}

// Memoized: every import of every file otherwise compares its path with each
// module of the repo, 41 of them in kubernetes, for the same few packages.
function resolveGo(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  if (!ctx.goModules.length) return { kind: "external" };
  const dir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
  const homes = (ctx.goHomeMemo ??= new Map());
  let home = homes.get(dir);
  if (home === undefined) {
    // The nearest enclosing one: goModules is deepest-first.
    home = ctx.goModules.find((g) => !g.dir || dir === g.dir || dir.startsWith(g.dir + "/")) ?? null;
    homes.set(dir, home);
  }
  const key = (home ? home.dir : "\0") + "\0" + spec;
  const memo = (ctx.goMemo ??= new Map());
  let r = memo.get(key);
  if (!r) memo.set(key, (r = resolveGoFrom(home, spec, ctx)));
  return { ...r };
}

function resolveGoFrom(home: GoModule | null, spec: string, ctx: ResolveContext): Resolution {
  // Go imports a package (directory); resolve to the lexicographically-first
  // NON-test .go file in that dir as the representative node. A `_test.go` file
  // is not part of the package an importer links against — picking one (it
  // only has to sort first: `api_test.go` < `handler.go`) made production code
  // look like it depends on a test. A test-only dir falls back to its first file.
  const probePkg = (dir: string): Resolution => {
    const d = norm(dir).replace(/^\.$/, "");
    const inDir = filesInDir(ctx, d, ".go");
    const rep = inDir.find((f) => !f.endsWith("_test.go")) ?? inDir[0];
    return rep ? { kind: "resolved", target: rep } : { kind: "dangling", reason: "missing-package" };
  };
  // (i) The home module's `replace` directives rewrite the import path before
  // normal lookup — exactly the go toolchain's order.
  if (home) {
    for (const r of home.replaces) {
      if (spec !== r.from && !spec.startsWith(r.from + "/")) continue;
      const sub = spec.slice(r.from.length).replace(/^\//, "");
      return probePkg(posix.join(r.toDir, sub));
    }
  }
  // (ii) The in-repo module whose path is the LONGEST prefix of the import —
  // the go toolchain's rule — the home module breaking a tie. Home first used
  // to win outright: from a repo whose root module is github.com/org/repo,
  // `github.com/org/repo/api/v2/types` dangled instead of reaching the nested
  // api/go.mod module github.com/org/repo/api/v2.
  let owner: GoModule | undefined;
  for (const g of ctx.goModules) {
    if (spec !== g.module && !spec.startsWith(g.module + "/")) continue;
    if (!owner || g.module.length > owner.module.length || (g.module.length === owner.module.length && g === home)) owner = g;
  }
  if (!owner) return { kind: "external" };
  const pkgDir = norm(posix.join(owner.dir, spec.slice(owner.module.length).replace(/^\//, ""))).replace(/^\.$/, "");
  // A directory holding its own go.mod is not part of the module above it, so
  // a path into it through the outer module names no package.
  const inside = (dir: string, parent: string): boolean => !parent || dir === parent || dir.startsWith(parent + "/");
  if (ctx.goModules.some((g) => g !== owner && g.dir !== owner!.dir && inside(g.dir, owner!.dir) && inside(pkgDir, g.dir))) {
    return { kind: "dangling", reason: "missing-package" };
  }
  return probePkg(pkgDir);
}

function resolveRust(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  if (!ctx.rustCrates.length) return { kind: "external" };
  // Probe a module path: `dir/name.rs` (2018 layout) or `dir/name/mod.rs` (2015).
  const probeMod = (dir: string, name: string): string | undefined =>
    firstExisting(ctx, [posix.join(dir, name + ".rs"), posix.join(dir, name, "mod.rs")]);
  // Walk a `::` path under a base dir, longest prefix first — trailing segments
  // are items (fn/struct), not files, so peel until a module file matches.
  const walkPath = (baseDir: string, segs: string[]): string | undefined => {
    for (let n = segs.length; n >= 1; n--) {
      const dir = norm(posix.join(baseDir, ...segs.slice(0, n - 1)));
      const hit = probeMod(dir, segs[n - 1]!);
      if (hit) return hit;
    }
    return undefined;
  };

  const fromDir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
  const stem = fromRel.slice(fromRel.lastIndexOf("/") + 1).replace(/\.rs$/, "");
  const isRootish = stem === "mod" || stem === "lib" || stem === "main";
  // The directory the importing file's CHILD modules live in.
  const childDir = isRootish ? fromDir : posix.join(fromDir, stem);

  if (spec.startsWith("mod ")) {
    // `outer::name` is declared inside this file's inline `mod outer { … }`.
    const path = spec.slice(4).split("::");
    const name = path.pop()!;
    // A declared `mod` MUST exist as a file — safe to call dangling. Probe the
    // edition-correct dir first, then the sibling dir (lenient on mixed layouts).
    const hit = probeMod(posix.join(childDir, ...path), name) ?? (isRootish ? undefined : probeMod(posix.join(fromDir, ...path), name));
    return hit ? { kind: "resolved", target: hit } : { kind: "dangling", reason: "missing-module" };
  }
  if (spec.startsWith("mod-path ")) {
    // `#[path = "x.rs"] mod m;` names its file outright, relative to the
    // declaring file's own dir. It must exist, like any declared `mod`.
    const p = norm(posix.join(fromDir, spec.slice("mod-path ".length)));
    if (p.startsWith("..")) return { kind: "dangling", reason: "escapes-repo-root" };
    return ctx.fileSet.has(p) ? { kind: "resolved", target: p } : { kind: "dangling", reason: "missing-module" };
  }

  const segs = spec.split("::").map((s) => s.trim()).filter(Boolean);
  if (!segs.length) return { kind: "external" };
  const head = segs[0]!;

  // The crate enclosing the importing file (deepest dir first).
  const home = ctx.rustCrates.find((c) => !c.dir || fromRel === c.dir || fromRel.startsWith(c.dir + "/"));

  let baseDir: string | undefined;
  let rest: string[] = [];
  if (head === "crate" && home) {
    baseDir = home.srcDir;
    rest = segs.slice(1);
  } else if (head === "self") {
    baseDir = childDir;
    rest = segs.slice(1);
  } else if (head === "super") {
    // One `super` per leading segment; the importing file's own module dir is
    // childDir, so the first super lands on fromDir (for rootish, its parent).
    let dir = isRootish ? (fromDir.includes("/") ? posix.dirname(fromDir) : "") : fromDir;
    let i = 1;
    while (i < segs.length && segs[i] === "super") {
      dir = dir.includes("/") ? posix.dirname(dir) : "";
      i++;
    }
    baseDir = dir;
    rest = segs.slice(i);
  } else {
    // A bare first segment is a module in scope or a crate. In scope: a child
    // module of this file (2018+ uniform paths: `use net::http::Client;` in
    // lib.rs), or a crate-root module (2015, where `use` paths are
    // crate-relative). Local first — rustc rejects a name that is both.
    const local = walkPath(home?.edition2015 ? home.srcDir : childDir, segs);
    if (local) return { kind: "resolved", target: local };
    // Else a crate: a dependency renamed in this crate's Cargo.toml (code
    // names it only by the alias), then an in-repo crate by its own name.
    const renamed = home?.renames?.get(head);
    const target = renamed !== undefined
      ? ctx.rustCrates.find((c) => c.dir === renamed)
      : ctx.rustCrates.find((c) => c.name === head);
    if (target) {
      const walked = walkPath(target.srcDir, segs.slice(1));
      if (walked) return { kind: "resolved", target: walked };
      if (target.rootFile) return { kind: "resolved", target: target.rootFile };
    }
    return { kind: "external" }; // std/serde/… or an unmapped re-export
  }

  if (!rest.length) return { kind: "external" }; // `use crate;` style — no edge
  const hit = walkPath(baseDir, rest);
  if (hit) return { kind: "resolved", target: hit };
  // No module file matched — the leaf is usually an ITEM (fn/struct) defined in
  // the module that owns baseDir; point the edge at that owning file. For the
  // crate root that's lib.rs/main.rs; for a subdir, `<dir>.rs` or `<dir>/mod.rs`.
  if (home && baseDir === home.srcDir && home.rootFile) return { kind: "resolved", target: home.rootFile };
  const ownerDir = baseDir.includes("/") ? posix.dirname(baseDir) : "";
  const ownerName = baseDir.slice(baseDir.lastIndexOf("/") + 1);
  const owner = ownerName ? probeMod(ownerDir, ownerName) : undefined;
  if (owner && owner !== fromRel) return { kind: "resolved", target: owner };
  // Still nothing — the path may route through `pub use` re-exports or inline
  // `mod {}` blocks we don't model. External, never false-dangling.
  return { kind: "external" };
}

// The packages a directory answers to: one per Java source root at or above
// it, with that root's rank (index in the shortest-first root list) and the
// dir below it, dotted. A segment holding a dot answers to no import (`a.b.C`
// only ever probed `a/b/C.java`), so it yields nothing.
function* javaPackagesOf(dir: string, rootRank: Map<string, number>): Generator<{ rank: number; pkg: string }> {
  for (let d = dir; ; d = d.includes("/") ? posix.dirname(d) : "") {
    const rank = rootRank.get(d);
    if (rank !== undefined) {
      const below = d ? dir.slice(d.length + 1) : dir;
      if (!below.includes(".")) yield { rank, pkg: below.replace(/\//g, ".") };
    }
    if (!d) return;
  }
}

// The JVM index. Its .java part comes from the file set and the source roots;
// where several roots hold the same name, the shortest root wins — the order
// the per-root probe it replaces tried them in. The Kotlin/Scala part needs
// each file's package and symbols, so it only exists when built from a scan.
function buildJvmIndex(ctx: Pick<ResolveContext, "filesByDir" | "javaRoots">, files: FileRecord[] = []): JvmIndex {
  const index: JvmIndex = { types: new Map(), packages: new Map(), scalaPkg: new Map() };
  addJavaToIndex(index, ctx);
  // Java first, so a .java file keeps every name it answered to before
  // Kotlin/Scala joined the index: a pure-Java repo resolves exactly as before.
  const other = files.filter((f) => JVM_OTHER.has(f.ext) && f.pkg).sort((a, b) => byStr(a.rel, b.rel));
  const claim = (map: Map<string, string>, key: string, rel: string): void => {
    if (!map.has(key)) map.set(key, rel);
  };
  for (const f of other) {
    if (SCALA.has(f.ext)) index.scalaPkg.set(f.rel, f.pkg!);
    claim(index.packages, f.pkg!, f.rel);
    for (const s of f.symbols) {
      // A nested member is not importable by `pkg.name`, and Scala's AST tier
      // reports the package clause itself as a symbol.
      if (!s.parent && s.kind !== "package") claim(index.types, f.pkg + "." + s.name, f.rel);
    }
  }
  // The stem fallback, only after every declaration had its say: a missed
  // declaration (`enum class X` in X.kt) still links, and never steals a name.
  for (const f of other) {
    const stem = f.rel.slice(f.rel.lastIndexOf("/") + 1, f.rel.length - f.ext.length);
    if (!/^\w+$/.test(stem)) continue;
    claim(index.types, f.pkg + "." + stem, f.rel);
    if (KOTLIN.has(f.ext)) claim(index.types, f.pkg + "." + stem + "Kt", f.rel);
  }
  return index;
}

// The .java part of the JVM index (see buildJvmIndex).
function addJavaToIndex(index: JvmIndex, ctx: Pick<ResolveContext, "filesByDir" | "javaRoots">): void {
  const rootRank = new Map(ctx.javaRoots.map((r, i) => [r, i]));
  if (!rootRank.size) return;
  const { types, packages } = index;
  const typeRank = new Map<string, number>(); // the rank of the root each kept entry came from
  const pkgRank = new Map<string, number>();
  const keep = (map: Map<string, string>, ranks: Map<string, number>, key: string, rank: number, file: string) => {
    if (rank >= (ranks.get(key) ?? Infinity)) return;
    ranks.set(key, rank);
    map.set(key, file);
  };
  for (const [dir, list] of ctx.filesByDir) {
    const java = list.filter((f) => f.endsWith(".java"));
    if (!java.length) continue;
    // A package is a directory: its representative is the dir's first .java
    // file (the Go-package pattern), whatever that file's own name.
    const first = java.reduce((a, b) => (b < a ? b : a));
    for (const { rank, pkg } of javaPackagesOf(dir, rootRank)) {
      keep(packages, pkgRank, pkg, rank, first);
      for (const f of java) {
        const stem = f.slice(f.lastIndexOf("/") + 1, -".java".length);
        if (!stem.includes(".")) keep(types, typeRank, pkg ? pkg + "." + stem : stem, rank, f);
      }
    }
  }
}

// The file a dotted JVM import names, if the index knows it.
function lookupJvm(jvm: JvmIndex, spec: string): string | undefined {
  const segs = spec.split(".");
  if (segs[segs.length - 1] === "*") {
    segs.pop();
    // A package: its representative file (the Go-package pattern).
    const pkg = jvm.packages.get(segs.join("."));
    if (pkg) return pkg;
    // Else the members of a type — `import static a.B.*`, Kotlin's
    // `import a.Obj.*` — which live in that type's file.
  }
  // `import com.a.Outer.Inner` (nested class) or `import static com.a.C.m` —
  // peel trailing segments until a type file matches.
  for (let n = segs.length; n >= Math.min(2, segs.length); n--) {
    const hit = jvm.types.get(n === segs.length ? segs.join(".") : segs.slice(0, n).join("."));
    if (hit) return hit;
  }
  return undefined;
}

// Java, Kotlin and Scala imports, through the one index so a file in any of
// them links to a class declared in another. Unmatched names (the JDK,
// kotlinx, third-party jars, generated classes like Android's `R`) are
// external: no guess at a same-package file.
function resolveJvm(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  const jvm = (ctx.jvm ??= buildJvmIndex(ctx));
  let hit = lookupJvm(jvm, spec);
  // Scala 2 reads an import relative to the enclosing packages too:
  // `package com.acme` then `import util.Helper` names com.acme.util.Helper.
  // Tried innermost first, and only once the absolute name found nothing.
  const pkg = hit ? undefined : jvm.scalaPkg.get(fromRel);
  for (let p = pkg; p && !hit; p = p.includes(".") ? p.slice(0, p.lastIndexOf(".")) : undefined) {
    hit = lookupJvm(jvm, p + "." + spec);
  }
  return hit ? { kind: "resolved", target: hit } : { kind: "external" };
}

// The C standard library and POSIX headers: a quoted `#include "stdio.h"`
// with no local stdio.h falls back to the system directories, as the angle-
// bracket form does — jq's jv_dtoa.c writes its libc includes that way.
const SYSTEM_HEADERS = new Set([
  "assert.h", "complex.h", "ctype.h", "errno.h", "fenv.h", "float.h", "inttypes.h", "iso646.h", "limits.h",
  "locale.h", "math.h", "setjmp.h", "signal.h", "stdalign.h", "stdarg.h", "stdatomic.h", "stdbool.h", "stddef.h",
  "stdint.h", "stdio.h", "stdlib.h", "stdnoreturn.h", "string.h", "tgmath.h", "threads.h", "time.h", "uchar.h",
  "wchar.h", "wctype.h", "unistd.h", "fcntl.h", "pthread.h", "dirent.h", "dlfcn.h", "poll.h", "sched.h",
  "semaphore.h", "strings.h", "termios.h", "glob.h", "regex.h", "syslog.h", "netdb.h", "pwd.h", "grp.h",
  "libgen.h", "fnmatch.h", "spawn.h", "utime.h", "windows.h",
]);
const SYSTEM_HEADER_DIR = /^(?:sys|arpa|netinet|net)\//;

// C/C++: local `#include "x"` relative to the including file, then each include
// root. Unresolved quoted includes are dangling (they read as an in-repo
// intent), except the system headers above.
//
// The include-root probe depends on the spec alone, so it is memoized per
// spec. cIncludeRoots holds EVERY directory named include, inc or src, and
// each `#include` used to join and normalize one path per root before probing
// any: on a 3 000-file tree with 600 such directories, 66 000 includes built
// 40 million paths and the graph took 5.4 s of CPU.
//
// `#include <x>` keeps its brackets here. It is not looked for beside the file,
// nor when the C library has it, and names a header of the repo only when a
// single include root does: it is never dangling.
function resolveC(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  if (spec.startsWith("<")) return resolveBracketed(spec, ctx);
  const fromDir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
  let hit = firstExisting(ctx, [posix.join(fromDir, spec)]);
  if (!hit) {
    const memo = (ctx.cRootMemo ??= new Map());
    let viaRoot = memo.get(spec);
    if (viaRoot === undefined) {
      viaRoot = null;
      for (const root of ctx.cIncludeRoots) {
        const found = firstExisting(ctx, [posix.join(root, spec)]);
        if (found) {
          viaRoot = found;
          break;
        }
      }
      memo.set(spec, viaRoot);
    }
    hit = viaRoot ?? undefined;
  }
  if (hit) return { kind: "resolved", target: hit };
  if (SYSTEM_HEADERS.has(spec) || SYSTEM_HEADER_DIR.test(spec)) return { kind: "external" };
  return { kind: "dangling", reason: "missing-include" };
}

function resolveBracketed(spec: string, ctx: ResolveContext): Resolution {
  const memo = (ctx.cRootMemo ??= new Map());
  let hit = memo.get(spec);
  if (hit === undefined) {
    const name = spec.slice(1, -1).trim();
    const found = new Set<string>();
    if (!SYSTEM_HEADERS.has(name) && !SYSTEM_HEADER_DIR.test(name)) {
      for (const root of ctx.cIncludeRoots) {
        const target = firstExisting(ctx, [posix.join(root, name)]);
        if (target) found.add(target);
        if (found.size > 1) break;
      }
    }
    hit = found.size === 1 ? [...found][0]! : null;
    memo.set(spec, hit);
  }
  return hit ? { kind: "resolved", target: hit } : { kind: "external" };
}

// Ruby: `require_relative` (we normalised to a leading "./") resolves against the
// file's dir; a bare `require` resolves against lib roots, else it is a gem/stdlib.
function resolveRuby(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  if (spec.startsWith(".")) {
    const fromDir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
    const base = norm(posix.join(fromDir, spec));
    const hit = firstExisting(ctx, [base + ".rb", posix.join(base, "index.rb")]);
    return hit ? { kind: "resolved", target: hit } : { kind: "dangling", reason: "missing-module" };
  }
  // The lib-root probe depends on the spec alone (as C's include roots do), and
  // a stdlib `require "json"` probed every lib root of the repo in every file.
  const memo = (ctx.rubyRootMemo ??= new Map());
  let target = memo.get(spec);
  if (target === undefined) {
    target = null;
    for (const root of ctx.rubyLibRoots) {
      const hit = firstExisting(ctx, [posix.join(root, spec + ".rb")]);
      if (hit) {
        target = hit;
        break;
      }
    }
    memo.set(spec, target);
  }
  return target ? { kind: "resolved", target } : { kind: "external" };
}

// PHP: relative `require/include` against the file's dir; `use Namespace\Class`
// against composer PSR-4 (longest prefix wins). Unmatched namespaces are external.
function resolvePhp(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  if (spec.startsWith(".")) {
    const fromDir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
    const base = norm(posix.join(fromDir, spec));
    const hit = firstExisting(ctx, [base, base + ".php"]);
    return hit ? { kind: "resolved", target: hit } : { kind: "dangling", reason: "missing-module" };
  }
  const ns = spec.replace(/^\\+/, "");
  // PSR-4 depends on the namespace alone: one probe of the prefixes per name.
  const memo = (ctx.phpPsr4Memo ??= new Map());
  let target = memo.get(ns);
  if (target === undefined) {
    target = null;
    for (const { prefix, dir } of ctx.phpPsr4) {
      if (prefix && ns !== prefix && !ns.startsWith(prefix + "\\")) continue;
      const rest = prefix ? ns.slice(prefix.length).replace(/^\\+/, "") : ns;
      const hit = firstExisting(ctx, [posix.join(dir, rest.replace(/\\/g, "/")) + ".php"]);
      if (hit) {
        target = hit;
        break;
      }
    }
    memo.set(ns, target);
  }
  return target ? { kind: "resolved", target } : { kind: "external" };
}

// C#: `using X.Y` → files declaring `namespace X.Y` (exact), else the first file
// of any namespace nested under it. `using static X.Y.Type` (or a type nested in
// it) → the file declaring that type. Anything else is system/third-party, also
// under a namespace of the repo: `Microsoft.Extensions.Logging` is not in one
// that declares `Microsoft.Extensions`.
function resolveCsharp(spec: string, ctx: ResolveContext): Resolution {
  const exact = ctx.csharpNamespaces.get(spec);
  if (exact?.length) return { kind: "resolved", target: exact[0]! };
  const best = (ctx.csharpPrefix ??= buildCsharpPrefix(ctx.csharpNamespaces)).get(spec);
  if (best) return { kind: "resolved", target: best };
  if (ctx.csharpTypes && spec.length <= MAX_CSHARP_NAME) {
    for (let name = spec; name.includes("."); name = name.slice(0, name.lastIndexOf("."))) {
      const file = ctx.csharpTypes.get(name);
      if (file !== undefined) return { kind: "resolved", target: file };
    }
  }
  return { kind: "external" };
}

const CSHARP_TYPE_KINDS = new Set(["class", "struct", "interface", "enum", "record"]);

// The longest full name the C# compiler takes (its metadata's limit). A longer
// one is no program's, and only makes what reads it segment by segment slow.
export const MAX_CSHARP_NAME = 1023;

/** A C# namespace: those directly inside it, by last segment, and the files declaring it. */
export interface CsharpNamespace {
  within: Map<string, CsharpNamespace>;
  files?: string[];
}

/** The repo's namespaces as a tree, from the root (which no file declares). */
export function csharpTree(namespaces: ReadonlyMap<string, string[]>): CsharpNamespace {
  const root: CsharpNamespace = { within: new Map() };
  for (const [ns, files] of namespaces) {
    if (ns.length > MAX_CSHARP_NAME) continue;
    let at = root;
    for (const seg of ns.split(".")) {
      let next = at.within.get(seg);
      if (!next) at.within.set(seg, (next = { within: new Map() }));
      at = next;
    }
    at.files = files;
  }
  return root;
}

// Each namespace's dotted prefixes (`A`, `A.B` for `A.B.C`, and `A.B.C`
// itself) -> the byStr-first file of any namespace at or under it, so a
// `using` that names a parent namespace is one lookup instead of a scan of
// every namespace — which `using System;` in every file used to be.
function buildCsharpPrefix(namespaces: Map<string, string[]>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [ns, files] of namespaces) {
    const f = files[0];
    if (f === undefined || ns.length > MAX_CSHARP_NAME) continue;
    for (let i = ns.indexOf("."); ; i = ns.indexOf(".", i + 1)) {
      const prefix = i === -1 ? ns : ns.slice(0, i);
      const cur = out.get(prefix);
      if (cur === undefined || byStr(f, cur) < 0) out.set(prefix, f);
      if (i === -1) break;
    }
  }
  return out;
}

// Dart: `import 'x.dart'` / `part 'x.dart'` relative to the file, and
// `package:name/x.dart` into <pubspec dir of name>/lib/x.dart. `dart:` (the
// SDK), other schemes and packages not in the repo are external. A missing
// `x.g.dart`-style target (build_runner's `.g`/`.freezed`/`.mocks` outputs,
// protobuf's `.pb`) is generated code that is rarely committed, so it is
// external too; any other missing target is dangling.
function resolveDart(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  let p: string;
  const pkg = /^package:([^/]+)\/(.+)$/.exec(spec);
  if (pkg) {
    const dir = ctx.dartPackages?.get(pkg[1]!);
    if (dir === undefined) return { kind: "external" };
    p = norm(posix.join(dir, "lib", pkg[2]!));
  } else {
    if (/^[a-z][\w+.-]*:/i.test(spec) || spec.startsWith("/")) return { kind: "external" };
    p = norm(posix.join(fromRel.includes("/") ? posix.dirname(fromRel) : "", spec));
  }
  if (p.startsWith("..")) return { kind: "dangling", reason: "escapes-repo-root" };
  if (ctx.fileSet.has(p)) return { kind: "resolved", target: p };
  return /\.[\w-]+\.dart$/.test(p.slice(p.lastIndexOf("/") + 1))
    ? { kind: "external" }
    : { kind: "dangling", reason: "missing-module" };
}

// Lua: `require("a.b")` probes package.path's `?.lua` then `?/init.lua` under
// each Lua root enclosing the file (nearest first), then the file's own dir,
// then every other root. A miss is a rock or a C module: external.
function resolveLua(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  const name = spec.replace(/\./g, "/");
  const fromDir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
  const roots = ctx.luaRoots ?? [""];
  const enclosing = roots.filter((r) => !r || fromDir === r || fromDir.startsWith(r + "/")).reverse();
  const inEnclosing = new Set(enclosing); // was enclosing.includes() per root: roots²
  const order = [...enclosing, fromDir, ...roots.filter((r) => !inEnclosing.has(r))];
  for (const root of order) {
    const hit = firstExisting(ctx, [posix.join(root, name + ".lua"), posix.join(root, name, "init.lua")]);
    if (hit) return { kind: "resolved", target: hit };
  }
  return { kind: "external" };
}

// Shell: a literal `source`/`.` path. Run from its own dir or from the repo
// root are the two usual ways a script meets its relative paths, so both are
// probed. A miss is external: sourcing a virtualenv's `bin/activate` or a
// generated env file is routine, and neither is a broken in-repo link.
function resolveShell(fromRel: string, spec: string, ctx: ResolveContext): Resolution {
  const fromDir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
  const hit = firstExisting(ctx, [posix.join(fromDir, spec), spec]);
  return hit ? { kind: "resolved", target: hit } : { kind: "external" };
}

// Extensions resolveImport dispatches on. Any other importer falls through to
// `external`, so its imports can never become edges — the resolution report
// calls those `unsupported` rather than letting them pass as third-party.
// Keep in step with the dispatch below.
const RESOLVER_EXTS = new Set([".go", ".rs", ".java", ".rb", ".rake", ".php", ".cs", ".dart", ".lua", ".ex", ".exs"]);
export function hasImportResolver(ext: string): boolean {
  return (
    JS_TS.has(ext) ||
    SFC_HTML.has(ext) ||
    PY.has(ext) ||
    C_CPP.has(ext) ||
    JVM_OTHER.has(ext) ||
    SHELL.has(ext) ||
    RESOLVER_EXTS.has(ext)
  );
}

// Resolve an import specifier for a file of the given extension.
export function resolveImport(
  fromRel: string,
  ext: string,
  spec: string,
  ctx: ResolveContext,
): Resolution {
  if (JS_TS.has(ext) || SFC_HTML.has(ext)) {
    // Asset imports (`import logo from './x.svg'`) target files walk() skips on
    // purpose — a bundler dependency, not a broken code edge. JS-family only:
    // elsewhere the text after the last dot is a name, not an extension —
    // Python `from .map import f`, Java `import com.acme.Map`, C# `using X.Svg`.
    const dot = spec.lastIndexOf(".");
    if (dot !== -1 && ASSET_EXT.has(spec.slice(dot).toLowerCase().replace(/[?#].*$/, ""))) {
      return { kind: "external" };
    }
    const dir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
    const key = dir + "\0" + spec;
    const memo = (ctx.jsMemo ??= new Map());
    let r = memo.get(key);
    if (!r) memo.set(key, (r = resolveJs(fromRel, spec, ctx)));
    // A copy per caller: Resolution is a flat record, and a shared object would
    // let one consumer's edit reach every later import of the same spec.
    return { ...r };
  }
  if (PY.has(ext)) {
    // Memoized like JS (a package's modules repeat the same imports), which
    // also keeps a big repo's absolute stdlib imports from re-probing every
    // root per file.
    const dir = fromRel.includes("/") ? posix.dirname(fromRel) : "";
    const key = dir + "\0" + spec;
    const memo = (ctx.pyMemo ??= new Map());
    let r = memo.get(key);
    if (!r) memo.set(key, (r = resolvePython(fromRel, spec, ctx)));
    return { ...r };
  }
  if (ext === ".go") return resolveGo(fromRel, spec, ctx);
  if (ext === ".rs") return resolveRust(fromRel, spec, ctx);
  if (ext === ".java" || JVM_OTHER.has(ext)) return resolveJvm(fromRel, spec, ctx);
  if (C_CPP.has(ext)) return resolveC(fromRel, spec, ctx);
  if (ext === ".rb" || ext === ".rake") return resolveRuby(fromRel, spec, ctx);
  if (ext === ".php") return resolvePhp(fromRel, spec, ctx);
  if (ext === ".cs") return resolveCsharp(spec, ctx);
  if (ext === ".dart") return resolveDart(fromRel, spec, ctx);
  if (ext === ".lua") return resolveLua(fromRel, spec, ctx);
  if (SHELL.has(ext)) return resolveShell(fromRel, spec, ctx);
  if (ext === ".ex" || ext === ".exs") {
    // `alias`/`import`/`use`/`require` of a module this repo defines; the
    // rest (Kernel, Ecto, Phoenix…) are external.
    const target = ctx.elixirModules?.get(spec);
    return target ? { kind: "resolved", target } : { kind: "external" };
  }
  return { kind: "external" };
}
