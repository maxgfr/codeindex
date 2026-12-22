import { accessSync, constants as fsConstants, readdirSync, statSync, lstatSync, readFileSync, realpathSync, existsSync, type Dirent } from "node:fs";
import { dirname, join, relative, resolve, sep, extname } from "node:path";
import { parseGitignore, isIgnored, decidingRule, type IgnoreRule } from "./ignore.js";
import { readTextEx } from "./text.js";
import { sh } from "./util.js";
export { readTextEx } from "./text.js";

// Directories that never carry signal for a documentation/code question and
// would bloat the index (dependencies, build output, VCS internals, caches).
// .codeindex is the engine's OWN output (index artifacts, pulled models, MCP
// memories) — indexing it would feed memories into search and churn the scan
// fingerprint on every write_memory (issue #12).
// Exported so grep.ts can align ripgrep's universe with the walker's.
export const IGNORE_DIRS = new Set([
  ".git", "node_modules", ".pnpm", "bower_components", "vendor", "dist", "build", "out",
  "target", ".next", ".nuxt", ".svelte-kit", ".turbo", "coverage", "__pycache__", ".venv",
  "venv", ".tox", ".mypy_cache", ".pytest_cache", ".gradle", ".idea", ".vscode", ".cache",
  "tmp", ".ultraindex", ".codeindex", "Pods", "DerivedData", ".terraform", "elm-stuff", ".dart_tool",
]);

// The IGNORE_DIRS names that are build output only by CONVENTION: each is also
// an ordinary package or directory name — Go's tsc/internal/execute/build and
// a Go package `out`, Java's com.acme.build, a Rust or Go `target` module, a
// tracked `tmp/` of fixtures. Skipped by name alone, such source vanished from
// the index and every import of it dangled (typescript-go's build package, 7
// files). In a git worktree the default walk therefore keeps one that git
// tracks files in (see trackedBuildOutputDirs); the rest of IGNORE_DIRS —
// dependencies, caches, `dist` bundles — stays skipped by name.
export const BUILD_OUTPUT_DIRS = new Set(["build", "out", "target", "tmp"]);

// The BUILD_OUTPUT_DIRS-named directories under `root` (repo-relative posix)
// that hold at least one file git tracks: one `git ls-files` over the index,
// paths relative to `root`. undefined when `root` is not in a git worktree or
// git cannot run (the browser build): every such directory is then skipped by
// name, as before.
function trackedBuildOutputDirs(root: string): Set<string> | undefined {
  const specs = [...BUILD_OUTPUT_DIRS].map((d) => `:(glob)**/${d}/**`);
  const res = sh("git", ["-C", root, "ls-files", "-z", "--", ...specs]);
  if (!res.ok) return undefined;
  const dirs = new Set<string>();
  for (const path of res.stdout.split("\0")) {
    let from = 0;
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", from)) {
      if (BUILD_OUTPUT_DIRS.has(path.slice(from, slash))) dirs.add(path.slice(0, slash));
      from = slash + 1;
    }
  }
  return dirs;
}

// The VCS entry that marks a repository root: a directory for a normal clone,
// a "gitdir: <path>" FILE for a linked worktree or a submodule.
const GIT_ENTRY = ".git";
// The engine's own index dir (preload.ts's INDEX_DIR, repeated here because
// preload.ts imports this module).
const INDEX_ENTRY = ".codeindex";

function isIgnoredDirectory(name: string, ignoreDirs: Set<string>): boolean {
  // `.git` is structural, not a preference: VCS internals (objects, packs,
  // hooks) never carry signal, so it stays ignored even when a caller-supplied
  // `ignoreDirs` replaces the default set without listing it — `--ignore-dir
  // foo` used to pull thousands of loose objects into the index.
  // `.codeindex` is structural for the same reason: it is this engine's own
  // output (artifacts, pulled models, MCP memories). `--ignore-dir
  // node_modules` put it back in the scan, so search answered with
  // `.codeindex/symbols.json` and the index described itself.
  // A process killed during an atomic symbolic edit can leave the
  // `.codeindex-edit-*` directory beside the source. It contains a copy of that
  // source and must never become a duplicate phantom file in the next index,
  // even when the consumer repo has no matching .gitignore rule.
  return name === GIT_ENTRY || name === INDEX_ENTRY || ignoreDirs.has(name) || name.startsWith(".codeindex-edit-");
}

// A gitfile's mandatory opening bytes. Git's parser (read_gitfile_gently)
// compares the first 8 bytes against exactly this — verified against real git:
// `gitdir:` without the space, leading whitespace, or the line appearing
// anywhere but the start are all rejected as "invalid gitfile format".
const GITFILE_PREFIX = "gitdir: ";
// A real gitfile is one short line. The cap keeps a file that merely CARRIES the
// name `.git` — a stray archive, a truncated dump — from being read whole just
// to discover it is not a gitfile.
const MAX_GITFILE_BYTES = 4096;

// The git directory a `.git` entry in `dir` points at, or undefined when there
// is none, or when the entry is not a repository marker.
//
// Why validity is checked instead of assumed: the boundary used to trigger on
// the NAME alone, so a file named `.git` holding anything else — a truncated
// write, an unrelated file carrying the name, a dangling symlink — silently
// dropped its whole subtree from the index. Silent truncation is the one
// failure this walk does not allow.
//
// A DIRECTORY named `.git` is the git dir. A FILE is a marker only when it
// opens with `gitdir: ` (above); the rest, trailing whitespace trimmed, is the
// path. Symlinks are followed — git supports a symlinked `.git`, and a link's
// dirent is neither file nor directory, so its target decides.
//
// DELIBERATE DEVIATION: git additionally requires the TARGET to look like a
// repository (HEAD, objects/, refs/) and reports "not a git repository" when it
// does not. This walk stops at a well-formed marker whatever its target, and
// the tests pin that: a stale gitfile left by a pruned or moved worktree still
// sits on a full checkout, and indexing it would duplicate the parent's sources
// — exactly what the boundary exists to prevent.
//
// The returned dir is the COMMON one where relevant: a linked worktree's git
// dir points at the shared common dir via its `commondir` file, and that is
// where git keeps `info/` for every worktree.
function gitDirOf(dir: string, entries: readonly Dirent[]): string | undefined {
  const marker = entries.find((e) => e.name === GIT_ENTRY);
  if (!marker) return undefined;
  const path = join(dir, GIT_ENTRY);
  try {
    if (marker.isDirectory()) return path; // a plain clone — decided on the dirent, no syscall
    const st = statSync(path); // a file, or a symlink resolved through its target
    if (st.isDirectory()) return path;
    if (!st.isFile() || st.size > MAX_GITFILE_BYTES) return undefined;
    const content = readFileSync(path, "utf8");
    if (!content.startsWith(GITFILE_PREFIX)) return undefined; // not a gitfile — not a marker
    // Only the line ending is stripped, never trailing spaces or tabs: git
    // trims exactly `\n` and `\r`, so a git directory whose name ENDS in a
    // space is reachable through a gitfile — verified against real git, which
    // accepts `gitdir: <dir >` and rejects the same path trimmed. Trimming
    // whitespace here silently resolved such a repo to the wrong directory,
    // and its `info/exclude` was then never found.
    const target = content.slice(GITFILE_PREFIX.length).replace(/[\r\n]+$/, "");
    if (!target) return undefined;
    const gitDir = resolve(dir, target);
    const common = join(gitDir, "commondir");
    return existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir;
  } catch {
    return undefined;
  }
}

// This checkout's `info/exclude` — git's per-clone, never-committed ignore file
// (the walker honored only .gitignore, so local junk a developer excluded there
// was still indexed). Returns "" when absent or unreadable.
function readInfoExclude(gitDir: string | undefined): string {
  if (!gitDir) return "";
  try {
    const exclude = join(gitDir, "info", "exclude");
    return existsSync(exclude) ? readText(exclude) : "";
  } catch {
    return "";
  }
}

// The ignore rules git applies to `root`'s files from ABOVE it, when root is a
// subdirectory of a worktree: the enclosing repository's info/exclude, then
// every .gitignore from its top level down to root's parent — git's order.
// Indexing one package of a monorepo used to ignore none of them, so a root
// `*.generated.ts` or `gen/` rule left that package's generated files in.
//
// Each rule is matched against the path from the top level (`pkg/gen/c.ts`),
// which is what it was written against; its source is named relative to root
// (`../.gitignore`) for `scan --why`. Empty when root is itself a top level
// (its own .git, handled by the walk) or is in no repository.
function enclosingRules(rootReal: string): IgnoreRule[] {
  const markerAt = (dir: string): string | undefined => {
    if (!existsSync(join(dir, GIT_ENTRY))) return undefined; // the common case: one stat
    try {
      return gitDirOf(dir, readdirSync(dir, { withFileTypes: true }).filter((e) => e.name === GIT_ENTRY));
    } catch {
      return undefined;
    }
  };
  if (markerAt(rootReal)) return [];
  const above: string[] = []; // root's ancestors, nearest first, up to the top level
  let gitDir: string | undefined;
  for (let dir = rootReal, parent = dirname(dir); parent !== dir; dir = parent, parent = dirname(dir)) {
    above.push(parent);
    gitDir = markerAt(parent);
    if (gitDir) break;
  }
  if (!gitDir) return [];
  const top = above[above.length - 1]!;
  const posix = (p: string): string => p.split(sep).join("/");
  const fromTop = posix(relative(top, rootReal)) + "/";
  const fromRoot = (abs: string): string => posix(relative(rootReal, abs));
  const rules = parseGitignore(readInfoExclude(gitDir), "", fromRoot(join(gitDir, "info", "exclude")));
  for (const dir of above.reverse()) {
    const file = join(dir, ".gitignore");
    if (!existsSync(file)) continue;
    rules.push(...parseGitignore(readText(file), posix(relative(top, dir)), fromRoot(file)));
  }
  return rules.map((r) => ({
    ...r,
    test: (rel: string, base: string) => (r.test ? r.test(fromTop + rel, base) : r.re.test(fromTop + rel)),
  }));
}

// Whether a path under `root` is ignored by the rules the walk applies there,
// for a caller that did NOT walk — ripgrep, which grep runs with
// --no-ignore-parent. undefined when no .gitignore above `root` applies, i.e.
// when ripgrep's own reading of the tree's .gitignore files already is the
// walk's. Otherwise the answer follows the walk's chain for that path: the
// rules from above, then each .gitignore down to the file's directory, a
// directory ignored on the way hiding everything beneath it.
//
// Without it a search in one package of a monorepo returned hits in files the
// root .gitignore excludes — files `scan` and the JavaScript backend never see.
export function enclosingIgnoreFilter(root: string): ((rel: string) => boolean) | undefined {
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return undefined;
  }
  const above = enclosingRules(rootReal);
  if (!above.length) return undefined;
  const chains = new Map<string, readonly IgnoreRule[]>(); // dir → the rules in force inside it
  const hidden = new Map<string, boolean>([["", false]]); // dir → ignored, itself or through an ancestor
  const parentOf = (rel: string): string => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
  const chainOf = (dir: string): readonly IgnoreRule[] => {
    let chain = chains.get(dir);
    if (!chain) {
      const inherited = dir === "" ? above : chainOf(parentOf(dir));
      const file = join(rootReal, dir, ".gitignore");
      const own = existsSync(file) ? parseGitignore(readText(file), dir, dir ? `${dir}/.gitignore` : ".gitignore") : [];
      chain = own.length ? [...inherited, ...own] : inherited;
      chains.set(dir, chain);
    }
    return chain;
  };
  const dirHidden = (dir: string): boolean => {
    let verdict = hidden.get(dir);
    if (verdict === undefined) {
      const parent = parentOf(dir);
      verdict = dirHidden(parent) || isIgnored(chainOf(parent), dir, true);
      hidden.set(dir, verdict);
    }
    return verdict;
  };
  return (rel) => {
    const dir = parentOf(rel);
    return dirHidden(dir) || isIgnored(chainOf(dir), rel, false);
  };
}

// Lockfiles: huge, machine-generated, and pure noise for a code/docs question —
// they'd otherwise rank as keyword-dense "code" hits (e.g. package-lock.json
// matching a dependency name). Skipped entirely.
export const LOCKFILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb",
  "composer.lock", "cargo.lock", "poetry.lock", "pipfile.lock", "gemfile.lock", "go.sum",
  "flake.lock", "packages.lock.json", "podfile.lock", "mix.lock", "skills-lock.json",
]);

// The lock file `npx skills add <owner>/<repo>` writes at a repository root.
// That CLI vendors each skill into `.agents/skills/<name>/`, plus a copy or a
// symlink per agent (`.claude/skills/<name>`, `.cursor/skills/<name>`…), and
// records it under the lock's `skills` key. Those directories are third-party
// files versioned by the lock — the same status as vendor/ — and indexing them
// put another project's SKILL.md, reference docs and assets into search, delta
// reports and module maps. A skill the lock does not list is the repo's own,
// and stays indexed.
export const SKILLS_LOCKFILE = "skills-lock.json";

const NO_SKILLS: ReadonlySet<string> = new Set();

// The skill names `root`'s skills-lock.json records: the keys of its `skills`
// object that are a single path segment. Empty when the lock is absent,
// unreadable, not JSON, or not shaped like one — a broken lock file changes
// nothing about the walk.
export function installedSkills(root: string): ReadonlySet<string> {
  let lock: unknown;
  try {
    const text = readText(join(root, SKILLS_LOCKFILE));
    if (!text) return NO_SKILLS;
    lock = JSON.parse(text);
  } catch {
    return NO_SKILLS;
  }
  const skills = lock && typeof lock === "object" ? (lock as { skills?: unknown }).skills : undefined;
  if (!skills || typeof skills !== "object" || Array.isArray(skills)) return NO_SKILLS;
  const names = Object.keys(skills).filter((n) => n !== "." && n !== ".." && n !== "" && !/[/\\]/.test(n));
  return names.length ? new Set(names) : NO_SKILLS;
}

// Whether repo-relative posix `rel` is, or lies under, an installed skill's
// directory: `.<dir>/skills/<name>` at the root, `<name>` one of `skills`.
// Only a dot-directory at the root qualifies — where the skills CLI writes; a
// nested package's `skills/` is first-party.
export function isInstalledSkillPath(rel: string, skills: ReadonlySet<string>): boolean {
  if (!skills.size || !rel.startsWith(".")) return false;
  const [top, mid, name] = rel.split("/", 3);
  return top !== "." && top !== ".." && mid === "skills" && name !== undefined && skills.has(name);
}

// The skills-lock matcher for a caller that did not walk (ripgrep's universe,
// delta's untracked files): undefined when `root` records no installed skill.
export function installedSkillFilter(root: string): ((rel: string) => boolean) | undefined {
  const skills = installedSkills(root);
  return skills.size ? (rel) => isInstalledSkillPath(rel, skills) : undefined;
}

// Binary / non-source extensions to skip when reading file contents.
export const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns", ".svg", ".pdf", ".zip",
  ".gz", ".tar", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war", ".class", ".so", ".dylib",
  ".dll", ".exe", ".bin", ".o", ".a", ".wasm", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3",
  ".mp4", ".mov", ".avi", ".webm", ".wav", ".flac", ".ogg", ".lock", ".min.js", ".map",
]);

/** An observed exclusion. Directory contents are not enumerated. */
export interface WalkSkip {
  rel: string;
  reason: "binary-ext" | "lockfile" | "over-max-bytes" | "gitignored" | "minified" | "symlink-outside-root" | "broken-symlink" | "directory-symlink" | "file-symlink" | "ignore-dir" | "nested-repo" | "installed-skill" | "filter" | "unreadable" | "index-output";
  directory: boolean;
  size?: number;
  /** For "gitignored": the rule that decided it — its file, 1-based line, and pattern as written. */
  rule?: { source: string; line: number; pattern: string };
}

export interface WalkEntry {
  rel: string;
  abs: string;
  directory: boolean;
}

export interface WalkOptions {
  maxFileBytes?: number; // skip files larger than this (default 1 MiB)
  maxFiles?: number; // hard cap on indexed files (default: none — see DEFAULT_MAX_FILES)
  // Honor .gitignore files (root and nested, with negation/anchoring/dir-only
  // semantics — see ignore.ts). Default TRUE: an ignored file is noise for
  // every consumer; pass false to index generated/ignored trees deliberately.
  gitignore?: boolean;
  // Directory names to skip, REPLACING the default set entirely (not merging
  // with it) — except `.git` and `.codeindex`, which are skipped whatever the
  // list says.
  // IGNORE_DIRS is a public export, so consumers compose
  // `[...IGNORE_DIRS, "extra"]` — or filter it — themselves; replace is the
  // simplest contract. Deliberate scope boundary: grep.ts (the ripgrep
  // universe) and the MCP server keep the DEFAULT set — recall consumers
  // (e.g. ultrasec) consume scan/extract, not grep.
  ignoreDirs?: string[];
  /** Inventory modes opt in; source indexing retains its existing defaults. */
  includeLockfiles?: boolean;
  includeBinary?: boolean;
  includeOversize?: boolean;
  includeMinified?: boolean;
  /** Keep in-repo FILE symlinks as files of their own (skipped by default — see walk). */
  includeFileSymlinks?: boolean;
  // Keep a BUILD_OUTPUT_DIRS-named directory that git tracks files in (default
  // true; applies to the DEFAULT ignore set only — a name the caller lists in
  // `ignoreDirs` is skipped wherever it appears). False skips them by name
  // alone, as ripgrep's name-based exclusions must: grep's JS backend passes
  // it to search the same universe.
  trackedBuildDirs?: boolean;
  /** Replace the binary extension policy, e.g. to retain textual SVG. */
  binaryExtensions?: ReadonlySet<string>;
  /** Called before entering a directory or accepting a file. False prunes it. */
  filter?: (entry: WalkEntry) => boolean;
  /** Files the caller wrote itself (posix rel): left out before they count for anything, `maxFiles` included. */
  isOutput?: (rel: string) => boolean;
  /** Observe exclusions without retaining a second inventory in memory. */
  onSkip?: (entry: WalkSkip) => void;
}

export interface WalkedFile {
  rel: string; // path relative to root, posix-style
  abs: string;
  size: number;
  ext: string;
  mtimeMs: number; // last-modified ms — the stat fastpath's freshness key with size
}

export interface WalkResult {
  files: WalkedFile[];
  capped: boolean; // true when the maxFiles cap was hit and the walk stopped early
  // Files that were SEEN and rejected by the size/lockfile/binary/minified/
  // gitignore rules, plus one per nested-repository boundary the walk stopped
  // at (a subdirectory carrying its own `.git`). Ignored DIRECTORIES
  // (node_modules, gitignored trees…) are not counted — their contents were
  // never even listed.
  excluded: number;
  // The files only the size cap leaves out, in walk order: the one exclusion a
  // query has to name, because the file is source the index cannot see
  // (typescript-go's 1.4 MB checker.go). Absent when there are none.
  oversized?: { rel: string; size: number }[];
}

// The cap this walk USED to apply by default. Kept exported — it is part of the
// public surface and consumers pass it deliberately — but no longer the default:
// silently indexing 20,000 files of a 30,000-file monorepo answers questions
// about two thirds of a repo while looking like an answer about the repo. A
// caller that wants the old rail passes `maxFiles: DEFAULT_MAX_FILES`.
export const DEFAULT_MAX_FILES = 20_000;

// Recursively list source-like files under `root`, applying ignore rules. Pure
// filesystem walk — no git dependency, so it works on any directory. Returns a
// `capped` flag (never a silent truncation) so the caller can warn when a
// caller-supplied maxFiles cap stopped the walk with files still unindexed.
export function walk(root: string, opts: WalkOptions = {}): WalkResult {
  const maxFileBytes = opts.maxFileBytes ?? 1024 * 1024;
  // No cap unless the caller asks for one. `capped` therefore reports only a
  // limit the caller chose, never one the engine imposed behind their back.
  const maxFiles = opts.maxFiles ?? Infinity;
  const useGitignore = opts.gitignore !== false;
  // Effective ignored-directory set, built once: the caller's replacement when
  // given (see WalkOptions.ignoreDirs — replace, never merge), else the default.
  const ignoreDirs = opts.ignoreDirs ? new Set(opts.ignoreDirs) : IGNORE_DIRS;
  // Asked of git at most once, and only when the walk meets a build-output-
  // named directory that no .gitignore rule already excludes — a repo that
  // ignores its build output never spawns git here.
  const keepTracked = !opts.ignoreDirs && opts.trackedBuildDirs !== false;
  let tracked: Set<string> | undefined | null = null; // null: not asked yet
  const isTrackedBuildDir = (rel: string): boolean => {
    if (tracked === null) tracked = trackedBuildOutputDirs(root);
    return tracked?.has(rel) ?? false;
  };
  // The ignored-directory verdict for a directory entry. A gitignored
  // build-output dir is decided without asking git: the gitignore check below
  // would drop it anyway.
  const skipsDir = (name: string, rel: string, rules: readonly IgnoreRule[]): boolean =>
    isIgnoredDirectory(name, ignoreDirs) &&
    !(
      keepTracked &&
      BUILD_OUTPUT_DIRS.has(name) &&
      !(useGitignore && rules.length && isIgnored(rules, rel, true)) &&
      isTrackedBuildDir(rel)
    );
  const out: WalkedFile[] = [];
  let capped = false;
  let excluded = 0;
  const oversized: { rel: string; size: number }[] = [];
  const skip = (rel: string, reason: WalkSkip["reason"], directory = false, size?: number): void => {
    opts.onSkip?.({ rel, reason, directory, ...(size === undefined ? {} : { size }) });
  };
  // A gitignored skip names its deciding rule. Looked up again only when
  // someone observes skips; the walk itself needs just the verdict.
  const skipIgnored = (rel: string, rules: readonly IgnoreRule[], directory: boolean, size?: number): void => {
    if (!opts.onSkip) return;
    const rule = decidingRule(rules, rel, directory);
    opts.onSkip({
      rel,
      reason: "gitignored",
      directory,
      ...(size === undefined ? {} : { size }),
      ...(rule?.source !== undefined ? { rule: { source: rule.source, line: rule.line!, pattern: rule.pattern! } } : {}),
    });
  };

  // Containment root for the symlink-escape guard: a symlinked file or
  // directory whose real path leaves the repo must not be indexed (it would
  // read foreign content and emit citations no one can open).
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return { files: out, capped, excluded };
  }
  const contained = (real: string): boolean => isInside(rootReal, real);

  // Each frame carries the ignore-rule chain inherited from its ancestors;
  // rules from deeper .gitignore files are appended after (later rules win).
  const stack: { dir: string; rel: string; rules: readonly IgnoreRule[] }[] = [
    { dir: root, rel: "", rules: useGitignore ? enclosingRules(rootReal) : [] },
  ];
  const seenDirs = new Set<string>(); // resolved real dirs already walked
  // The skills the root's skills-lock.json installs, read once — and only when the
  // root listing shows the lock file, so a repo without one pays nothing.
  let skills = NO_SKILLS;
  walking: while (stack.length) {
    const frame = stack.pop()!;
    // This directory's subdirectories, pushed once it is listed, LAST first:
    // the stack is LIFO, so they then come off in name order. Pushed as met,
    // they were walked in reverse (c/ before b/ before a/), and a --max-files
    // cap kept the end of the alphabet.
    const subdirs: { dir: string; rel: string; rules: readonly IgnoreRule[] }[] = [];
    // Cycle guard: a directory symlink pointing at an ancestor would otherwise
    // make walk() loop, flooding the index with phantom duplicate files. Resolve
    // the real path and skip any directory we've already descended into.
    let real: string;
    try {
      real = realpathSync(frame.dir);
    } catch {
      // Said, like a file that cannot be read: a directory skipped in silence
      // left `scan --why` with nothing to explain the files missing under it.
      skip(frame.rel, "unreadable", true);
      continue;
    }
    if (seenDirs.has(real)) continue;
    seenDirs.add(real);
    if (!contained(real)) continue; // dir symlink escaping the repo
    let entries: Dirent[];
    try {
      // Sorted so the walk order — and therefore WHICH files survive a
      // maxFiles cap — is identical across filesystems and machines. Dirents
      // sort by .name under the same code-unit comparison the bare-string
      // sort used, so the order is byte-identical to the previous readdir.
      entries = readdirSync(frame.dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      skip(frame.rel, "unreadable", true); // no permission to list it (EACCES)
      continue;
    }
    // Resolved at most once per directory, and only when a `.git` entry is
    // actually listed — so an ordinary directory costs one name comparison.
    const gitDir = entries.some((e) => e.name === GIT_ENTRY) ? gitDirOf(frame.dir, entries) : undefined;
    // Nested-repository boundary: a subdirectory that IS another repo — a
    // linked worktree under .claude/worktrees/, a vendored clone, a submodule.
    // Its files belong to THAT repo's index, and walking them here produced
    // thousands of phantom duplicates of the same sources (a repo with four
    // worktrees indexed five copies of itself); git itself never lists them.
    // Structural: independent of the gitignore layer.
    if (frame.rel && gitDir) {
      excluded++;
      skip(frame.rel, "nested-repo", true);
      continue;
    }
    if (!frame.rel && entries.some((e) => e.name === SKILLS_LOCKFILE && !e.isDirectory())) skills = installedSkills(root);
    // A `.<dir>/skills` directory at the root, where an installed skill's
    // directory can be listed.
    const skillsHere = skills.size > 0 && /^\.[^/]+\/skills$/.test(frame.rel);
    let rules = frame.rules;
    if (useGitignore && !frame.rel) {
      // `.git/info/exclude` sits BEFORE every .gitignore in git's own
      // precedence (a .gitignore rule can still negate it — later rules win).
      const parsed = parseGitignore(readInfoExclude(gitDir), "", ".git/info/exclude");
      if (parsed.length) rules = [...rules, ...parsed];
    }
    if (useGitignore && entries.some((e) => e.name === ".gitignore")) {
      const source = frame.rel ? `${frame.rel}/.gitignore` : ".gitignore";
      const parsed = parseGitignore(readText(join(frame.dir, ".gitignore")), frame.rel, source);
      if (parsed.length) rules = [...rules, ...parsed];
    }
    for (const entry of entries) {
      const name = entry.name;
      const abs = join(frame.dir, name);
      const rel = frame.rel ? `${frame.rel}/${name}` : name;
      // The dirent type IS the lstat type (Node lstats internally when the
      // filesystem can't supply it), so no lstat is needed to detect links.
      const isLink = entry.isSymbolicLink();
      // The root's own `.git` entry, whatever its type: the directory is VCS
      // internals, the gitfile of a linked worktree or submodule is a one-line
      // pointer — neither is source, and git lists neither.
      if (name === GIT_ENTRY) continue;
      // A skill skills-lock.json installed: its directory, or the per-agent
      // symlink to it, is never listed (see SKILLS_LOCKFILE).
      if (skillsHere && skills.has(name) && (entry.isDirectory() || isLink)) {
        skip(rel, "installed-skill", true);
        continue;
      }
      // Ignored-directory boundary (node_modules, .git…): skip on the dirent
      // type alone — ZERO stat syscalls. A symlink reports isDirectory()
      // false on its dirent and falls through to the stat-based
      // classification below, so a link named node_modules still classifies
      // by its target exactly as before.
      if (entry.isDirectory() && skipsDir(name, rel, rules)) {
        skip(rel, "ignore-dir", true);
        continue;
      }
      let st;
      try {
        // Non-links: a single lstatSync supplies isDirectory/isFile/size/
        // mtimeMs — field-for-field what the previous statSync returned,
        // since with no link to follow the two calls are identical. Links:
        // keep the following statSync so the entry classifies by its TARGET;
        // a broken link throws here and is skipped, same as before.
        st = isLink ? statSync(abs) : lstatSync(abs);
      } catch {
        skip(rel, isLink ? "broken-symlink" : "unreadable");
        continue;
      }
      if (st.isDirectory()) {
        if (skipsDir(name, rel, rules)) { skip(rel, "ignore-dir", true); continue; }
        // An in-repo DIRECTORY symlink is skipped entirely: its target is (or
        // will be) walked under its canonical name, and letting both paths race
        // through the cycle guard would keep whichever readdir served first —
        // aliased, filesystem-order-dependent indexes. Out-of-repo links are
        // covered by the containment guard above.
        if (isLink) { skip(rel, "directory-symlink", true); continue; }
        if (useGitignore && rules.length && isIgnored(rules, rel, true)) { skipIgnored(rel, rules, true); continue; }
        if (opts.filter && !opts.filter({ rel, abs, directory: true })) { skip(rel, "filter", true); continue; }
        subdirs.push({ dir: abs, rel, rules });
        continue;
      }
      if (!st.isFile()) continue;
      const ext = extname(name).toLowerCase();
      // Ignore first so inventory clients report the user's reason, even for
      // a file that would also fail the source-indexing size/extension policy.
      let reason: WalkSkip["reason"] | undefined;
      if (useGitignore && rules.length && isIgnored(rules, rel, false)) reason = "gitignored";
      else if (opts.filter && !opts.filter({ rel, abs, directory: false })) reason = "filter";
      else if (LOCKFILES.has(name.toLowerCase()) && !opts.includeLockfiles) reason = "lockfile";
      else if ((opts.binaryExtensions ?? BINARY_EXT).has(ext) && !opts.includeBinary) reason = "binary-ext";
      // Whatever the case of the name, like the lockfile and extension tests
      // above: `LIB.MIN.JS` is as minified as `lib.min.js`, and was indexed.
      else if (/\.min\.(?:js|css)$/i.test(name) && !opts.includeMinified) reason = "minified";
      else if (cannotRead(st, abs)) reason = "unreadable";
      if (reason) {
        excluded++;
        if (reason === "gitignored") skipIgnored(rel, rules, false, st.size);
        else skip(rel, reason, false, st.size);
        continue;
      }
      // Symlink-escape guard for files (statSync above follows links). A link
      // that stays inside the repo is an ALIAS, skipped like a directory link:
      // git stores it as a one-line blob naming its target, and indexing the
      // target's content a second time under the link's path made every
      // symbol in it ambiguous (`alias.py -> main.py` gave `main` two defs, so
      // call resolution had no unique target) and doubled doc and search hits
      // (`CLAUDE.md -> AGENTS.md`). The target is indexed under its own path
      // whenever the walk keeps it. Inventories opt back in.
      if (isLink) {
        try {
          if (!contained(realpathSync(abs))) { skip(rel, "symlink-outside-root"); continue; }
        } catch {
          skip(rel, "broken-symlink");
          continue;
        }
        if (!opts.includeFileSymlinks) { skip(rel, "file-symlink"); continue; }
      }
      if (opts.isOutput?.(rel.split(sep).join("/"))) {
        skip(rel, "index-output", false, st.size);
        continue;
      }
      // Size comes after every test of what the file IS: `over-max-bytes` tells
      // the reader to raise --max-bytes, which would not index a 1.2 MB image, a
      // large lockfile or an alias. Tested first, it also put them in
      // `oversized`, whose files a query opens to look for a name.
      if (st.size > maxFileBytes && !opts.includeOversize) {
        excluded++;
        oversized.push({ rel: rel.split(sep).join("/"), size: st.size });
        skip(rel, "over-max-bytes", false, st.size);
        continue;
      }
      // The cap is enforced HERE, on kept files, so a flat directory cannot
      // silently overshoot it and `capped` is set exactly when a file was
      // actually dropped (never a silent truncation).
      if (out.length >= maxFiles) {
        capped = true;
        break walking;
      }
      out.push({ rel: rel.split(sep).join("/"), abs, size: st.size, ext, mtimeMs: st.mtimeMs });
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!);
  }
  return { files: out, capped, excluded, ...(oversized.length ? { oversized } : {}) };
}

/** Compatibility reader; use readTextEx when empty, binary and unreadable differ. */
export function readText(abs: string): string {
  return readTextEx(abs).text;
}

// Whether this process cannot read a file. Decided in the walk, not when the
// scan reads it, so every caller of the walk agrees on the file set: `scan`,
// the freshness proof and `status` alike. Found unreadable only by the read, a
// file was dropped by the scan yet counted by the walk-based proofs, and the
// index read as stale for as long as the file stayed unreadable.
//
// Most files cost no syscall: one the process owns is read by its owner bits
// (the 600 of a umask-077 tree), one it does not by its group AND other bits
// both granting it, and root reads anything. Otherwise access(2) decides,
// which knows the process's groups and ACLs. The other-bit test alone, as
// before, passed a 044 file the process owns, which POSIX denies its owner.
// Where there are no uids (Windows), the mode is all there is to read.
function cannotRead(st: { mode: number; uid: number }, abs: string): boolean {
  const uid = process.getuid?.();
  if (uid === 0) return false;
  if (uid === undefined ? (st.mode & 0o004) !== 0 : st.uid === uid ? (st.mode & 0o400) !== 0 : (st.mode & 0o044) === 0o044) return false;
  try {
    accessSync(abs, fsConstants.R_OK);
    return false;
  } catch {
    return true;
  }
}

// Whether the resolved path `real` is `rootReal` or lies beneath it. The
// separator is appended only when the root does not already end with one:
// for `/` or a drive root (`C:\\`) it made the prefix `//`, which nothing starts
// with, so every symlink inside a repository indexed from the root of a
// filesystem was read as escaping it.
export function isInside(rootReal: string, real: string): boolean {
  if (real === rootReal) return true;
  return real.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep);
}
