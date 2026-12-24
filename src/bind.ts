// The call-site binder: which declaration ONE call site reaches.
//
// graph.json's `call` edges (resolveCallEdges), `callers` (buildCallerIndex),
// `callgraph` (buildSymbolGraph) and SCIP references all ask this one binder,
// so they cannot disagree about a call. It used to be three copies of a rule
// that looked at the callee NAME only, and a name alone binds `errors.New(…)`
// to gin's `New`, `kwargs.update(…)` to a flask example's `update` view and
// `this.map.get(k)` to the enclosing `Store.get`. A call site says more than
// its name, and every extra fact here is deterministic and type-free:
//
//   * its RECEIVER: none (`f()`), the enclosing object (`self.f()`, Go's
//     receiver variable), a module the file imports (`pkg.F()`, `ns.f()`), or
//     anything else (`x.f()`);
//   * what the file's imports RENAME (`import { a as b }`, a default import,
//     `from m import a as b`) and what a barrel RE-EXPORTS;
//   * the language's own visibility rules: a Go package is its directory, a
//     Go `_test.go` file is invisible to the package's other files, a Python
//     name comes from the module's own scope or an import.
//
// Two modes. The default answers for precision: a site binds only where the
// language says it can. Recall mode (callers --recall, issue #7) keeps the
// earlier name-driven rules — local shadowing whatever the receiver, proximity
// inference everywhere, JS/TS's unique-name relaxation — on top of the new
// evidence, and labels what it found by name alone.
import type { CodeSymbol, FileRecord, RawRelation } from "./types.js";
import { UNNAMED_RECEIVER } from "./types.js";
import type { RepoScan } from "./scan.js";
import { csharpTree, MAX_CSHARP_NAME, resolveImport, type CsharpNamespace, type ResolveContext } from "./resolve.js";
import { addDef, defsOutside, familyOf, importTargets, importedDefs, pickCandidate, type DefGroup, type DefTable } from "./calls.js";
import { enclosingAmong } from "./callers.js";
import { resolveContextFor } from "./derived.js";
import { tierForPath } from "./modules.js";
import { isTestCaseFile, isTestPath } from "./tests-map.js";
import { byStr } from "./sort.js";
import { dirOf, escapeRegExp } from "./util.js";

const REFERENCE_KINDS = new Set(["reexport", "reexport-all", "default"]);

// Families whose names reach another file ONLY through what the file states:
// an import (JS/TS) or package membership (Go). A same-name match without that
// evidence is something the language itself rules out, so the default mode
// never infers there. Every other family keeps the unique-name / proximity
// inference: Ruby and PHP autoload, C links globally, a Swift module needs no
// imports — and a Python module gains names at run time (star imports,
// assignments) while `x.f()` names no class at all, so Python keeps it too,
// minus test and tail files (see isTail).
const STRICT = new Set(["js", "go"]);

// Families where a call's SHAPE says what it can reach. A bare `f()` is never
// a method (a method needs `self.f()` / `c.F()`), and `x.f()` on a variable is
// never a free function (a module-level function is reached through its
// module). JS/TS is left out on purpose: a bare-looking call there may well be
// a method (a prototype method's `this.f()` is read as bare, see readInScope).
const SHAPED = new Set(["go", "python"]);
// PHP states the first half alone: `f()` is a function's, a method always being
// written `$this->f()` or `C::f()`, while Laravel's `app()` bound to whichever
// class declares a method `app`.
const BARE_IS_FREE = new Set([...SHAPED, "php"]);

// Families where a declaration nested in a function exists inside it only. Not
// PHP, whose nested `function f` is global once the outer one has run, nor
// Ruby, whose nested `def` is the class's.
const LEXICAL = new Set(["js", "python", "rust", "csharp", "kotlin", "scala", "swift", "dart"]);

// Families where a capitalised receiver with no declared type is a TYPE by
// convention (`Path(p).resolve()`, `Repo.find()`, `new TextEncoder().encode()`):
// its call reaches that type's members or nothing. Not Go, where a capitalised
// name is as often a value (an exported field), nor C#, where a property is
// one too: there the name must be no value's (see namesType).
const TYPE_CASE = new Set(["js", "python", "java", "ruby", "rust", "kotlin", "scala", "php", "c", "swift", "dart"]);
// Families where every supertype is stated, so a type the repo does not declare
// (Java's `List`) takes no member from an interface here.
const STATED_BASES = new Set(["java", "kotlin"]);
// What a C# name may be declared as besides a type.
const VALUE_KINDS = new Set(["property", "field", "const", "event"]);
// A C# extension method: called on a value of its first parameter's type, whose
// name is captured without its namespace.
const EXTENSION = /\(\s*(?:\[[^\]]*\]\s*)*(?:(?:scoped|ref|in|readonly)\s+)*this\s+(?:(?:scoped|ref|in|readonly)\s+)*(?:[\w.:]*[.:])?(\w+)/;
const TRAIT_KINDS = new Set(["trait", "interface", "protocol"]);
// What a declaration of a receiver's name says the receiver is.
const TYPE_KINDS = new Set(["class", "struct", "interface", "trait", "enum", "type", "union", "record", "object", "protocol", "module", "namespace", "contract", "library"]);
const CALLABLE_KINDS = new Set(["function", "macro"]);
// Families where a capitalised FUNCTION is ordinary (Go's exported ones,
// C/C++'s `GetWorld()`, a `CHECK(x)` macro): a receiver naming one is the
// result of a call to it, not a type of that name.
const CAPITAL_FUNCTIONS = new Set(["go", "c"]);
// The last segment of a qualified type name (`Net::HTTPResponse`, `App.Worker`).
const lastSegment = (name: string): string => name.slice(Math.max(name.lastIndexOf(":"), name.lastIndexOf(".")) + 1);

// Families whose unit of visibility is the DIRECTORY: a file sees every
// declaration of its package mates without importing them.
const PACKAGE_DIR = new Set(["go", "java"]);

// How far a declaration the language does NOT export still reaches. Go's
// lowercase names and Java's package-private members are visible to package
// mates (gin calls `debugPrint` from 14 files); Python's leading underscore is
// a convention, so an import reaches them (`self._find_error_handler` in a
// subclass file).
// Rust's private items reach a module's descendants, which name them by path:
// `crate::helper()` from anywhere in the crate, `super::f()` from a child
// module — never by a bare name or a `use` of another module (see rustPath).
const PRIVATE_REACH: Record<string, "package" | "import" | "path"> = { go: "package", java: "package", python: "import", rust: "path" };

// Declarations no call can reach: a module or package is named, never called.
// Rust's `mod search;` beside `fn search` took every `search()` call in the file.
const NOT_CALLABLE = new Set(["mod", "module", "package", "namespace"]);

// The receiver a Rust `super::` takes inside an inline `mod { … }` block, where
// it names a scope of the enclosing file rather than its parent module; the
// scope's declaration line follows (0: the file's top level).
const INLINE_SUPER = "super\u0000inline\u0000";

// How far `super.f()` climbs the bases a file declares looking for `f`.
const MAX_BASE_HOPS = 8;

// The families whose imports name what they bring in, one path per name.
const NAMED_IMPORTS = new Set(["rust", "java", "kotlin", "scala", "python", "php"]);
const JVM = new Set(["java", "kotlin", "scala"]);
// The crates every Rust file has, unless the repo is theirs.
const RUST_STD = new Set(["std", "core", "alloc"]);
// Python's standard library, by top-level module (3.8 to 3.15).
const PYTHON_STD = new Set(
  ("abc aifc annotationlib argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii bisect builtins " +
  "bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall compression " +
  "concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal " +
  "difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch " +
  "fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http " +
  "imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox " +
  "mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib ntpath nturl2path " +
  "numbers opcode operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib " +
  "posix posixpath pprint profile profiling pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random " +
  "re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd " +
  "smtplib sndhdr socket socketserver spwd sqlite3 ssl stat statistics string stringprep struct subprocess sunau symtable " +
  "sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading time timeit tkinter token tokenize " +
  "tomllib trace traceback tracemalloc tty turtle types typing unicodedata unittest urllib uu uuid venv warnings wave " +
  "weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo").split(" "),
);

// The Rust prelude's variant names: a bare call to one is std's unless the
// file imports a local enum's variant by name.
const PRELUDE_VARIANTS = new Set(["Ok", "Err", "Some", "None"]);

// Ruby's prelude, for the names a call can only be a method's: the `?` and `!`
// methods its core classes answer to (every public one of Ruby 4.0's, without a
// `require`). `list.include?(x)` is Array's even where one class of the repo
// declares `include?`, so such a call needs a receiver that names that class.
const RUBY_CORE = new Set(
  (
    "absolute_path? add? alive? all? allbits? any? anybits? ascii_compatible? ascii_only? autoclose? autoload? " +
    "between? binmode? blockdev? capitalize! casecmp? casefold? chardev? chomp! chop! class_variable_defined? " +
    "close_on_exec? closed? collect! compact! compare_by_identity? const_defined? coredump? cover? delete! " +
    "delete? delete_prefix! delete_suffix! directory? disjoint? downcase! dst? dummy? empty? encode! end_with? " +
    "eof? eql? equal? even? exclude_end? executable? executable_real? exist? exited? file? filter! finite? " +
    "fixed_encoding? flatten! fnmatch? friday? frozen? gmt? grpowned? gsub! has_key? has_value? identical? " +
    "include? infinite? instance_of? instance_variable_defined? integer? intersect? is_a? key? kind_of? lambda? " +
    "locked? lstrip! map! match? member? merge! method_defined? monday? nan? negative? next! nil? nobits? none? " +
    "nonzero? odd? one? overlap? owned? pending_interrupt? pipe? positive? private_method_defined? proper_subset? " +
    "proper_superset? protected_method_defined? public_method_defined? readable? readable_real? real? reject! " +
    "respond_to? reverse! rotate! rstrip! saturday? scrub! select! setgid? setuid? shuffle! signaled? " +
    "singleton_class? size? slice! socket? sort! sort_by! squeeze! start_with? sticky? stop? stopped? strip! sub! " +
    "subset? succ! success? sunday? superset? swapcase! symlink? thread_variable? thursday? tr! tr_s! " +
    "transform_keys! transform_values! tty? tuesday? unicode_normalize! unicode_normalized? uniq! upcase! utc? " +
    "valid_encoding? value? wednesday? world_readable? world_writable? writable? writable_real? zero?"
  ).split(" "),
);

// C#'s everyday names, the same way: the methods of `object`, `string`, the
// collections, LINQ, `IDisposable` and the comparisons. `rows.Add(r)` is a
// list's, whatever class of the repo declares the one `Add`, unless the
// receiver names that class or the file does. What about any object answers to
// is only the class's the receiver names.
const CSHARP_OBJECT = new Set(["Equals", "GetHashCode", "GetType", "ToString", "Dispose", "DisposeAsync"]);
const CSHARP_CORE = new Set([
  ...CSHARP_OBJECT,
  ...(
    "CompareTo Compare " +
    "Add AddRange TryAdd Remove RemoveAt RemoveAll RemoveRange Clear Contains ContainsKey ContainsValue TryGetValue IndexOf Insert InsertRange " +
    "CopyTo GetEnumerator MoveNext Sort Push Pop Peek Enqueue Dequeue TryDequeue UnionWith ExceptWith IntersectWith " +
    "StartsWith EndsWith Substring Split Trim TrimStart TrimEnd Replace ToLower ToUpper ToLowerInvariant ToUpperInvariant PadLeft PadRight " +
    "Aggregate All Any Append AsEnumerable Average Cast Concat Count DefaultIfEmpty Distinct ElementAt ElementAtOrDefault Except First FirstOrDefault " +
    "GroupBy GroupJoin Intersect Join Last LastOrDefault LongCount Max MaxBy Min MinBy OfType Order OrderBy OrderByDescending Prepend Reverse " +
    "Select SelectMany SequenceEqual Single SingleOrDefault Skip SkipLast SkipWhile Sum Take TakeLast TakeWhile ThenBy ThenByDescending " +
    "ToArray ToDictionary ToHashSet ToList ToLookup Union Where Zip"
  ).split(" "),
]);

// Receivers that name the enclosing object: JS/TS/Java/C#/C++ `this`, Rust and
// Ruby `self` (recorded by both tiers), PHP's `$this` (as "this"), Python's
// `self`/`cls`.
const SELF_NAMES = new Set(["self", "cls", "this", "Self"]);

const FUNCTION_KINDS = new Set(["function", "method", "def", "constructor", "operator"]);

// How many re-export hops a barrel chain may take (`index.ts` → `sub/index.ts`
// → the declaration). Deeper chains are rare, and each hop widens the set.
const MAX_HOPS = 3;

const firstSegment = (path: string): string => /^\w*/.exec(path)![0];

// A C# method whose class is not recorded, as the regex tier gives them all.
const isOwnerless = (d: CodeSymbol): boolean => d.parent === undefined && d.kind === "method";

export interface CallSite {
  name: string;
  line: number;
  receiver?: string;
  receiverIs?: "new" | "value";
  within?: string;
}

/** What one call site binds to. `corroborated`: stated evidence (the file itself, an import, a re-export chain, package membership) backs it; false for a name-only inference. */
export interface BoundCall {
  def: CodeSymbol;
  corroborated: boolean;
}

// What a file's imports make its names mean (resolved lazily, per file).
interface FileAliases {
  // receiver name → the files that module spans (a Go package: every non-test
  // file of its directory), or null when the module lives outside the repo.
  modules: Map<string, string[] | null>;
  // bare name → the declaration it renames, and the files it comes from (null
  // when that module is outside the repo).
  // `external`: resolution said the module is outside the repo, rather than
  // failing to place it.
  // `own`: a JS/TS import under the declaration's own name. Where its module
  // does not visibly declare that name (a stub in front of the compiled files),
  // the ordinary rules still look for it.
  names: Map<string, { name: string; files: string[] | null; external?: boolean; own?: true }>;
}
const NO_ALIASES: FileAliases = { modules: new Map(), names: new Map() };

const isGoTest = (rel: string): boolean => rel.endsWith("_test.go");

// A Go import path's package name when the package is not in the repo: its
// last element, less a major-version suffix (`/v10`, `.v3`) and the `go-`
// affix convention (`go-isatty` → isatty). A guess at an external name is
// cheap to get wrong: the worst case leaves the call to the ordinary rules.
function goExternalName(spec: string): string {
  const segs = spec.split("/");
  let last = segs.pop() ?? spec;
  if ((/^v\d+$/.test(last) || last === "go") && segs.length) last = segs.pop()!;
  return last.replace(/\.v\d+$/, "").replace(/^go-/, "").replace(/[-.]go$/, "").replace(/\W/g, "");
}

// The type a header declares for `name`: a Go parameter (`c *Context`,
// `r *http.Request`) or a Python annotation (`app: "Flask"`). `type` is the
// last segment of a qualified type, `qualifier` its first (`http`) when it has
// one; undefined when the header does not say.
// `name` is escaped: a receiver may hold `$`, which unescaped is an
// end-of-input assertion — the header of `($el: Widget)` then never matched.
const declaredRe = new Map<string, RegExp>();
function declaredType(signature: string, name: string): { type: string; qualifier?: string } | undefined {
  if (!signature.includes(name)) return undefined; // the common case, without a regex
  let re = declaredRe.get(name);
  if (!re) {
    re = new RegExp(`(?:^|[(,\\s])${escapeRegExp(name)}\\s*(?::\\s*["']?|\\s+[*&]?)\\s*(?:([A-Za-z_]\\w*)\\.)?(?:[A-Za-z_]\\w*\\.)*([A-Za-z_]\\w*)`);
    if (declaredRe.size < 4096) declaredRe.set(name, re);
  }
  const m = re.exec(signature);
  return m ? { type: m[2]!, qualifier: m[1] } : undefined;
}

// A Go method's receiver variable, read off its header (`func (c *Context) …`).
function goReceiverVar(s: CodeSymbol | undefined): string | undefined {
  if (!s?.signature || s.kind !== "method") return undefined;
  return /^func\s*\(\s*([A-Za-z_]\w*)\s/.exec(s.signature)?.[1];
}

/** Where a C# type written after its namespace is declared. */
export interface CsharpType {
  files: string[]; // of its namespace, or of the one around the type it is nested in
  declared: boolean; // whether one of them declares the type
}

/**
 * Per-scan binding facts shared by every binder: import targets, re-export
 * hops, package directories and resolved import aliases. relations.ts reads
 * the same facts to bind a base-class name.
 */
export interface BindScope {
  /** The first namespace or package `rel` declares, if any. */
  namespaceOf(rel: string): string | undefined;
  /** The files `rel` imports (resolved, self-pairs dropped). */
  targets(rel: string): ReadonlySet<string> | undefined;
  /** The defs of `group` that `f` reaches through a stated import, a re-export chain or its package — never `f` itself. */
  reached<T extends CodeSymbolLike>(group: DefGroup<T> | undefined, f: FileRecord, name: string): T[];
  /** The defs of `group` declared in `files`, or re-exported by them. */
  within<T extends CodeSymbolLike>(group: DefGroup<T> | undefined, files: readonly string[], name: string): T[];
  /** Whether the JS/TS file `f` imports `name` and no import of it can be of this repo. */
  importedFromPackage(f: FileRecord, name: string): boolean;
  /** What `f`'s imports make its names mean. */
  aliases(f: FileRecord): FileAliases;
  /**
   * Where the C# type `f` writes as `within.name` is declared, `files` empty
   * when that is outside the repo. undefined when the name may be written
   * after something else than a namespace: a type, or for the `receiver` of a
   * call a value.
   */
  csharpType(f: FileRecord, within: string, name: string, use: "type" | "receiver"): CsharpType | undefined;
  /** The C# type a base list names: its own name, and the files it is in when the file says which it means. */
  csharpBase(f: FileRecord, r: RawRelation): { name: string; files?: string[] };
}

/** The fields the scope reads off a definition. */
export interface CodeSymbolLike {
  file: string;
  lang: string;
  name: string;
  parent?: string;
}

// Alias resolution depends on the scan and the resolve context only, so it is
// shared by every binder built over the same pair (a session builds several).
const aliasMemo = new WeakMap<RepoScan, { ctx: ResolveContext; files: Map<string, FileAliases> }>();

export function createBindScope(scan: RepoScan, pairs: Set<string>, ctxIn?: ResolveContext): BindScope {
  const targetsOf = importTargets(pairs);
  let byRel: Map<string, FileRecord> | undefined;
  const fileOf = (rel: string): FileRecord | undefined => (byRel ??= new Map(scan.files.map((f) => [f.rel, f]))).get(rel);

  // Barrels: files that re-export by name (`export { a } from`, Python's
  // `from .m import a as a`) or wholesale (`export * from`, and a Python
  // package `__init__.py`, whose every import is an attribute of the package).
  const barrels = new Map<string, { all: boolean; names: Set<string> }>();
  for (const f of scan.files) {
    let info = f.rel.endsWith("/__init__.py") || f.rel === "__init__.py" ? { all: true, names: new Set<string>() } : undefined;
    for (const s of f.symbols) {
      if (s.kind !== "reexport" && s.kind !== "reexport-all") continue;
      info ??= { all: false, names: new Set() };
      if (s.kind === "reexport-all") info.all = true;
      else info.names.add(s.name);
    }
    if (info) barrels.set(f.rel, info);
  }

  // The files a re-export chain from barrel `b` reaches for `name`: every
  // import of a barrel that re-exports the name (or everything), recursively.
  const hopMemo = new Map<string, Set<string>>();
  const hop = (b: string, name: string): ReadonlySet<string> => {
    const key = `${b}\u0000${name}`;
    let reached = hopMemo.get(key);
    if (reached) return reached;
    reached = new Set();
    let frontier = [b];
    for (let d = 0; d < MAX_HOPS && frontier.length; d++) {
      const next: string[] = [];
      for (const x of frontier) {
        const info = barrels.get(x);
        if (!info || !(info.all || info.names.has(name))) continue;
        for (const t of targetsOf.get(x) ?? []) {
          if (t === b || reached.has(t)) continue;
          reached.add(t);
          next.push(t);
        }
      }
      frontier = next;
    }
    hopMemo.set(key, reached);
    return reached;
  };

  // A package's files, per family and directory, sorted.
  let pkgFiles: Map<string, FileRecord[]> | undefined;
  const packageOf = (family: string, dir: string): FileRecord[] => {
    if (!pkgFiles) {
      pkgFiles = new Map();
      for (const f of scan.files) {
        const fam = familyOf(f.lang);
        if (!PACKAGE_DIR.has(fam) || f.kind !== "code") continue;
        const key = `${fam}\u0000${dirOf(f.rel)}`;
        let list = pkgFiles.get(key);
        if (!list) pkgFiles.set(key, (list = []));
        list.push(f);
      }
    }
    return pkgFiles.get(`${family}\u0000${dir}`) ?? [];
  };
  // What `f` sees as package mates: its own directory and, for Go, every
  // package it imports. Go compiles a `_test.go` file only with its own
  // package's tests, so only a test file sees one, and only its own. Kept as
  // DIRECTORIES, not files: typescript-go has 4,357 test files in one package,
  // and a set of all the others per file was 19M inserts.
  interface Mates {
    own: string;
    test: boolean;
    imported: ReadonlySet<string>; // other package dirs (Go only)
  }
  const mateMemo = new Map<string, Mates | null>();
  const matesOf = (f: FileRecord): Mates | null => {
    const family = familyOf(f.lang);
    if (!PACKAGE_DIR.has(family)) return null;
    let mates = mateMemo.get(f.rel);
    if (mates !== undefined) return mates;
    const own = dirOf(f.rel);
    const imported = new Set<string>();
    if (family === "go") {
      for (const t of targetsOf.get(f.rel) ?? []) if (t.endsWith(".go") && dirOf(t) !== own) imported.add(dirOf(t));
    }
    mateMemo.set(f.rel, (mates = { own, test: isGoTest(f.rel), imported }));
    return mates;
  };
  // Defs of `group` among `f`'s package mates. Walks the group when it is the
  // smaller side, else its per-directory index (built once per group).
  const byDirMemo = new WeakMap<object, Map<string, CodeSymbolLike[]>>();
  const defsInMates = <T extends CodeSymbolLike>(group: DefGroup<T>, f: FileRecord, m: Mates, out: T[], seen: Set<string>): void => {
    const take = (d: T, dir: string): void => {
      if (d.file === f.rel || seen.has(d.file)) return;
      if (dir === m.own ? m.test || !isGoTest(d.file) : m.imported.has(dir) && !isGoTest(d.file)) seen.add(d.file), out.push(d);
    };
    if (group.list.length <= m.imported.size + 1) {
      for (const d of group.list) take(d, dirOf(d.file));
      return;
    }
    let idx = byDirMemo.get(group) as Map<string, T[]> | undefined;
    if (!idx) {
      idx = new Map();
      for (const d of group.list) {
        const dir = dirOf(d.file);
        const list = idx.get(dir);
        if (list) list.push(d);
        else idx.set(dir, [d]);
      }
      byDirMemo.set(group, idx);
    }
    for (const d of idx.get(m.own) ?? []) take(d, m.own);
    for (const dir of m.imported) for (const d of idx.get(dir) ?? []) take(d, dir);
  };

  // Defs of `group` in `files`, walked from the smaller side.
  const defsIn = <T extends CodeSymbolLike>(group: DefGroup<T>, files: ReadonlySet<string>, out: T[], seen: Set<string>): void => {
    if (files.size < group.list.length) {
      for (const file of files) {
        const d = group.byFile.get(file);
        if (d && !seen.has(d.file)) seen.add(d.file), out.push(d);
      }
    } else {
      for (const d of group.list) if (files.has(d.file) && !seen.has(d.file)) seen.add(d.file), out.push(d);
    }
  };

  // Through a barrel: the name itself, or — for a member — its class, when
  // the barrel re-exports the class by name only.
  const viaBarrels = <T extends CodeSymbolLike>(group: DefGroup<T>, from: Iterable<string>, name: string, out: T[], seen: Set<string>): void => {
    for (const b of from) {
      const info = barrels.get(b);
      if (!info) continue;
      defsIn(group, hop(b, name), out, seen);
      if (info.all || !info.names.size) continue;
      for (const d of group.list) {
        if (d.parent && !seen.has(d.file) && info.names.has(d.parent) && hop(b, d.parent).has(d.file)) seen.add(d.file), out.push(d);
      }
    }
  };

  const reached = <T extends CodeSymbolLike>(group: DefGroup<T> | undefined, f: FileRecord, name: string): T[] => {
    if (!group) return [];
    const mates = matesOf(f);
    // A Go import pair points at ONE representative file of the package (its
    // first by name, a `_test.go` file as often as not); the package itself
    // is what the file sees, and the mates say exactly that.
    if (mates && f.lang === "go") {
      const out: T[] = [];
      defsInMates(group, f, mates, out, new Set());
      return out;
    }
    const targets = targetsOf.get(f.rel);
    const out = importedDefs(group, targets);
    const seen = new Set(out.map((d) => d.file));
    seen.add(f.rel);
    if (targets) viaBarrels(group, targets, name, out, seen);
    if (mates) defsInMates(group, f, mates, out, seen);
    return out;
  };

  const within = <T extends CodeSymbolLike>(group: DefGroup<T> | undefined, files: readonly string[], name: string): T[] => {
    if (!group) return [];
    const out: T[] = [];
    const seen = new Set<string>();
    defsIn(group, new Set(files), out, seen);
    viaBarrels(group, files, name, out, seen);
    return out;
  };

  // --- import aliases -------------------------------------------------------
  let ctx = ctxIn;
  let memo = aliasMemo.get(scan);
  const aliasFiles = (): Map<string, FileAliases> => {
    ctx ??= resolveContextFor(scan);
    if (memo?.ctx !== ctx) aliasMemo.set(scan, (memo = { ctx, files: new Map() }));
    return memo.files;
  };

  // The declaration a JS module's default export names: its own record of
  // `export default X`, the regex tier's `default` symbol, or the file-stem
  // symbol the declaration walk gives an anonymous default.
  const defaultOf = (rel: string): string | undefined => {
    const t = fileOf(rel);
    if (!t) return undefined;
    const own = t.importAliases?.find((a) => a.local === "default" && a.from === undefined);
    if (own) return own.name;
    const marked = t.symbols.find((s) => s.kind === "default");
    if (marked) return marked.name;
    const stem = rel.slice(rel.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    return t.symbols.some((s) => s.name === stem && !s.parent) ? stem : undefined;
  };

  // A Go package directory's declared name (its `package` clause).
  const goPackageName = (dir: string): string | undefined =>
    packageOf("go", dir).find((m) => !isGoTest(m.rel))?.symbols.find((s) => s.kind === "package")?.name;

  // Where the C# type `path` names is declared: the files of its namespace,
  // written from the root or from a namespace around `f`. `exact` when all of
  // the path but its last segment is that namespace, false when one more is a
  // type's. undefined when it is no namespace of the repo.
  let namespaces: CsharpNamespace | undefined;
  const csharpNamespace = (f: FileRecord, path: string): { files: string[]; exact: boolean } | undefined => {
    // An alias may stand for a path of any length, and is read again at each call.
    if (path.length > MAX_CSHARP_NAME) return undefined;
    const fromRoot = path.startsWith("global::");
    const segs = (fromRoot ? path.slice(8) : path).split(".");
    const around = [(namespaces ??= csharpTree((ctx ??= resolveContextFor(scan)).csharpNamespaces))];
    if (!fromRoot && f.pkg !== undefined && f.pkg.length <= MAX_CSHARP_NAME) {
      for (const seg of f.pkg.split(".")) {
        const inner = around.at(-1)!.within.get(seg);
        if (!inner) break;
        around.push(inner);
      }
    }
    // Each namespace around the file is left at the first segment it does not
    // hold. The bound is what no real path comes near: without it, `A.A.A…`
    // inside `A.A.A…` costs the product of the two lengths.
    let steps = 4 * (around.length + segs.length) + 256;
    for (let outer = around.length - 1; outer >= 0; outer--) {
      let at: CsharpNamespace | undefined = around[outer];
      let aboveType: CsharpNamespace | undefined;
      for (let i = 0; at && i < segs.length - 1; i++) {
        if (steps-- === 0) return undefined;
        if (i === segs.length - 2) aboveType = at;
        at = at.within.get(segs[i]!);
      }
      if (segs.length > 1 && at?.files) return { files: at.files, exact: true };
      if (segs.length > 2 && aboveType?.files) return { files: aboveType.files, exact: false };
    }
    return undefined;
  };

  // What the first segment of a qualified C# name is known to be: the names of
  // types and of values the repo declares, and the roots of the namespaces `f`
  // is in or uses.
  let csharpNames: { types: Map<string, CodeSymbol[]>; values: Set<string> } | undefined;
  const csharpDeclared = (): { types: Map<string, CodeSymbol[]>; values: Set<string> } => {
    if (csharpNames) return csharpNames;
    csharpNames = { types: new Map(), values: new Set() };
    for (const file of scan.files) {
      if (file.lang !== "csharp") continue;
      for (const s of file.symbols) {
        if (VALUE_KINDS.has(s.kind)) csharpNames.values.add(s.name);
        if (!TYPE_KINDS.has(s.kind)) continue;
        const same = csharpNames.types.get(s.name);
        if (same) same.push(s);
        else csharpNames.types.set(s.name, [s]);
      }
    }
    return csharpNames;
  };
  const csharpRoots = new Map<string, Set<string>>();
  const isNamespaceRoot = (f: FileRecord, name: string): boolean => {
    let roots = csharpRoots.get(f.rel);
    if (!roots) {
      roots = new Set(["System", "Microsoft"]);
      if (f.pkg !== undefined) roots.add(firstSegment(f.pkg));
      for (const r of f.refs) if (r.kind === "import") roots.add(firstSegment(r.spec));
      csharpRoots.set(f.rel, roots);
    }
    return roots.has(name);
  };

  const csharpType = (f: FileRecord, within: string, name: string, use: "type" | "receiver"): CsharpType | undefined => {
    // `N.Log` and `N::Log` after `using N = A.B;`.
    const [, root, rest] = /^(\w+)(?:::)?(.*)$/.exec(within)!;
    const alias = root === "global" ? undefined : f.importAliases?.find((a) => a.local === root && a.from !== undefined);
    const path = alias ? `${alias.from}${rest === "" || rest!.startsWith(".") ? "" : "."}${rest}` : within;
    const known = within.includes("::") || isNamespaceRoot(f, firstSegment(path));
    const at = csharpNamespace(f, `${path}.${name}`);
    const namespace = at && fileOf(at.files[0]!)?.pkg;
    // `A.Outer.Inner`: an Inner in an Outer. The regex tier records no parent,
    // but where each begins and ends.
    const outer = at?.exact === false ? path.slice(path.lastIndexOf(".") + 1) : undefined;
    const inNamespace = (type: string): CodeSymbol[] => (at ? (csharpDeclared().types.get(type) ?? []).filter((s) => fileOf(s.file)?.pkg === namespace) : []);
    const holds = (o: CodeSymbol, s: CodeSymbol): boolean => o.file === s.file && o !== s && o.line <= s.line && (s.endLine ?? s.line) <= (o.endLine ?? 0);
    const declared = inNamespace(name).some((s) => outer === undefined || s.parent === outer || inNamespace(outer).some((o) => holds(o, s)));
    // `Services.Log.Write()` is on the value of a property, unless Services is
    // a namespace that declares a Log and nothing says it is a property too.
    if (use === "receiver" && !known) return at?.exact === true && declared && !csharpDeclared().values.has(root!) ? { files: at.files, declared } : undefined;
    if (at && (at.exact || declared)) return { files: at.files, declared };
    // `A.Settings.Default.Save()`: on what a member of a type gives.
    if (use === "receiver" && outer !== undefined && inNamespace(outer).length) return undefined;
    // `Outer.Inner` is written after a type.
    return !known && csharpDeclared().types.has(root!) ? undefined : { files: [], declared: false };
  };

  const csharpBase = (f: FileRecord, r: RawRelation): { name: string; files?: string[] } => {
    if (r.within !== undefined) return { name: r.to, files: csharpType(f, r.within, r.to, "type")?.files };
    const alias = aliases(f).names.get(r.to);
    if (!alias) return { name: r.to };
    return { name: alias.name, files: alias.files === null ? [] : alias.files.length ? alias.files : undefined };
  };

  // The names `f` imports from outside the repo under their own name (`use
  // std::fs::File;`, `import org.x.Base;`, `from pathlib import Path`): what the
  // file then calls `File` is that one, whatever type of the repo has the name.
  // Told only where the answer is certain, since resolution also says "external"
  // of an in-repo path it cannot place: each family has its own doubt, and one
  // import of the name from inside the repo is enough to keep quiet.
  let repoNames: { packages: Set<string>; segments: Set<string>; modules: Set<string>; php: Set<string> } | undefined;
  const namesOfRepo = (): NonNullable<typeof repoNames> => {
    if (repoNames) return repoNames;
    repoNames = { packages: new Set(), segments: new Set(), modules: new Set(), php: new Set() };
    for (const file of scan.files) {
      const family = familyOf(file.lang);
      if (JVM.has(family) && file.pkg !== undefined) {
        repoNames.packages.add(file.pkg);
        for (const seg of file.pkg.split(".").slice(1)) repoNames.segments.add(seg);
      } else if (family === "python") {
        for (const seg of file.rel.replace(/\.\w+$/, "").split("/")) repoNames.modules.add(seg);
      } else if (family === "php") repoNames.php.add(file.rel.split("/").slice(-2).join("/").toLowerCase());
    }
    return repoNames;
  };
  const isOutside = (f: FileRecord, spec: string, own: ReadonlySet<string>): boolean => {
    if (resolveImport(f.rel, f.ext, spec, ctx!).kind !== "external") return false;
    switch (familyOf(f.lang)) {
      case "rust": {
        // `use kind::A;` may start at a module or an enum of this file.
        const head = spec.split("::")[0]!.trim();
        return RUST_STD.has(head) || (ctx!.rustCrates.length > 0 && !["crate", "super", "self"].includes(head) && !own.has(head));
      }
      case "java":
      case "kotlin":
      case "scala": {
        // A type of an in-repo package that no file declares may be generated;
        // Scala also names a package from the one the file is in.
        const segs = spec.split(".");
        const { packages, segments } = namesOfRepo();
        return !segments.has(segs[0]!) && !segs.some((_, i) => i > 0 && packages.has(segs.slice(0, i).join(".")));
      }
      case "python": {
        // A script's sibling (`import helper`) is found from the script's folder,
        // which comes before the standard library.
        const head = spec.split(".")[0]!;
        if (spec.startsWith(".")) return false;
        if (!namesOfRepo().modules.has(head)) return true;
        const beside = dirOf(f.rel) ? `${dirOf(f.rel)}/${head}` : head;
        return PYTHON_STD.has(head) && !ctx!.fileSet.has(`${beside}.py`) && !ctx!.fileSet.has(`${beside}.pyi`) && !ctx!.dirSet.has(beside);
      }
      case "php": {
        // Classes loaded by something else than composer's PSR-4 map.
        const segs = spec.split("\\");
        return segs.length > 1 && ctx!.phpPsr4.some((p) => p.prefix) && !namesOfRepo().php.has(`${segs.slice(-2).join("/")}.php`.toLowerCase());
      }
      default:
        return false;
    }
  };
  const outsideNames = (f: FileRecord): string[] => {
    const family = familyOf(f.lang);
    const sep = family === "rust" ? "::" : family === "php" ? "\\" : ".";
    const specs = new Map<string, string[]>(); // name → what it is imported from
    const declared = new Set(f.symbols.filter((s) => !REFERENCE_KINDS.has(s.kind)).map((s) => s.name));
    const own = new Set(declared);
    for (const r of f.refs) {
      if (r.kind !== "import" || (family === "python" && !r.soft && r.spec.includes("."))) continue;
      if (r.spec.startsWith("mod ")) {
        own.add(r.spec.slice(4).split("::").pop()!);
        continue;
      }
      const at = r.spec.lastIndexOf(sep);
      const name = r.spec.slice(at === -1 ? 0 : at + sep.length).trim();
      if (!/^\w+$/.test(name)) continue;
      // Python: `from m import x` is asked of `m`, x being no module.
      const from = family === "python" && r.soft ? r.spec.slice(0, Math.max(at, 0)) || "." : r.spec;
      specs.set(name, [...(specs.get(name) ?? []), from]);
    }
    if (family === "rust") for (const name of specs.keys()) own.add(name);
    const renamed = new Set((f.importAliases ?? []).map((a) => a.name));
    return [...specs].filter(([name, from]) => !renamed.has(name) && !declared.has(name) && from.every((spec) => isOutside(f, spec, own))).map(([name]) => name);
  };

  const aliases = (f: FileRecord): FileAliases => {
    const goFile = f.lang === "go";
    const plain = NAMED_IMPORTS.has(familyOf(f.lang)) && f.refs.length > 0;
    if (!f.importAliases?.length && !(goFile && f.refs.length) && !plain) return NO_ALIASES;
    const files = aliasFiles();
    let a = files.get(f.rel);
    if (a) return a;
    a = { modules: new Map(), names: new Map() };
    const resolved = (spec: string): string | null => {
      const r = resolveImport(f.rel, f.ext, spec, ctx!);
      return r.kind === "resolved" && r.target !== f.rel ? r.target : null;
    };
    // A Rust path from the crate itself is never outside it, even where the
    // resolver cannot place it (a crate's sources indexed without Cargo.toml).
    const external = (spec: string): boolean =>
      !(f.lang === "rust" && /^(?:crate|super|self)::/.test(spec)) && resolveImport(f.rel, f.ext, spec, ctx!).kind === "external";
    const addModule = (local: string, targets: string[] | null): void => {
      const prev = a!.modules.get(local);
      if (prev === undefined || prev === null) a!.modules.set(local, targets);
      else if (targets) a!.modules.set(local, [...new Set([...prev, ...targets])].sort(byStr));
    };
    if (goFile) {
      // Every Go import binds a qualifier: its explicit alias, else the
      // package's declared name (the directory's, for an in-repo package).
      const explicit = new Map<string, string>();
      for (const al of f.importAliases ?? []) if (al.from !== undefined) explicit.set(al.from, al.local);
      for (const ref of f.refs) {
        if (ref.kind !== "import") continue;
        const t = resolved(ref.spec);
        const dir = t === null ? undefined : dirOf(t);
        const local = explicit.get(ref.spec) ?? (dir !== undefined ? goPackageName(dir) : undefined) ?? goExternalName(ref.spec);
        addModule(local, dir !== undefined ? packageOf("go", dir).filter((m) => !isGoTest(m.rel)).map((m) => m.rel) : null);
      }
    } else {
      for (const al of f.importAliases ?? []) {
        if (al.from === undefined) continue; // the module's own `export default X`
        if (f.lang === "csharp") {
          // None when it has no namespace; null when that is not one of the repo's.
          const files = al.from.includes(".") ? (csharpNamespace(f, al.from)?.files ?? null) : [];
          if (!a.names.has(al.local)) a.names.set(al.local, { name: al.name, files, external: files === null });
          continue;
        }
        const t = resolved(al.from);
        if (al.name === "*") {
          addModule(al.local, t ? [t] : null);
          continue;
        }
        // A Rust rename of a MODULE (`use crate::util as u`) resolves to the
        // module's own file; of an item, to the file declaring it.
        if (f.lang === "rust" && t && (t.endsWith(`/${al.name}.rs`) || t.endsWith(`/${al.name}/mod.rs`) || t === `${al.name}.rs`)) {
          addModule(al.local, [t]);
          continue;
        }
        if (f.lang === "python") {
          // `from pkg import mod as m` binds a SUBMODULE when pkg/mod.py exists.
          const sub = resolved(al.from.endsWith(".") ? al.from + al.name : `${al.from}.${al.name}`);
          if (sub && sub !== t) {
            addModule(al.local, [sub]);
            continue;
          }
        }
        if (a.names.has(al.local)) continue;
        if (al.name === al.local && familyOf(f.lang) === "js") {
          if (t) a.names.set(al.local, { name: al.name, files: [t], own: true });
          else if (isPackageOutside(al.from) && external(al.from)) a.names.set(al.local, { name: al.name, files: null, external: true });
          continue;
        }
        const name = al.name === "default" ? (t ? defaultOf(t) : undefined) ?? al.local : al.name;
        a.names.set(al.local, { name, files: t ? [t] : null, ...(t ? {} : { external: external(al.from) }) });
      }
    }
    if (plain) {
      for (const name of outsideNames(f)) if (!a.names.has(name) && !a.modules.has(name)) a.names.set(name, { name, files: null, external: true });
    }
    files.set(f.rel, a);
    return a;
  };

  // Whether a JS/TS specifier is a package's, and not one of the workspace's.
  const isPackageOutside = (spec: string): boolean =>
    /^(?:node|bun|npm|jsr|https?):/.test(spec) ||
    (/^(?:@[\w.-]+\/)?[\w.-]+(?:\/|$)/.test(spec) && !spec.startsWith(".") && !ctx!.workspacePackages.some((p) => spec === p.name || spec.startsWith(`${p.name}/`)));

  // The regex tier says which names a file imports, not from which module. When
  // every module it cannot reach is a package of outside, a name none of the
  // others declares is one of theirs.
  const jsOutside = new Map<string, boolean>();
  const importedFromPackage = (f: FileRecord, name: string): boolean => {
    if (familyOf(f.lang) !== "js" || !f.importedNames?.includes(name)) return false;
    let outside = jsOutside.get(f.rel);
    if (outside === undefined) {
      ctx ??= resolveContextFor(scan);
      const unplaced = f.refs.filter((r) => r.kind === "import" && resolveImport(f.rel, f.ext, r.spec, ctx!).kind !== "resolved");
      outside = unplaced.length > 0 && unplaced.every((r) => isPackageOutside(r.spec));
      jsOutside.set(f.rel, outside);
    }
    return outside;
  };

  return { importedFromPackage, namespaceOf: (rel) => fileOf(rel)?.pkg, targets: (rel) => targetsOf.get(rel), reached, within, aliases, csharpType, csharpBase };
}

// One name's definitions, three ways. `any` keeps the first per (name, file)
// whatever it is — the pool every binder always used, and still the one for a
// family whose call shape proves nothing. `free` and `member` keep the first
// of each kind, so a file declaring both a type `Error` and a method
// `Error.Error` offers the method to `err.Error()` and the type to `Error{}`.
interface Tables {
  any: DefTable<CodeSymbol>;
  free: DefTable<CodeSymbol>;
  member: DefTable<CodeSymbol>;
}
type Pool = "any" | "free" | "member" | "member-first";
const newTables = (): Tables => ({ any: new Map(), free: new Map(), member: new Map() });
function addTo(t: Tables, s: CodeSymbol, member: boolean): void {
  addDef(t.any, s.name, s);
  addDef(member ? t.member : t.free, s.name, s);
}
// The group a call of the given pool draws from. `member-first` merges the
// two kinds, a file's member winning over its free homonym: Python's `x.f()`
// is a method call unless `x` is a module, which only an import can say.
function groupOf(t: Tables, name: string, family: string, pool: Pool): DefGroup<CodeSymbol> | undefined {
  if (pool !== "member-first") return t[pool].get(name)?.get(family);
  const member = t.member.get(name)?.get(family);
  const free = t.free.get(name)?.get(family);
  if (!member || !free) return member ?? free;
  const byFile = new Map(member.byFile);
  const list = [...member.list];
  for (const d of free.list) if (!byFile.has(d.file)) byFile.set(d.file, d), list.push(d);
  return { list, byFile };
}

export interface CallBinderOptions {
  /** Recall mode: the name-driven rules on top of the stated evidence (see the header). */
  recall?: boolean;
  /** Bind only call sites that reach one of these names (callerIndexForNames). */
  only?: ReadonlySet<string>;
  /** The resolve context the import pairs came from; the scan's own by default. */
  ctx?: ResolveContext;
}

// What one callee name resolves to under one reading; `local` when it is the
// caller's own file (a declaration line re-matched as a call then binds nothing).
interface Resolved {
  hit: BoundCall;
  local: boolean;
}

export interface CallBinder {
  /**
   * The binder for one file's call sites, or undefined when none of them can
   * reach an `only` name. `enclosing` is the declaration containing the site
   * when the caller already knows it; the binder finds it itself otherwise.
   */
  forFile(f: FileRecord): ((c: CallSite, enclosing?: CodeSymbol) => BoundCall | undefined) | undefined;
}

export function createCallBinder(scan: RepoScan, pairs: Set<string>, opts: CallBinderOptions = {}): CallBinder {
  const recall = opts.recall === true;
  const only = opts.only;
  const scope = createBindScope(scan, pairs, opts.ctx);
  // Interface-like types any type may take members from (`Cli::command()` is
  // CommandFactory's): a member declared in one, as (file, trait) — a struct
  // elsewhere may share the trait's name. Read once.
  let traits: Set<string> | undefined;
  // Every base a type states anywhere (extends, implements, a Ruby include),
  // by last segment, read once: `Child.make()` reaches `Base.make`.
  // A base comes with the files it is in, where C# says which it means: `class
  // Sub : Log` after `using Log = A.Logger;` inherits from no other Logger.
  type Bases = Map<string, readonly string[] | undefined>;
  let bases: Map<string, { name: string; files?: readonly string[] }[]> | undefined;
  let basesInFiles = false; // whether one has its files said
  const ancestorsMemo = new Map<string, Bases>();
  const ancestorsOf = (type: string): Bases => {
    const known = ancestorsMemo.get(type);
    if (known) return known;
    if (!bases) {
      bases = new Map();
      for (const file of scan.files)
        for (const r of file.relations ?? []) {
          const from = lastSegment(r.from);
          const list = bases.get(from) ?? [];
          const base = file.lang === "csharp" ? scope.csharpBase(file, r) : { name: lastSegment(r.to) };
          if (base.files) basesInFiles = true;
          list.push(base);
          bases.set(from, list);
        }
    }
    const out: Bases = new Map();
    ancestorsMemo.set(type, out);
    const queue = [type];
    while (queue.length && out.size < 32) {
      for (const { name, files } of bases.get(queue.shift()!) ?? []) {
        if (name === type) continue;
        if (!out.has(name)) out.set(name, files), queue.push(name);
        // Two types of the name are among the bases: the files of both.
        else if (files === undefined) out.set(name, undefined);
        else if (out.get(name)) out.set(name, [...new Set([...out.get(name)!, ...files])]);
      }
    }
    return out;
  };
  const basesSayFiles = (): boolean => (ancestorsOf(""), basesInFiles);
  const inTrait = (d: CodeSymbol): boolean =>
    d.parent !== undefined &&
    (traits ??= new Set(scan.files.flatMap((f) => f.symbols.filter((s) => TRAIT_KINDS.has(s.kind)).map((s) => `${f.rel}\0${s.name}`)))).has(`${d.file}\0${d.parent}`);

  // Every name a family declares, and those it gives a value, whatever their
  // visibility and whatever `only` asks for. A C# namespace's segments count as
  // values: `new Metadata.Column()` says nothing of a type `Metadata`.
  const declaredMemo = new Map<string, { names: Set<string>; values: Set<string> }>();
  const declaredIn = (family: string): { names: Set<string>; values: Set<string> } => {
    let d = declaredMemo.get(family);
    if (d) return d;
    declaredMemo.set(family, (d = { names: new Set(), values: new Set() }));
    for (const file of scan.files) {
      if (familyOf(file.lang) !== family) continue;
      for (const s of file.symbols) {
        d.names.add(s.name);
        if (VALUE_KINDS.has(s.kind)) d.values.add(s.name);
      }
      if (family === "csharp") for (const seg of file.pkg?.split(".") ?? []) d.values.add(seg);
    }
    return d;
  };

  // C#'s protected members, which `base.f()` reaches from another file.
  let protectedMembers: Map<string, CodeSymbol[]> | undefined;
  const protectedNamed = (name: string): CodeSymbol[] => {
    if (!protectedMembers) {
      protectedMembers = new Map();
      for (const file of scan.files) {
        if (familyOf(file.lang) !== "csharp") continue;
        for (const s of file.symbols) {
          if (s.exported || s.kind !== "method" || !/\bprotected\b/.test(s.signature ?? "")) continue;
          const list = protectedMembers.get(s.name);
          if (list) list.push(s);
          else protectedMembers.set(s.name, [s]);
        }
      }
    }
    return protectedMembers.get(name) ?? [];
  };

  // Declarations nested in a FUNCTION (a closure, a helper `def` inside a
  // test): they have a `parent`, but it is not a type, so they are not
  // members — a bare call reaches them, a receiver never does, and nothing
  // outside their function can name them at all. Read per file, on demand.
  let byRel: Map<string, FileRecord> | undefined;
  const fnParentsMemo = new Map<string, ReadonlySet<string>>();
  const noParents: ReadonlySet<string> = new Set();
  // The parents in `rel` that are functions, not types.
  const fnParentsOf = (rel: string): ReadonlySet<string> => {
    let parents = fnParentsMemo.get(rel);
    if (parents) return parents;
    const symbols = (byRel ??= new Map(scan.files.map((f) => [f.rel, f]))).get(rel)?.symbols ?? [];
    let set: Set<string> | undefined;
    let kindOf: Map<string, string> | undefined;
    for (const x of symbols) {
      if (x.parent === undefined) continue;
      if (!kindOf) {
        kindOf = new Map();
        for (const y of symbols) if (!kindOf.has(y.name)) kindOf.set(y.name, y.kind);
      }
      if (FUNCTION_KINDS.has(kindOf.get(x.parent) ?? "")) (set ??= new Set()).add(x.parent);
    }
    fnParentsMemo.set(rel, (parents = set ?? noParents));
    return parents;
  };
  // The file a Rust `crate::` or `super::` path names, read off the module
  // tree's layout: the crate root is the nearest `lib.rs`/`main.rs` above the
  // file (ripgrep's is `crates/core/main.rs`), a module's parent the
  // `mod.rs`, `<dir>.rs` or crate root of the directory above it. Undefined
  // when the layout says nothing, which leaves the call to the ordinary rules.
  const indexed = (rel: string): boolean => (byRel ??= new Map(scan.files.map((f) => [f.rel, f]))).has(rel);
  const firstIndexed = (dir: string, names: string[]): string | undefined =>
    names.map((n) => (dir ? `${dir}/${n}` : n)).find(indexed);
  // Cargo also makes every file directly under a target directory a crate of
  // its own: `src/bin/tool.rs`, `examples/demo.rs`, `tests/it.rs`, `benches/b.rs`.
  const crateRoot = (rel: string, base: string): boolean => {
    if (base === "lib.rs" || base === "main.rs") return true;
    const dir = dirOf(rel);
    const parent = dir.slice(dir.lastIndexOf("/") + 1);
    return parent === "examples" || parent === "tests" || parent === "benches" || (parent === "bin" && /(^|\/)src\/bin$/.test(dir));
  };
  const rustPath = (rel: string, receiver: string): string[] | undefined => {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    let found: string | undefined;
    if (crateRoot(rel, base)) {
      if (receiver === "crate") found = rel;
    } else if (receiver === "crate") {
      for (let dir = dirOf(rel); !found; dir = dirOf(dir)) {
        found = firstIndexed(dir, ["lib.rs", "main.rs"]);
        if (!dir) break;
      }
    } else {
      const parent = dirOf(base === "mod.rs" ? dirOf(rel) : rel.slice(0, -".rs".length));
      found = firstIndexed(parent, ["mod.rs", "lib.rs", "main.rs"]) ?? (parent && indexed(`${parent}.rs`) ? `${parent}.rs` : undefined);
    }
    return found === undefined ? undefined : [found];
  };
  // A method of a class that is itself local to a function is as far away.
  const inFunction = (s: CodeSymbol): boolean => {
    if (s.parent === undefined) return false;
    const functions = fnParentsOf(s.file);
    return functions.has(s.parent) || (s.parentPath !== undefined && functions.size > 0 && s.parentPath.split("/").some((p) => functions.has(p)));
  };
  const isMember = (s: CodeSymbol): boolean => s.parent !== undefined && !fnParentsOf(s.file).has(s.parent);

  // name → what another file can call by that name, per family. `exported`
  // is the table every binder always had; `hidden` holds what only a package
  // mate (Go, Java) or an importer (Python) can reach. Grouped per name on
  // first use: most names are never called, and grouping the TypeScript
  // repo's 300k declarations up front was a third of the binder's time.
  const byName = new Map<string, CodeSymbol[]>();
  for (const f of scan.files) {
    const reach = PRIVATE_REACH[familyOf(f.lang)] !== undefined;
    for (const s of f.symbols) {
      if (REFERENCE_KINDS.has(s.kind) || NOT_CALLABLE.has(s.kind) || (!s.exported && !reach)) continue;
      if (only && !only.has(s.name)) continue;
      const list = byName.get(s.name);
      if (list) list.push(s);
      else byName.set(s.name, [s]);
    }
  }
  const tablesMemo = new Map<string, { exported: Tables; hidden: Tables } | null>();
  const tablesOf = (name: string): { exported: Tables; hidden: Tables } | null => {
    let t = tablesMemo.get(name);
    if (t !== undefined) return t;
    const list = byName.get(name);
    t = null;
    if (list) {
      t = { exported: newTables(), hidden: newTables() };
      for (const s of list) {
        if (s.exported) addTo(t.exported, s, isMember(s));
        else if (!inFunction(s)) addTo(t.hidden, s, isMember(s));
      }
    }
    tablesMemo.set(name, t);
    return t;
  };
  const exportedGroup = (name: string, family: string, pool: Pool): DefGroup<CodeSymbol> | undefined => {
    const t = tablesOf(name);
    return t ? groupOf(t.exported, name, family, pool) : undefined;
  };
  const hiddenGroup = (name: string, family: string, pool: Pool): DefGroup<CodeSymbol> | undefined => {
    const t = tablesOf(name);
    return t ? groupOf(t.hidden, name, family, pool) : undefined;
  };

  // Tail material (tests, examples, docs, scripts): nothing in the product
  // depends on it without saying so in an import.
  const tailMemo = new Map<string, boolean>();
  const isTail = (rel: string): boolean => {
    let t = tailMemo.get(rel);
    if (t === undefined) tailMemo.set(rel, (t = isTestPath(rel) || tierForPath(dirOf(rel) || "(root)") === 2));
    return t;
  };
  // Whether a file is a test case, once per file. The name-inference step asks
  // it of every homonym of every unresolved callee of every file, and each
  // answer runs a handful of regexes over the path: on spring-security (6 985
  // files) that was a quarter of the whole graph build.
  const testCaseMemo = new Map<string, boolean>();
  const isTestCase = (rel: string): boolean => {
    let t = testCaseMemo.get(rel);
    if (t === undefined) testCaseMemo.set(rel, (t = isTestCaseFile(rel)));
    return t;
  };

  const forFile = (f: FileRecord): ((c: CallSite, enclosing?: CodeSymbol) => BoundCall | undefined) | undefined => {
    if (!f.calls?.length) return undefined;
    if (only && !f.calls.some((c) => only.has(c.name) || f.importAliases?.some((a) => a.local === c.name))) return undefined;
    const family = familyOf(f.lang);
    const shaped = !recall && SHAPED.has(family);
    const bareIsFree = !recall && BARE_IS_FREE.has(family);
    const hiddenReach = PRIVATE_REACH[family];

    // Own declarations, by the shape of call that can reach them. `any` keeps
    // the first of each name (recall mode's shadowing rule, and a bare call
    // where the shape proves nothing), `free` the first that is not a member,
    // `member` the first member of any type. The rest is built on first use.
    const ownAny = new Map<string, CodeSymbol>();
    const ownFree = new Map<string, CodeSymbol>();
    const ownMember = new Map<string, CodeSymbol>();
    const ownTypes = new Set<string>(); // the types this file declares members of
    const fnParents = fnParentsOf(f.rel);
    const isOwnMember = (s: CodeSymbol): boolean => s.parent !== undefined && !fnParents.has(s.parent);
    for (const s of f.symbols) {
      if (REFERENCE_KINDS.has(s.kind) || NOT_CALLABLE.has(s.kind)) continue;
      if (!ownAny.has(s.name)) ownAny.set(s.name, s);
      if (isOwnMember(s)) {
        if (!ownMember.has(s.name)) ownMember.set(s.name, s);
        ownTypes.add(s.parent!);
      } else if (!ownFree.has(s.name)) ownFree.set(s.name, s);
    }
    // The declarations nested in a function, by name, with that function's lines
    // (LEXICAL): a bare call sees one from inside only, and there it hides the
    // file's own homonym and an import's.
    type Nested = { inner: { def: CodeSymbol; from: number; to: number }[]; outer: CodeSymbol | null };
    let nested: Map<string, Nested> | undefined;
    const nestedOf = (name: string): Nested | undefined => {
      if (nested) return nested.get(name);
      nested = new Map();
      const own = f.symbols.filter((s) => !REFERENCE_KINDS.has(s.kind) && !NOT_CALLABLE.has(s.kind));
      const holders = new Map<string, CodeSymbol[]>();
      for (const s of f.symbols) {
        if (!fnParents.has(s.name) || s.endLine === undefined) continue;
        const list = holders.get(s.name);
        if (list) list.push(s);
        else holders.set(s.name, [s]);
      }
      const inside = new Set<CodeSymbol>();
      for (const s of own) {
        if (s.parent === undefined || !fnParents.has(s.parent)) continue;
        let holder: CodeSymbol | undefined;
        for (const h of holders.get(s.parent) ?? []) {
          if (h !== s && h.line <= s.line && h.endLine! >= (s.endLine ?? s.line) && (!holder || h.line >= holder.line)) holder = h;
        }
        if (!holder) continue; // its scope is not known: visible everywhere
        inside.add(s);
        const at = { def: s, from: holder.line, to: holder.endLine! };
        const known = nested.get(s.name);
        if (known) known.inner.push(at);
        else nested.set(s.name, { inner: [at], outer: null });
      }
      for (const s of own) {
        const known = nested.get(s.name);
        if (known && !known.outer && !inside.has(s) && !(bareIsFree && isOwnMember(s))) known.outer = s;
      }
      return nested.get(name);
    };
    let usable: CodeSymbol[] | undefined; // what a site's enclosing declaration may be
    let ownMemberOf: Map<string, CodeSymbol> | undefined; // `${parent}\0${name}`
    let ownTypeByLower: Map<string, string | null> | undefined;
    const memberOf = (type: string, name: string): CodeSymbol | undefined => {
      if (!ownMemberOf) {
        ownMemberOf = new Map();
        for (const s of f.symbols) {
          if (REFERENCE_KINDS.has(s.kind) || NOT_CALLABLE.has(s.kind) || !isOwnMember(s)) continue;
          const key = `${s.parent}\u0000${s.name}`;
          if (!ownMemberOf.has(key)) ownMemberOf.set(key, s);
        }
      }
      return ownMemberOf.get(`${type}\u0000${name}`);
    };
    const typeNamedLike = (receiver: string): string | null | undefined => {
      if (!ownTypes.size) return undefined;
      if (!ownTypeByLower) {
        ownTypeByLower = new Map();
        for (const t of ownTypes) {
          const k = t.toLowerCase();
          ownTypeByLower.set(k, ownTypeByLower.has(k) ? null : t);
        }
      }
      return ownTypeByLower.get(receiver.toLowerCase());
    };
    const aliases = scope.aliases(f);
    // `crate` and `super` as this Rust file's path qualifiers, where they name a file.
    let rustModules: Map<string, string[]> | undefined;
    // The file's inline `mod name { … }` blocks: inside one, `super::` names
    // the scope that block sits in — the file's top level for `#[cfg(test)]
    // mod tests` calling `super::parse`, the outer block for a nested one.
    let inlineMods: CodeSymbol[] | undefined;
    if (family === "rust") {
      for (const q of ["crate", "super"]) {
        const files = rustPath(f.rel, q);
        if (files) (rustModules ??= new Map()).set(q, files);
      }
      inlineMods = f.symbols.filter((s) => s.kind === "mod" && s.endLine !== undefined && s.endLine > s.line);
    }
    // The innermost inline mod holding `line`, as its declaration line (0: the top level).
    const modScope = (line: number): number => {
      let best = 0;
      for (const m of inlineMods ?? []) if (line > m.line && line <= m.endLine! && m.line > best) best = m.line;
      return best;
    };
    // A JS/TS/Java/Python class's base, as its `extends` relation names it.
    const baseOf = (cls: string): string | undefined => f.relations?.find((r) => r.kind === "extends" && r.from === cls)?.to;
    // The class a declaration sits in, for its `super`: its parent when that
    // states a base, else the innermost class spanning it that does — a
    // `var x = () => super.f()` in a constructor has the constructor for parent.
    const classAround = (e: CodeSymbol | undefined): string | undefined => {
      if (e === undefined) return undefined;
      if (e.parent !== undefined && baseOf(e.parent) !== undefined) return e.parent;
      let best: CodeSymbol | undefined;
      for (const s of f.symbols) {
        if (s.endLine === undefined || s.line > e.line || e.line > s.endLine || baseOf(s.name) === undefined) continue;
        if (!best || s.line > best.line) best = s;
      }
      return best?.name ?? e.parent;
    };
    // A type this file declares, found by its last segment, when that is
    // unambiguous.
    let ownByLast: Map<string, string | null> | undefined;
    const ownTypeByLast = (name: string): string | undefined => {
      if (!ownByLast) {
        ownByLast = new Map();
        for (const t of ownTypes) {
          const k = lastSegment(t);
          if (k !== t) ownByLast.set(k, ownByLast.has(k) ? null : t);
        }
      }
      return ownByLast.get(name) ?? undefined;
    };
    // The type a `this`/`self` inside `e` is: its parent when that is a type
    // this file declares, else the innermost such type around it. A local
    // inside a method (`const f = () => this.own()`) has the METHOD for its
    // parent, and `this` read as an instance of a type named `m`.
    const typeAround = (e: CodeSymbol | undefined): string | undefined => {
      if (e?.parent === undefined || ownTypes.has(e.parent)) return e?.parent;
      let best: CodeSymbol | undefined;
      for (const s of f.symbols) {
        if (s.endLine === undefined || s.line > e.line || e.line > s.endLine || !ownTypes.has(s.name)) continue;
        if (!best || s.line > best.line) best = s;
      }
      return best?.name ?? e.parent;
    };
    // What this Rust file's `use` declarations name, as `E` and `E::V`: inside
    // an enum's own file, `use self::E::*` (its spec reads "self::E") or
    // `use self::E::V` brings the variants into scope for a bare call.
    let usedPaths: Set<string> | undefined;
    const variantInScope = (d: CodeSymbol): boolean => {
      if (d.file !== f.rel || d.parent === undefined) return false;
      if (!usedPaths) {
        usedPaths = new Set();
        for (const r of f.refs) {
          if (r.kind !== "import") continue;
          const segs = r.spec.split("::");
          usedPaths.add(segs[segs.length - 1]!);
          if (segs.length > 1) usedPaths.add(`${segs[segs.length - 2]}::${segs[segs.length - 1]}`);
        }
      }
      // A `use` carries no scope here, so the prelude's names are the variant
      // only when imported by name: a glob in one fn must not turn the file's
      // every std `Ok(…)` into `E::Ok`.
      if (PRELUDE_VARIANTS.has(d.name)) return usedPaths.has(`${d.parent}::${d.name}`);
      return usedPaths.has(d.parent) || usedPaths.has(`${d.parent}::${d.name}`);
    };

    // Cross-file defs of `name` this file reaches by stated evidence.
    const corroborated = (name: string, pool: Pool): CodeSymbol[] => {
      const out = scope.reached(exportedGroup(name, family, pool), f, name);
      const priv = hiddenGroup(name, family, pool);
      if (priv && (hiddenReach === "package" || hiddenReach === "import")) {
        const seen = new Set(out.map((d) => d.file));
        for (const d of hiddenReach === "package" ? scope.reached(priv, f, name) : importedDefs(priv, scope.targets(f.rel))) {
          // A package-private def is visible to its own package only.
          if (hiddenReach === "package" && dirOf(d.file) !== dirOf(f.rel)) continue;
          if (d.file !== f.rel && !seen.has(d.file)) seen.add(d.file), out.push(d);
        }
      }
      return out;
    };
    // When the receiver names a type, its members come first: the type itself
    // (`Greeter.make()`, a declared `c *Context`), else one the receiver is
    // named after (`engine` → Engine).
    const preferParent = (list: readonly CodeSymbol[], typeHint: string | undefined, receiver: string | undefined): readonly CodeSymbol[] => {
      if (typeHint !== undefined && list.some((d) => d.parent === typeHint)) return list.filter((d) => d.parent === typeHint);
      // A module or class named with its namespace (`App.Worker`, `Net::HTTP`).
      if (typeHint !== undefined && list.some((d) => d.parent !== undefined && lastSegment(d.parent) === typeHint))
        return list.filter((d) => d.parent !== undefined && lastSegment(d.parent) === typeHint);
      const lower = receiver?.toLowerCase();
      if (lower !== undefined && list.some((d) => d.parent?.toLowerCase() === lower)) return list.filter((d) => d.parent?.toLowerCase() === lower);
      return list;
    };

    // `outside`: the receiver's declared type comes from a module outside the
    // repo (`t *testing.T`), so no declaration here is what it calls.
    type Shape = "bare" | "self" | "module" | "foreign" | "outside";
    // How a site's receiver reads: `selfType` is the type whose members this
    // file declares and the receiver is known to be; `typeHint` the type the
    // receiver names at all. A reading is shared by every site that reads the
    // same way, and memoizes what each callee name resolves to under it.
    // `typed`: the receiver itself names a type (TYPE_CASE), so only a member
    // of `typeHint` is what it calls.
    interface Reading {
      shape: Shape;
      receiver?: string;
      selfType?: string;
      typeHint?: string;
      typed?: boolean;
      built?: boolean; // typed, by `new`
      // C#: the files the type of `typeHint` (or, for a bare call, the type it
      // builds) is in, where the file says which it means.
      files?: readonly string[];
      // The class around a bare call: Ruby's, and C#'s when one of its bases has its files said.
      inside?: string;
      results: Map<string, Resolved | null>;
    }
    const reading = (shape: Shape, receiver?: string, selfType?: string, typeHint?: string, typed?: boolean): Reading =>
      ({ shape, receiver, selfType, typeHint, typed, results: new Map() });
    // What a capitalised receiver is, by what the repo declares under its
    // name: a type, a free function, a value (a constant, a field, a
    // property), or nothing the repo declares (`TextEncoder`, `Path`).
    const receiverKind = (receiver: string): "type" | "function" | "value" | "unknown" => {
      const own = ownAny.get(receiver);
      const defs = [...(own ? [own] : []), ...corroborated(receiver, "any"), ...(exportedGroup(receiver, family, "any")?.list ?? [])];
      if (defs.some((d) => TYPE_KINDS.has(d.kind))) return "type";
      if (defs.some((d) => CALLABLE_KINDS.has(d.kind) && d.parent === undefined)) return "function";
      return defs.length ? "value" : "unknown";
    };
    // Whether a receiver names a type by its language's convention: a
    // capitalised name with a lowercase letter (`API`, `RED` are constants)
    // that nothing in the repo declares as a value.
    const namesType = (receiver: string): boolean => {
      if (family === "csharp" && /^[A-Z]/.test(receiver) && /[a-z]/.test(receiver)) return !declaredIn(family).values.has(receiver);
      if (!TYPE_CASE.has(family) || !/^[A-Z]/.test(receiver) || !/[a-z]/.test(receiver)) return false;
      const kind = receiverKind(receiver);
      return kind === "type" || kind === "unknown" || (kind === "function" && !CAPITAL_FUNCTIONS.has(family));
    };
    // A receiver that is a capitalised function of the program, in a family
    // where those are ordinary: `NewChecker(cfg).Files()`, `GetWorld()->Spawn()`
    // is a call's result, not a value or type of that name.
    const functionResult = (receiver: string): boolean =>
      CAPITAL_FUNCTIONS.has(family) && /^[A-Z]/.test(receiver) && receiverKind(receiver) === "function";
    // Whether the file writes a type's name anywhere.
    let written: Set<string> | undefined;
    const mentions = (type: string): boolean =>
      (written ??= new Set([...(f.idents ?? []), ...(f.calls ?? []).flatMap((c) => (c.receiver === undefined ? c.name : [c.name, c.receiver]))])).has(type);
    const BARE = reading("bare");
    const OUTSIDE = reading("outside");
    // A member call on something with no name: some object's method, with
    // nothing to say whose. Never read through the enclosing header, and bound
    // in recall mode only (see the binder's entry point).
    const UNNAMED = reading("foreign", UNNAMED_RECEIVER);
    // Readings that depend on the receiver alone, and those that also depend on
    // the enclosing declaration (a `self`, or a SHAPED family's typed header).
    const byReceiver = new Map<string, Reading>();
    const byEnclosing = new Map<CodeSymbol | null, Map<string, Reading>>();
    const qualified = new Map<string, Reading | null>();
    const byClass = new Map<CodeSymbol | null, Reading>();
    const enclosingOf = (c: CallSite): CodeSymbol | undefined => {
      usable ??= f.symbols.filter((s) => !REFERENCE_KINDS.has(s.kind));
      return enclosingAmong(usable, c.line);
    };
    // C#: a type written after its namespace (`A.Log.Write()`, `new A.Log()`).
    // undefined when that is not what the call is on.
    const readQualified = (c: CallSite, within: string): Reading | undefined => {
      const name = c.receiver ?? c.name;
      const at = scope.csharpType(f, within, name, c.receiver === undefined || c.receiverIs === "new" ? "type" : "receiver");
      if (!at) return undefined;
      if (c.receiver === undefined) return at.files.length ? { ...reading("bare"), files: at.files } : OUTSIDE;
      // A cast to a type of outside gives a value, which has extension methods.
      if (!at.files.length && c.receiverIs !== "value") return OUTSIDE;
      if (at.files.length && !at.declared && c.receiverIs === "value") return undefined;
      if (at.declared && ownTypes.has(name) && at.files.includes(f.rel)) return reading("self", name, name, name);
      const typed = at.declared || c.receiverIs === "new" || (c.receiverIs === undefined && namesType(name));
      return { ...reading("foreign", name, undefined, name, typed), files: at.files, ...(c.receiverIs === "new" ? { built: true } : {}) };
    };
    // C#: a bare call may be on a member the class around it inherits, from a
    // base the file says which of two it is.
    const readInherited = (e: CodeSymbol | undefined): Reading => {
      const cls = classAround(e);
      return cls !== undefined && [...ancestorsOf(cls).values()].some((files) => files !== undefined) ? { ...reading("bare"), inside: cls } : BARE;
    };
    const read = (c: CallSite, enclosing: CodeSymbol | undefined): Reading => {
      let receiver = c.receiver;
      if (family === "csharp" && !recall && c.within !== undefined) {
        const key = [receiver ?? "", receiver === undefined ? c.name : "", c.receiverIs ?? "", c.within].join("\u0000");
        let r = qualified.get(key);
        if (r === undefined) qualified.set(key, (r = readQualified(c, c.within) ?? null));
        if (r) return r;
      } else if (family === "csharp" && !recall && receiver === undefined && basesSayFiles()) {
        enclosing ??= enclosingOf(c);
        let r = byClass.get(enclosing ?? null);
        if (!r) byClass.set(enclosing ?? null, (r = readInherited(enclosing)));
        return r;
      }
      if (receiver === undefined && family === "ruby" && !recall && ownTypes.size > 1) {
        enclosing ??= enclosingOf(c);
        let r = byClass.get(enclosing ?? null);
        if (!r) byClass.set(enclosing ?? null, (r = { ...reading("bare"), inside: typeAround(enclosing) }));
        return r;
      }
      if (receiver === undefined) return BARE;
      if (receiver === UNNAMED_RECEIVER) return UNNAMED;
      if (family === "rust" && receiver === "super") {
        const block = modScope(c.line);
        if (block) {
          // The scope the call's block sits in, one reading per such scope.
          receiver = `${INLINE_SUPER}${modScope(block)}`;
          if (!rustModules?.has(receiver)) (rustModules ??= new Map()).set(receiver, [f.rel]);
        }
      }
      const key = c.receiverIs ? `${receiver}\u0000${c.receiverIs}` : receiver;
      let r = byReceiver.get(key);
      if (r) return r;
      const self = (t: string | undefined): Reading => reading("self", receiver, t, t);
      // Outside Rust, `super` depends on the enclosing class: read in scope.
      if (!SELF_NAMES.has(receiver) && !(receiver === "super" && family !== "rust")) {
        if (rustModules?.has(receiver)) r = reading("module", receiver);
        else if (aliases.modules.has(receiver)) r = reading("module", receiver);
        else if (ownTypes.has(receiver)) r = self(receiver); // `Greeter.make()` next to Greeter
        // A module of this file under its last segment (Elixir's `Worker.step()`
        // inside `App.Worker`).
        else if (ownTypeByLast(receiver)) r = self(ownTypeByLast(receiver));
        // Imported from outside the repo (`from pathlib import Path`): nothing
        // here is what it calls. Only when resolution SAYS external — an
        // in-repo path it could not place is not outside.
        else if (!recall && c.receiverIs !== "value" && aliases.names.get(receiver)?.external === true) r = OUTSIDE;
        else if (!recall && functionResult(receiver)) r = UNNAMED;
        else if (!SHAPED.has(family)) {
          // A variable named after a type this file declares: `store.get()`.
          const named = typeNamedLike(receiver);
          // What a C# member or cast gives is a value, whatever its capitals.
          const type = c.receiverIs !== "value" && ((family === "csharp" && aliases.names.has(receiver)) || namesType(receiver));
          const alias = aliases.names.get(receiver);
          r = named ? self(named) : reading("foreign", receiver, undefined, alias?.name ?? receiver, type);
          if (type && alias?.files?.length) r = { ...r, files: alias.files };
        }
        if (r) {
          if (c.receiverIs === "new" && r.shape === "foreign") r = { ...r, built: true };
          byReceiver.set(key, r);
          return r;
        }
      }
      enclosing ??= enclosingOf(c);
      let inScope = byEnclosing.get(enclosing ?? null);
      if (!inScope) byEnclosing.set(enclosing ?? null, (inScope = new Map()));
      r = inScope.get(receiver);
      if (r) return r;
      r = readInScope(receiver, enclosing, self);
      inScope.set(receiver, r);
      return r;
    };
    // The part of `read` that depends on the enclosing declaration `e`.
    const readInScope = (receiver: string, e: CodeSymbol | undefined, self: (t: string | undefined) => Reading): Reading => {
      // A JS `this` with no enclosing class — a constructor function, a
      // `Widget.prototype.draw = function` — names an object only the runtime
      // knows: the call is read as the bare call it was before keyword
      // receivers were recorded, so `this.setup()` still reaches `setup`.
      // Only `this`: a JS `self` is a variable. The extractor has already
      // made a `this` that a function does not bind — an object literal's
      // method's, a module's — an unnamed receiver.
      if (receiver === "this" && family === "js" && e?.parent === undefined) return BARE;
      if (SELF_NAMES.has(receiver)) return self(typeAround(e));
      // `super.f()` (Python's `super().f()`): a member of the enclosing class's
      // base — never the override it is called from. A base this file declares
      // is read like `self`; one declared elsewhere names the type to prefer.
      if (receiver === "super") {
        const cls = classAround(e);
        // C#: the base is a named type — its members or nothing, and nothing
        // when the class states none (`object`'s). Another part may state it.
        if (family === "csharp" && cls !== undefined) {
          const stated = f.relations?.find((r) => r.kind === "extends" && r.from === cls);
          const [first] = ancestorsOf(cls);
          const { name, files } = stated ? scope.csharpBase(f, stated) : { name: first?.[0], files: first?.[1] };
          if (name === undefined || files?.length === 0) return OUTSIDE;
          const own = ownTypes.has(name) && files?.includes(f.rel) !== false;
          return { ...reading("self", receiver, own ? name : undefined, name, true), files };
        }
        const base = cls !== undefined ? baseOf(cls) : undefined;
        return base !== undefined && ownTypes.has(base) ? self(base) : reading("foreign", receiver, undefined, base);
      }
      // The enclosing header states the receiver's type: Go's method receiver
      // (`func (c *Context) …`), a parameter (`c *Context`, `app: Flask`).
      if (family === "go" && goReceiverVar(e) === receiver) return self(e!.parent);
      const d = e?.signature ? declaredType(e.signature, receiver) : undefined;
      if (d?.qualifier !== undefined && !recall && aliases.modules.get(d.qualifier) === null) return OUTSIDE;
      if (d !== undefined && d.qualifier === undefined && !recall && aliases.names.get(d.type)?.external === true) return OUTSIDE;
      if (d !== undefined && ownTypes.has(d.type)) return self(d.type);
      // A variable named after a type this file declares: `engine := New()`.
      const named = d === undefined ? typeNamedLike(receiver) : undefined;
      if (named) return self(named);
      return reading("foreign", receiver, undefined, d?.type ?? aliases.names.get(receiver)?.name ?? receiver, d === undefined && namesType(receiver));
    };

    // `scoped`: what a bare call at one line sees of this file, where that
    // depends on the line (null: nothing).
    const resolve = (name: string, how: Reading, scoped?: CodeSymbol | null): Resolved | null => {
      const { shape, receiver, selfType, typeHint } = how;
      // The type a C# variable, property or cast is named after, and its bases.
      let named: Set<string> | undefined;
      const namedAfter = (): string => how.inside ?? (typeHint ?? receiver ?? "").replace(/^_+/, "").replace(/^[a-z]/, (c) => c.toUpperCase());
      const namedTypes = (): Set<string> => (named ??= new Set([namedAfter(), ...ancestorsOf(namedAfter()).keys()]));
      // C#: a member of another type of the same name than the one meant.
      const inherited = family === "csharp" && !recall ? ancestorsOf(namedAfter()) : undefined;
      const isHomonym = (d: CodeSymbol): boolean => {
        if (!inherited) return false;
        const owner = d.parent === undefined ? undefined : lastSegment(d.parent);
        // The regex tier does not say whose a method is, only the file it is in.
        if (how.files && (owner === undefined ? how.typed === true && isOwnerless(d) : owner === typeHint)) return !how.files.includes(d.file);
        return owner !== undefined && inherited.get(owner)?.includes(d.file) === false;
      };
      // A C# extension method of a type the receiver is named after:
      // `Request.IsLocal()` for `this HttpRequest`.
      const extendsNamed = (d: CodeSymbol): boolean => {
        const of = EXTENSION.exec(d.signature ?? "")?.[1];
        return of !== undefined && typeHint !== undefined && (of.endsWith(typeHint) || typeHint.endsWith(of));
      };
      // A receiver that names a type reaches that type's members — its own,
      // or a trait's or interface's it may implement — or nothing:
      // `new TextEncoder().encode()` is no call to a free function `encode`.
      const membersOfType = (list: readonly CodeSymbol[]): CodeSymbol[] => {
        // Ruby and C++ qualify a nested type's name (`Net::HTTPResponse`).
        const own = list.filter((d) => d.parent !== undefined && lastSegment(d.parent) === typeHint);
        if (own.length) return own;
        // A member the type inherits or mixes in (`Child.make()` on Base).
        const up: Bases = typeHint !== undefined ? ancestorsOf(typeHint) : new Map();
        // C# overrides level after level: the nearest type declaring it.
        if (family === "csharp") {
          const nearest = [...up.keys()].find((t) => list.some((d) => d.parent === t));
          return list.filter((d) => nearest !== undefined && d.parent === nearest);
        }
        return list.filter((d) => d.parent !== undefined && up.has(lastSegment(d.parent)));
      };
      const prefer = (list: readonly CodeSymbol[]): readonly CodeSymbol[] => {
        if (how.inside !== undefined) {
          const nearest = [...namedTypes()].find((t) => list.some((d) => d.parent === t));
          return nearest === undefined ? list : list.filter((d) => d.parent === nearest);
        }
        if (!how.typed || recall) {
          const own = preferParent(list, typeHint, receiver);
          if (family !== "csharp" || recall || own.length < list.length) return own;
          // Of a type the receiver names, the member may be a base's.
          const nearest = [...namedTypes()].find((t) => list.some((d) => d.parent === t));
          return nearest === undefined ? own : list.filter((d) => d.parent === nearest);
        }
        if (family === "csharp") return list.filter(isOwnerless);
        const members = membersOfType(list);
        if (members.length) return members;
        if (STATED_BASES.has(family) && typeHint !== undefined && !declaredIn(family).names.has(typeHint)) return [];
        return list.filter(inTrait);
      };
      if (shape === "outside") return null;
      // One of Ruby's own names, on something that is not said to be the
      // class declaring it: `scope.include?(v)` and `Scope.new.include?(v)` name
      // Scope, `self.include?(v)` a base or a mixin of the class around it.
      const rubyCore = family === "ruby" && !recall && RUBY_CORE.has(name);
      const csharpCore = family === "csharp" && !recall && !how.typed && shape !== "bare" && CSHARP_CORE.has(name);
      const plain = (n: string): string => n.replace(/\W|_/g, "").toLowerCase();
      const saysOwner = (d: CodeSymbol): boolean => {
        if (how.typed) return true;
        if (d.parent === undefined || shape === "bare") return false;
        const owner = lastSegment(d.parent);
        if (selfType !== undefined) return ancestorsOf(selfType).has(owner);
        return plain(owner) === plain(typeHint ?? receiver ?? "");
      };
      const core = (list: readonly CodeSymbol[]): readonly CodeSymbol[] => {
        if (rubyCore) return list.filter(saysOwner);
        // The regex tier does not say whose a method is.
        if (!csharpCore || list.some(isOwnerless)) return list;
        return list.filter(
          (d) =>
            d.parent !== undefined &&
            (namedTypes().has(d.parent) || saysOwner(d) || extendsNamed(d) || (!CSHARP_OBJECT.has(name) && mentions(d.parent))),
        );
      };
      // Rust: a tuple variant is reached through its enum (`ParseResult::Ok(…)`,
      // whose receiver names the enum), bare only where its own file imports
      // the variants (variantInScope) — elsewhere a bare `Ok(…)`/`Some(…)` is
      // the prelude's. And `super::` inside an inline `mod tests { … }` names
      // the file's own items, never those of the block it sits in (a test
      // helper `fn check` calling `super::check`).
      const bareRust = family === "rust" && shape === "bare";
      const scopeLine = receiver?.startsWith(INLINE_SUPER) ? Number(receiver.slice(INLINE_SUPER.length)) : undefined;
      const reachable = (d: CodeSymbol): boolean =>
        !(bareRust && d.kind === "enum-member" && !variantInScope(d)) &&
        !(scopeLine !== undefined && (d.file !== f.rel || modScope(d.line) !== scopeLine)) &&
        !isHomonym(d);
      // 1. The file's own declaration. A bare call reaches a top-level one
      //    (any, where the shape proves nothing), a call on the enclosing
      //    object a member of its type. A call on a module or on some other
      //    object never means this file's homonym: `io.Copy` is not
      //    `Context.Copy`, `this.map.get(k)` is not `Store.get`.
      let local: CodeSymbol | undefined;
      if (recall) local = ownAny.get(name);
      else if (shape === "bare") {
        // Ruby's is on `self`: the method of the class around it, before the
        // one of that name in another class of the file.
        if (family === "ruby" && how.inside !== undefined) local = memberOf(how.inside, name);
        local ??= scoped === undefined ? (bareIsFree ? ownFree.get(name) : ownAny.get(name)) : (scoped ?? undefined);
      }
      else if (shape === "self") {
        local = selfType !== undefined ? memberOf(selfType, name) : undefined;
        // `super.f()` goes on up the bases this file declares, as far as
        // one declares `f` (vite's PluginContext → MinimalPluginContext →
        // BasicMinimalPluginContext.warn). Bounded: a cycle is not code.
        if (receiver === "super") {
          for (let t = selfType, hops = 0; !local && t !== undefined && hops < MAX_BASE_HOPS; hops++) {
            t = baseOf(t);
            if (t !== undefined && ownTypes.has(t)) local = memberOf(t, name);
            else break;
          }
        }
        // `self.f()` may reach a member a same-file base class declares; a
        // stated or named type is exact.
        if (!local && receiver !== undefined && SELF_NAMES.has(receiver)) local = ownMember.get(name);
      }
      if (local && shape === "bare" && how.files?.includes(f.rel) === false) local = undefined;
      if (local && family === "csharp" && shape !== "bare" && isHomonym(local)) local = undefined;
      if (local && !reachable(local)) {
        local = f.symbols.find((s) => s.name === name && !REFERENCE_KINDS.has(s.kind) && !NOT_CALLABLE.has(s.kind) && reachable(s));
      }
      if (local) return only && !only.has(local.name) ? null : { hit: { def: local, corroborated: true }, local: true };

      // 2. What an import renames, and where it comes from.
      let restrict: string[] | null | undefined;
      let callee = name;
      let ownName = false; // imported under its own name (FileAliases.own)
      if (shape === "bare") {
        const renamed = aliases.names.get(name);
        ownName = renamed?.own === true;
        if (how.files) restrict = [...how.files];
        else if (renamed) ({ name: callee, files: restrict } = renamed);
      } else if (shape === "module") restrict = rustModules?.get(receiver!) ?? aliases.modules.get(receiver!);
      // A Rust path to an ancestor module reaches its private items too.
      const viaPath = rustModules?.has(receiver!) === true && shape === "module";
      if (only && !only.has(callee)) return null;
      // What the call's shape can reach (SHAPED families): a bare call or a
      // module qualifier a free function or type, a call on an object a
      // member. Through some other receiver Python may still name a module it
      // imported (`sessions.X()` after `from . import sessions`), Go never —
      // every Go qualifier is a known import.
      const pool: Pool = !shaped
        ? bareIsFree && shape === "bare"
          ? "free"
          : "any"
        : shape === "bare" || shape === "module"
          ? "free"
          : shape === "self" || family === "go"
            ? "member"
            : "member-first";
      // A guess never reaches a free function through a receiver.
      const guessPool: Pool = pool === "member-first" ? "member" : pool;

      if (restrict !== undefined) {
        // The import says exactly where the name comes from — outside the repo
        // (null) binds nothing.
        if (restrict === null) {
          if (!recall) return null;
        } else {
          let hits = scope.within(exportedGroup(callee, family, pool), restrict, callee);
          if (hiddenReach === "import" || viaPath) {
            for (const d of scope.within(hiddenGroup(callee, family, pool), restrict, callee)) if (!hits.includes(d)) hits.push(d);
          }
          if (family === "rust") hits = hits.filter(reachable);
          const chosen = pickCandidate(f.rel, hits, scope.namespaceOf);
          if (chosen) return { hit: { def: chosen, corroborated: true }, local: false };
          if (hits.length || (shape === "bare" && how.files)) return null; // a proximity tie, or a type its namespace does not show
          // An in-repo module that does not visibly declare the name. JS/TS
          // and Go state every export, so nothing does; a Python module also
          // gains attributes from star imports and assignments the extractor
          // never sees, so the ordinary rules below still get a say.
          if (!recall && STRICT.has(family) && !ownName) return null;
        }
      }

      // C#: a named type's member, looked for among all of its own (the tables
      // below keep one homonym per file); else an extension method, on what
      // `new` builds or on the enclosing object's property when it is named
      // after its type (`Request.IsLocal()` for `this HttpRequest`,
      // `ClrType.IsNullable()` for `this Type`). `Assert.Contains()` is no
      // extension's.
      if (family === "csharp" && how.typed && !recall) {
        let all = (byName.get(callee) ?? []).filter((d) => d.exported && familyOf(d.lang) === family && d.file !== f.rel);
        if (receiver === "super") for (const d of protectedNamed(callee)) if (d.file !== f.rel) all.push(d);
        // `using Log = A.Logger;` and `A.Logger.X()` say which `Logger`: not one
        // of another namespace. A member of its bases may be declared anywhere.
        all = all.filter((d) => !isHomonym(d));
        let found = membersOfType(all);
        if (!found.length)
          found = all.filter((d) => (how.built === true ? EXTENSION.test(d.signature ?? "") : extendsNamed(d)));
        const firsts = [...new Map(found.map((d) => [d.file, d] as const).reverse()).values()];
        const stated = new Set(corroborated(callee, "any").map((d) => d.file));
        const imported = scope.targets(f.rel);
        const near = firsts.filter((d) => stated.has(d.file) || (!d.exported && imported?.has(d.file)));
        const tail = isTail(f.rel);
        const chosen = pickCandidate(f.rel, near.length ? near : firsts.filter((d) => !isTestCase(d.file) && (tail || !isTail(d.file))), scope.namespaceOf);
        if (chosen) return { hit: { def: chosen, corroborated: near.length > 0 }, local: false };
        // The regex tier does not say whose a method is: the steps below infer
        // among those, as they do for a variable.
        if (found.length || !all.some(isOwnerless)) return null;
      }

      // 3. Everything the file reaches by stated evidence.
      const found = corroborated(callee, pool);
      const reached = family === "rust" || family === "csharp" ? found.filter(reachable) : found;
      const stated = prefer(core(reached));
      if (stated.length) {
        const chosen = pickCandidate(f.rel, stated, scope.namespaceOf);
        return chosen ? { hit: { def: chosen, corroborated: true }, local: false } : null;
      }

      // 4. Inference by name, where the language permits it at all.
      const group = exportedGroup(callee, family, recall ? "any" : guessPool);
      if (!group) return null;
      const outside = defsOutside(group, f.rel);
      const cands = core(family === "rust" || family === "csharp" ? outside.filter(reachable) : outside);
      if (!cands.length) return null;
      let guesses: CodeSymbol[] = [...cands];
      if (recall) {
        // JS/TS: a name defined exactly once in the family (issue #7).
        if (family === "js" && cands.length !== 1) return null;
      } else {
        if (STRICT.has(family)) return null;
        const tail = isTail(f.rel);
        // Nothing calls into a test file it does not import, and the product
        // never calls into tests, examples or scripts.
        guesses = guesses.filter((d) => !isTestCase(d.file) && (tail || !isTail(d.file)));
      }
      const chosen = pickCandidate(f.rel, prefer(guesses), scope.namespaceOf);
      return chosen ? { hit: { def: chosen, corroborated: false }, local: false } : null;
    };

    return (c: CallSite, enclosing?: CodeSymbol): BoundCall | undefined => {
      const how = read(c, enclosing);
      // Nothing says whose method this is — no name, no type, no import — so
      // precision mode binds nothing: any match would be on the callee's name
      // alone (`(*self).replace(…)` reached a struct FIELD called `replace` in
      // another crate). Recall mode is the name-driven one, and still looks.
      if (how === UNNAMED && !recall) return undefined;
      let key = c.name;
      let scoped: CodeSymbol | null | undefined;
      const inner = fnParents.size && how.shape === "bare" && !recall && LEXICAL.has(family) ? nestedOf(c.name) : undefined;
      if (inner) {
        let from = 0; // of the innermost function around the call that declares it
        scoped = inner.outer;
        for (const n of inner.inner) if (c.line >= n.from && c.line <= n.to && n.from > from) (from = n.from), (scoped = n.def);
        key = `${c.name}\u0000${scoped ? scoped.line : ""}`;
      }
      let r = how.results.get(key);
      if (r === undefined) how.results.set(key, (r = resolve(c.name, how, scoped)));
      if (!r) return undefined;
      // A regex collector may re-match a declaration as a call to itself.
      if (r.local && r.hit.def.line === c.line) return undefined;
      return r.hit;
    };
  };

  return { forFile };
}
