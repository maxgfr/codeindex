// Single source of truth for the engine version the bundle reports. Kept in
// lockstep with package.json by the release pipeline. Do not edit by hand
// outside a release.
export const ENGINE_VERSION = "2.32.11";

// Bumped whenever the on-disk artifact shape changes, so a consumer can reject
// an index written by an incompatible engine instead of misreading it. The
// numbering continues ultraindex's lineage (this core was extracted from
// ultraindex 5.1.0 at schema v4): v2 added symbols.json, the `use` edge kind,
// per-symbol parent/endLine, and the extraction cache; v3 added the `call` edge
// kind, `Edge.confidence`, and `ModuleNode.community`; v4 added node centrality
// (`pagerank`/`betweenness`), the tests→code fields (`FileNode.testFile`/
// `ModuleNode.testedBy`), and symbols.json `endLine`; v5 added the
// `extends`/`implements` edge kinds (resolved inheritance) — additive, so a
// reader that switches on `kind` sees new kinds but no changed ones.
export const SCHEMA_VERSION = 5;

// Identifies the extraction engine's output shape independently of the artifact
// schema. Incremental caches key reused FileRecords on (content hash,
// EXTRACTOR_VERSION); bump this whenever symbol/import extraction changes so a
// stale cache is discarded wholesale rather than mixing old and new records. v3
// added FileRecord.calls (call-site callee names) and importedNames; v4 added
// CommonJS assignment-style JS/TS definitions (`x.y = function () {}`); v5
// populates `calls` on the regex tier too (files without an AST grammar), so
// caller indexes work without the wasm sidecar; v6 added call-site `receiver`
// (the immediate receiver of a qualified call, both tiers) and JS/TS export
// parity with ultradoc (CJS `exports.foo =` / `module.exports = {…}` named
// exports, `export { a, b as c }` local marking, anonymous `export default`
// named after the file stem, `export default Foo` marking the declaration);
// v7 makes an export-alias symbol (`export { b as c }`) mirror the aliased
// local declaration's own kind (e.g. "function") instead of the generic
// "reexport" when it resolves in-file. v8 fixes the C/C++ regex tier
// reporting a function DEFINITION as a call to itself (`void load(void) {`
// yielding a spurious call `load@<defline>`, found during the ultrasec
// consumer migration) by excluding, from call candidates, only the
// definition's own token on its definition line — not every occurrence of
// that name+line pair, which would also drop genuine same-line calls (dense
// one-liners packing several definitions, one-line recursion); v9 makes a
// resolved export-alias symbol also cite the original declaration's own line
// (and endLine, when the AST tier populated one) instead of the export
// statement's line — a citation-precision fix (issue #9) for consumers
// (ultradoc) that use file:line as evidence; v10 stops the regex tier
// emitting a spurious exported class symbol named "extends" for
// `export default class extends Base {}` (issue #11) — the file-stem
// default symbol is unchanged; v11 raises AST extraction fidelity across
// every grammar — type MEMBERS that no `defs` entry covered (TypeScript
// interface members, class fields and every `declare`/`.d.ts` declaration,
// Rust trait method signatures and struct fields, Go interface method sets
// and struct fields, Java/C#/PHP fields and class constants, enum members
// everywhere), qualified parents for Rust `impl` blocks and Go method
// receivers (which previously surfaced their methods as unparented top-level
// symbols), declarations nested inside function bodies, `CodeSymbol.doc` (the
// declaration's own doc comment) and `parentPath`, `signature` widened from
// the first physical line to the COMPLETE declaration header, and the
// visibility fixes that follow from it (an annotated Java method is no longer
// read as private, PHP honours `private`, C++ honours `private:` sections,
// TypeScript honours `private`/`protected` members, and a local declared
// inside a function body is never reported as exported). v12 closes two gaps
// the universal-ctags differential pointed at: the AST walk now descends
// through `parenthesized_expression`, so declarations inside an IIFE
// (`(function () { … })()` — browser scripts, UMD and loader bundles, whose
// whole content sits in one) stop being invisible; and the JS/TS regex tier
// extracts a module-level `const`/`let`/`var` bound to a value, which the AST
// tier already indexed, so the fallback tier no longer answers "no such
// symbol" for every module constant. That rule alone is anchored at column 0:
// a line scanner cannot see scope, and matching indented bindings would report
// every in-function local as a declaration.
// v13 adds FileRecord.literals — literal VALUES kept verbatim with their line.
// Both tiers already walked every string literal, but fed it to `addTerms`,
// which subtokenizes into a Set: "/api/v2/users" became {api, v2, users} and
// the value, the line and the multiplicity were gone. Nothing downstream could
// answer "this exact value appears in N files, and is a constant already
// holding it" — the question behind every un-centralized route, storage key or
// threshold. Config files (JSON/YAML/TOML) get the same collector, because the
// dangerous duplications are the ones that cross a language boundary where no
// compiler is looking.
// v15 folds the extraction fixes of one integration round: declarations the
// AST walk dropped or misread (multi-name declarations, `__all__`, Ruby
// singleton classes, Elixir guards, Lua table members, TS/PHP promoted
// parameters, C++ out-of-line owners), one-line signatures with no comment or
// body, source-order call caps and one-letter callees, Python and non-leaf
// string literals; imports scanned from code only on both tiers, with soft
// refs for `from pkg import name` and Kotlin/Scala/Dart/Lua/shell/Elixir
// specifiers plus Rust `#[path]` modules; FileRecord.importAliases and
// FileRecord.generated (minified files and bundles); Vue/Svelte/Astro script
// extraction; regex-tier docs and spans; reStructuredText docs; file
// summaries that skip licenses; and UTF-8 decoding of files holding a literal
// U+FFFD.
// v16 folds the review of 2026-10: records extracted without the grammars a
// .vue/.svelte/.astro or C++ header needs are no longer reused once they load,
// regex-tier call collection and import extraction were rewritten (same
// answers, linear), and the fixes to resolution, the graph and markdown links
// that follow — an older cache holds records none of them produced.
// v17: the per-file call-site cap went from 512 to 8192 and a capped record
// says so (callsCapped); a line calling one name on two receivers keeps both
// sites; Rust `crate::`/`super::` calls carry their path as the receiver.
// v18: a method called on a Go composite literal (`T{…}.M()`) takes the
// literal's type as its receiver, where it read an identifier inside the body.
// v19: a call on a receiver named with `$` (`$el.render()`, `clicks$.subscribe()`),
// on a JS private field (`this.#cache.get()`) or on a Ruby instance/class
// variable (`@repo.save`) keeps that receiver at the AST tier, where it was
// recorded as a bare call.
// v20: a call on a receiver that has no name (`'a,b'.split(',')`,
// `items[0].run()`, `', '.join(parts)`, a chained `.then()` on its own line)
// carries UNNAMED_RECEIVER instead of no receiver, on both tiers; a call on the
// keyword `this`/`self` (JS/TS, Java, C#, C++, Ruby, Rust) keeps it as its
// receiver at the AST tier; the regex tier reads the receiver of `a?.b()` and
// `a!.b()`.
// v21: FileRecord.lines no longer counts the newline that ends the last line as
// the start of another ("a\n" is 1 line, not 2).
// v22: a receiver is named only from an identifier, a member's last segment or
// what a construction builds (`new Thing(c).go()` → "Thing", Python's
// `Parser(t).parse()` → "Parser"), "?" otherwise; a C# generic call is named
// for its method, not its type argument (`x.Get<Widget>()` → Get), a Java/C#
// `new List<T>()` for its type; Go's `pkg.Fn[T](x)` is a call; the regex tier
// no longer starts a call name inside a word; a prose word keeps its combining
// marks (a Devanagari word is one term, not its letters).
// v23: prose terms in Han, kana or Hangul are overlapping bigrams (a lone
// character kept as itself), where a whole unspaced CJK sentence was one term.
// v24: `.prisma` files are the `prisma` language, extracted by a scanner of
// their own (lang/prisma.ts): models, views and composite types as structs,
// enums, their fields and values as members, `///` docs, and each field typed
// by another block as a reference site (`calls`) of that block. They were
// `other` files with no symbols.
// v25: a callee computed from a key or held by a variable (`this[kind](x)`,
// `HANDLERS[kind]()`, PHP's `$callback()`, a shell's `$cmd arg`) is no longer
// recorded as a call to a function named after the key or the variable.
// v26: declarations inside a statement or an unnamed namespace, in the languages
// whose walk stopped above them: PHP (`namespace Foo { … }`, `if (! function_exists
// ('x')) { … }`), Ruby (`if`, `rescue`, `included do`), Lua and shell branches,
// C/C++ `#else`, C++ `namespace { … }`, Python loops, Elixir `else`. A Ruby
// `include` in a method body no longer makes the method implement the module,
// nor `class X < Struct.new(…)` extend `new`.
// v27: a call keeps any name a declaration may have: Ruby's and Elixir's
// `valid?` and `save!`, JS's `$fetch()` and `this.#own()`, Unicode names, a
// shell's `my-fn`. Only ASCII words were recorded, so those had no callers.
// v28: PHP's `require`/`include` is read where an expression starts, no longer
// inside a string or a comment (`'require', 'x'`, `"composer require " . 'x'`).
// v29: a Go import is read from the import declarations alone, no longer from
// the example in a package's doc comment or from a raw string.
// v30: C# `using X = A.B;` is recorded as an import alias, its calls say when a
// capitalised receiver is a value or built by `new` (`receiverIs`), a call and a
// base say which namespace a type is written after (`within`), a regex-tier
// `new A.B()` has no receiver, `base.f()` has the receiver `super`, and the
// part of a file its grammar cannot parse still gives its declarations; PHP's
// `require` is read wherever it is code (`case require`, `RETURN require`), not
// in a string or a shell command that quotes one.
// v31: what a method declares in its body is a symbol in Java and Scala (types,
// Scala's `def`s) and C# (local functions, a file's top-level ones too), as in
// the other languages. `#include <x>` is a soft ref. A bare Ruby name that the
// file declares and no variable has is a call (`normalize`, `save if ready`).
// v32: the path of PHP's `include "l'été.php"` holds the other quote, or its own
// escaped; it was cut there, and the next include was lost.
// v33: C#'s `using global::A.B;` is an import of A.B.
// v34: a Rust `use super::x` inside an inline module is read from that module:
// it named the file's parent, and is the file's own `x`. Imports quoted in the
// comments and heredocs of ten more languages are no longer read. `mod child;`
// inside `mod outer { … }` is `mod outer::child`. `importAliases` holds the JS/TS
// named imports that keep their name.
export const EXTRACTOR_VERSION = 34;

// The receiver of a call made ON something that has no simple name: a literal,
// a subscript, a parenthesised expression, the result of a constructor. It says
// "this is a member call" where an absent receiver says "this is a bare call" —
// the difference between binding nothing and binding a same-file function that
// merely shares the method's name. Never a valid identifier in any language.
export const UNNAMED_RECEIVER = "?";

// How a file is classified. `code` gets symbol/import extraction; `doc` gets
// link/heading extraction; the rest are catalogued but not deeply parsed.
export type FileKind = "code" | "doc" | "config" | "asset" | "other";

// Edge kinds in the link-graph. `contains` is the module→member hierarchy;
// `doc-link` a markdown link; `import` a resolved local code import; `call` a
// resolved cross-file function/method/constructor call (a global second pass over
// collected call sites); `extends`/`implements` a resolved inheritance relation
// (a subclass to its base, a type to the interface/trait it provides); `use` a
// code file referencing another file's unique exported symbol (AST-derived,
// suppressed when an `import` or `call` edge already covers the same pair);
// `mention` a doc naming an exported symbol.
export type EdgeKind = "contains" | "doc-link" | "import" | "call" | "extends" | "implements" | "use" | "mention";

// Dependency tier: 0 = foundations (types, utils, config), 1 = features,
// 2 = tail (tests, docs, examples, scripts).
export type Tier = 0 | 1 | 2;

// A symbol extracted deterministically from source (no LLM). Shape matches the
// lifted lang/* extractors.
export interface CodeSymbol {
  name: string;
  kind: string; // function | class | method | const | type | interface | enum | struct | trait | def
  file: string; // relative to repo root
  line: number; // 1-based
  endLine?: number; // 1-based end of the declaration (AST tier; regex tier: brace languages, when safe)
  parent?: string; // enclosing symbol name for a nested member (AST extractor only)
  // Full ancestor path ("Scheduler/dispatch") for a symbol nested two or more
  // levels deep — a closure inside a method. Absent when it would only repeat
  // `parent`, so a plain type member carries no redundant field.
  parentPath?: string;
  // The COMPLETE declaration header (parameters, defaults, return type),
  // whitespace-collapsed and capped — not the first physical line, which any
  // formatter's line wrap reduced to `async send(`. AST extractor only; the
  // regex tier still reports the matched line.
  signature?: string;
  // The declaration's own doc comment, reduced to one sentence: JSDoc, `///`
  // rustdoc, godoc, javadoc, C# XML docs, or a Python docstring. Absent when
  // the declaration is undocumented. The regex tier reads comments above only.
  doc?: string;
  exported: boolean;
  lang: string;
}

// A raw, UNRESOLVED outbound reference found in a file: a markdown link target,
// or an import specifier as written. Resolution to a real file happens later in
// the graph builder, which is where language/path context lives.
export interface RawRef {
  kind: "doc-link" | "import";
  spec: string; // the target/specifier exactly as written
  /** Speculative ref: an edge when it resolves to an in-repo file, otherwise dropped silently (never external, never dangling). */
  soft?: true;
}

// A literal VALUE as written, kept verbatim. `terms` destroys exactly this:
// it subtokenizes into a Set, so the value, its position and how often it
// recurs are all lost. Duplication analysis needs all three.
//
// `regex` covers a syntax a string scanner cannot see at all — `/\/avis-cse\//`
// in a test assertion is the same route as the quoted literal next to it. The
// pattern is stored as written and never interpreted; its presence is enough to
// tie the call site to the value family.
export interface CodeLiteral {
  value: string; // the literal's inner text, quotes/delimiters stripped
  line: number; // 1-based
  kind: "string" | "number" | "regex";
}

// One occurrence of a duplicated value. `holder` names the exported constant
// whose declaration span contains it — i.e. this occurrence DEFINES the value
// rather than restating it.
export interface LiteralSite {
  file: string;
  line: number;
  holder?: string;
  // False when the holder is module-private. That is the sharper finding, not
  // the milder one: the value has an owner that no other file can import, so
  // every other site was forced to duplicate it. The fix is "export it, then
  // import it", not "import it".
  holderExported?: boolean;
}

// A value with no single source of truth. Tiers are labeled rather than scored,
// the same doctrine `deadcode` uses: `competing` (two or more exported
// constants hold it), `bypassed` (one holds it, other files rewrite it),
// `uncentralized` (nothing holds it). See literals.ts for the full rationale.
export interface LiteralDuplication {
  value: string;
  kind: CodeLiteral["kind"];
  tier: "uncentralized" | "bypassed" | "competing";
  holders: LiteralSite[];
  literals: LiteralSite[];
  files: number;
  count: number;
}

// An inheritance relation stated by a declaration, with both ends as bare type
// NAMES — resolution to files happens later (src/relations.ts), where the
// repo-wide symbol table lives. `extends` is a superclass or a supertrait/
// superinterface; `implements` is a trait/interface/mixin the type provides.
// Languages whose syntax does not distinguish the two (C#, Scala's `with`,
// Go embedding) report their best syntactic reading, which resolution corrects
// against the target's actual kind.
export interface RawRelation {
  kind: "extends" | "implements";
  from: string; // the declaring type's name
  to: string; // the base/interface name as written (last qualified segment)
  line: number; // 1-based line of the declaration stating it
  within?: string; // C#: what `to` is written after ("A.B" for `class X : A.B.Log`)
}

// A name a file's imports bind to something declared elsewhere under ANOTHER
// name — what makes `salute("a")` (after `import { greet as salute }`) a call
// to `greet`. `name` is the imported name, `"*"` for the module itself (a JS
// namespace import, Python `import a.b as c`, a Go package alias) or
// `"default"` for a JS default import. `from` is the specifier as written;
// absent only on the entry `{ local: "default", name: X }` that records a JS
// module's own `export default X`.
export interface ImportAlias {
  local: string;
  name: string;
  from?: string;
}

// Everything extracted from one file in a single pass. The unit the graph and
// renderers consume; nothing here requires the model.
export interface FileRecord {
  rel: string; // posix path relative to repo root
  ext: string;
  size: number;
  lines: number;
  hash: string; // sha1 of content — the staleness oracle
  kind: FileKind;
  lang: string;
  title?: string; // markdown H1, or basename for code
  summary?: string; // one-line: first doc paragraph / top doc-comment
  headings: string[]; // markdown section headings
  symbols: CodeSymbol[]; // declared symbols (capped per file)
  refs: RawRef[]; // unresolved outbound links/imports
  pkg?: string; // Java: the file's `package` declaration — anchors source roots
  idents?: string[]; // distinctive identifiers referenced (transient — feeds `use` edges, not persisted)
  // Unresolved call-site callee names (deduped by name+line+receiver, `within` included, sorted by
  // name, line then receiver; cap 8192, where a capped file keeps one site per
  // distinct callee first — see capCallSites — and sets `callsCapped`). Transient-ish: consumed by the graph builder's
  // global call resolution pass, not surfaced in the graph itself. `receiver`
  // is the simple name of the IMMEDIATE receiver of a qualified call —
  // `axios.get(...)` → {name: "get", receiver: "axios"}, `a.b.c(...)` →
  // {name: "c", receiver: "b"}
  // — UNNAMED_RECEIVER for a receiver with no name (`'a,b'.split(',')`,
  // `items[0].run()`), and
  // — absent for a bare call (`get()`) or a computed/complex receiver
  // (`fetch().then(...)`). Receiver-gated sink catalogs (ultrasec) key on it.
  // `receiverIs` (C#) says a capitalised receiver is no type's name, as it may
  // be in `Assert.Equal()`: a construction (`new`), or the value of a member
  // (`x.Services.Add()`) or a cast. `within` (C#) is what the type is written
  // after, its namespace as a rule: "A.B" for `A.B.Log.Write()` and for
  // `new A.B.Log()`, whose name alone may be another namespace's too.
  calls?: { name: string; line: number; receiver?: string; receiverIs?: "new" | "value"; within?: string }[];
  // JS/TS named-import bindings (cap 256, deduped, sorted) — feeds the JS/TS
  // import-evidence gate in call resolution.
  importedNames?: string[];
  // Import bindings that rename (cap 256, deduped, sorted by local, name,
  // from): JS default / namespace / named imports (renamed or not) and the module's own
  // `export default X`, Python module imports and `from m import a as b`, Go
  // package aliases, Rust, PHP and C# renames. AST tier only; absent when the
  // file has none.
  importAliases?: ImportAlias[];
  // A per-file extraction cap truncated this record's symbols. Same doctrine as
  // the walk's `capped`: a bounded result says so instead of looking complete.
  truncated?: true;
  // `calls` reached the per-file call-site cap (--max-calls): sites past it are
  // missing, and a `callers` answer that counts this file says so.
  callsCapped?: true;
  // A grammar was loaded for this file but its parse or walk failed, so the
  // record comes from the regex tier: fewer spans, no idents. Said rather than
  // silent, since the extraction profile claims the AST tier for the language.
  astFallback?: true;
  // The regex-tier extractor threw on this file, so it has no symbols: said,
  // because an empty symbol list otherwise reads as a file that declares nothing.
  extractFailed?: true;
  // Build output detected from the content, whatever the file is named:
  // "minified" JavaScript or a "bundle" (esbuild, webpack). The record keeps its
  // summary and imports, but no symbols, calls or vocabulary — one-letter noise
  // for the first, copies of the sources' definitions for the second. Set so an
  // empty record is never mistaken for an empty file.
  generated?: "minified" | "bundle";
  // Inheritance stated by declarations in this file (cap 256, deduped, sorted).
  // Resolved into `extends`/`implements` edges by the graph builder.
  relations?: RawRelation[];
  // Prose vocabulary: words from this file's comments and short string literals,
  // subtokenized, deduped, capped at 512 and sorted. Persisted with the record
  // so search's `body` field rides the incremental cache instead of re-reading
  // and re-tokenizing every file on every query.
  terms?: string[];
  // Literal values kept verbatim (cap 256, deduped by value+line, sorted by
  // value then line) — the raw material for duplication analysis. Populated on
  // BOTH extraction tiers and for config files, so the analytic works the same
  // whether or not a grammar was available.
  literals?: CodeLiteral[];
}

// A node in the link-graph. Files and modules are both nodes.
export interface FileNode {
  id: string; // == rel
  kind: "file";
  rel: string;
  fileKind: FileKind;
  lang: string;
  module: string; // owning module slug
  title?: string;
  summary?: string;
  symbols: number;
  lines: number;
  degIn: number;
  degOut: number;
  // File-graph PageRank scaled by the file count (average file ≈ 1.0), 4 dp.
  // Absent only on graphs built before centrality existed.
  pagerank?: number;
  // Present (true) only when the path classifies as a test file (tests-map.ts).
  testFile?: true;
  // Present only for build output indexed without symbols (FileRecord.generated).
  generated?: "minified" | "bundle";
}

export interface ModuleNode {
  id: string; // == slug
  kind: "module";
  slug: string;
  path: string; // directory path (or "(root)")
  title: string;
  summary: string;
  tier: Tier;
  members: string[]; // member file rels, sorted
  symbols: number; // total declared symbols across members
  degIn: number;
  degOut: number;
  // Navigation community (a Louvain cluster of related modules), 0-based; id 0 is
  // the largest cluster. OPTIONAL/additive: never affects slugs or lexical
  // ranking. Absent only on graphs built before communities existed.
  community?: number;
  // Module-graph PageRank scaled by the module count (average ≈ 1.0), 4 dp.
  pagerank?: number;
  // Normalized undirected Brandes betweenness, [0,1], 6 dp. Absent when the
  // BETWEENNESS_MAX_NODES guard skipped the pass.
  betweenness?: number;
  // Sorted test-file rels with a resolved import/call/use edge into a member —
  // "which tests cover this module". Absent when none do.
  testedBy?: string[];
}

// A directed edge. For a resolved edge `to` is a node id; for a dangling edge
// `to` is the unresolved spec and `dangling` is set with a `reason`.
export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  weight: number;
  dangling?: boolean;
  reason?: string;
  // Only `call` edges set this. extracted = an import between the files
  // corroborates the call; inferred = resolved by a unique name match without
  // import evidence.
  confidence?: "extracted" | "inferred";
}

// The full machine graph, persisted as graph.json by consumers. Holds BOTH
// file-level and module-level nodes/edges. Deliberately carries NO wall-clock
// timestamp so two builds of an unchanged repo are byte-identical.
export interface Graph {
  schemaVersion: number;
  version: string;
  commit?: string; // stable for a given HEAD
  fileCount: number;
  languages: Record<string, number>;
  files: FileNode[];
  modules: ModuleNode[];
  fileEdges: Edge[];
  moduleEdges: Edge[];
  // Surprising cross-community couplings (see surprise.ts), capped and sorted
  // (pairEdges asc, from, to). Absent when none were found.
  surprises?: SurpriseEdge[];
  // Values with no single source of truth (see literals.ts), capped and sorted
  // (tier, files desc, count desc, value). Absent when none were found. Carried
  // here so a graph-only consumer — `rules`, an INDEX.md renderer — can report
  // them without re-scanning; the full, uncapped report is `codeindex literals`.
  literalDuplications?: LiteralDuplication[];
}

// A dependency edge that is one of at most 2 links between two otherwise-
// separate communities — an architectural leak worth extra review attention.
export interface SurpriseEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  weight: number;
  communities: [number, number]; // [community(from), community(to)]
  pairEdges: number; // total module edges between the two communities
}

// A persisted symbol table (symbols.json), emitted so `symbols <name>` queries
// can answer "where is X defined?" without re-scanning the repo. `defs` maps a
// symbol name to its definition sites; `refs` maps a name to the files that
// reference it (populated by the use/mention pass). Deterministically ordered.
export interface SymbolIndex {
  schemaVersion: number;
  // `endLine` mirrors CodeSymbol.endLine.
  defs: Record<
    string,
    { file: string; line: number; endLine?: number; kind: string; exported: boolean; lang: string; parent?: string }[]
  >;
  refs: Record<string, string[]>;
}
