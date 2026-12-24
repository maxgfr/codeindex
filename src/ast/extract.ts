import type { CodeLiteral, CodeSymbol, ImportAlias, RawRef, RawRelation } from "../types.js";
import { LiteralCollector, unquote } from "../extract/literals.js";
import { byStr } from "../sort.js";
import { grammarKeyFor, grammarKeyForExt, grammarReady, parserFor } from "./loader.js";
import { COMMENT_NODE, IDENT_LEAF, csharpNamespaceRoot, csharpReceiver, csharpWithin, type CsharpReceiver, nameOf, readName, readReceiver, type TSNode } from "./node.js";
import { FUNCTION_KINDS, FUNCTION_VALUE_TYPES, PUBLIC_MEMBER_KINDS, SPECS, luaMember, type LangSpec } from "./specs.js";
import { declHeader } from "./signature.js";
import { docCommentFor, docstringFor } from "./doc.js";
import { readImportAliases } from "./aliases.js";
import { stripCommentMarkers } from "../extract/doc-text.js";
import { extractImports, extractPackage } from "../extract/imports.js";
import { subtokens } from "../util.js";

export interface AstResult {
  symbols: CodeSymbol[];
  refs: RawRef[];
  pkg?: string;
  // Distinctive identifiers this file REFERENCES (not defines) — the raw material
  // for code→code `use` edges. Bounded and pre-filtered to identifiers that could
  // plausibly be a unique exported symbol (length ≥ 5), so the set stays small.
  idents: string[];
  // Unresolved call-site callee names — raw material for the cross-file call
  // graph, resolved globally later. Always present (empty when the grammar has no
  // `calls` mapping), mirroring how `idents` is always present. `receiver` is the
  // immediate receiver of a qualified call (`axios.get(...)` → "axios").
  calls: { name: string; line: number; receiver?: string; receiverIs?: "new" | "value"; within?: string }[];
  // JS/TS named-import bindings — always present (empty for non-JS/TS).
  importedNames: string[];
  // Import bindings that rename (src/ast/aliases.ts) — always present (empty
  // outside JS/TS, Python and Go).
  importAliases: ImportAlias[];
  // Inheritance stated by this file's declarations, deduped and sorted. Always
  // present (empty when the grammar has no `relationsFrom` mapping).
  relations: RawRelation[];
  // PROSE vocabulary of the file: words from its comments and its short string
  // literals, subtokenized, deduped, capped and sorted. This is what makes
  // "where is rate limiting handled" answerable — the phrase lives in a comment,
  // and an index built only from declaration names cannot see it.
  terms: string[];
  // Literal VALUES kept verbatim with their line — what `terms` destroys by
  // subtokenizing. Always present (empty when the file holds none).
  literals: CodeLiteral[];
  // True when a per-file cap truncated the result — never silent, same doctrine
  // as the walk's `capped` flag.
  truncated?: true;
}

const MAX_REF_IDENTS = 512;
// The per-file call-site cap, on both tiers. It was 512, and a test file that
// calls the function under test hundreds of times lost the rest without a word:
// vite's `callers resolveConfig` answered 56 of 68 sites, terraform's
// `NewContext` 53 of 78. At 8192 the TypeScript repo's index grows by 1% and
// takes no longer; a file the cap still cuts is flagged (FileRecord.callsCapped).
export const DEFAULT_MAX_CALLS = 8192;
const MAX_IMPORTED_NAMES = 256;
const MAX_SYMBOLS = 2000;
const MAX_RELATIONS = 256;
// Prose-term ceiling. Collected in SOURCE order and truncated at the tail, then
// sorted for storage: truncating the sorted list instead would cut the alphabet
// off at "m" and bias every large file's vocabulary toward early letters.
const MAX_TERMS = 512;
// Longest string literal treated as prose. A route path, an error message or a
// config key is worth indexing; a base64 blob or an embedded template is not.
const MAX_LITERAL_LEN = 80;

// How many nested FUNCTION bodies deep we keep looking for declarations. Depth 1
// finds a route handler or a helper closure inside an exported function; depth 2
// finds one nested inside that. Beyond it the yield is noise, and a generated
// bundle could otherwise walk arbitrarily deep.
const MAX_FUNC_DEPTH = 2;

// How many nested declarations and containers deep the declaration walk goes,
// whatever they are (blocks, parentheses, object literals…). The walk recurses
// once per level; unbounded, a few thousand levels overflowed the stack, and a
// worker thread (another stack size) then extracted the same file at the AST
// tier while the main thread fell back to regex. A FIXED bound decides the
// same way on every thread. Real code nests a few dozen levels at most.
const MAX_WALK_DEPTH = 256;

// Declaration kinds that stay worth indexing inside a function body. A `const`
// there is a local; a `struct` there is a type someone can name.
const NESTED_TYPE_KINDS = new Set(["class", "struct", "enum", "interface", "trait", "type", "record", "union", "object"]);

// JS/TS node types an anonymous `export default` can wrap ("function" and
// "class" are the expression forms; the _declaration forms cover grammars that
// keep the declaration node but omit the name).
const ANON_DEFAULT_FN = new Set([
  "function", "function_expression", "function_declaration",
  "generator_function", "generator_function_declaration", "arrow_function",
]);
const ANON_DEFAULT_CLASS = new Set(["class", "class_declaration", "abstract_class_declaration"]);

// The names a call can carry: whatever a declaration may be called, in any
// script. Ruby's and Elixir's `valid?` and `save!`, JS's `$fetch` and `#own`,
// Rust's `r#type`, a shell's `my-fn` and `ns::fn`. What a callee reads as
// otherwise (`operator()`, a shell path, `[`) names no declaration.
const CALL_NAME = /^(?:#|r#)?[\p{ID_Start}_$][\p{ID_Continue}$:-]*[?!]?$/u;

const REF_IDENT_TYPE = /identifier|constant|(^|_)name$/;
const REF_IDENT_TEXT = /^[A-Za-z_]\w{4,}$/;

// Everything the post-declaration passes need, gathered in ONE pre-order walk.
//
// These four collections used to be four independent full-tree traversals, each
// re-crossing the wasm boundary for every node. They are order-independent by
// construction — idents and importedNames are Sets that get sorted, calls dedups
// on (name, line) then sorts — so folding them into a single pre-order walk in
// the original per-node order produces byte-identical results.
//
// Import specifiers are NOT read here: extract/imports.ts computes them for
// both tiers (see extractAst).
interface Collected {
  idents: string[];
  calls: { name: string; line: number; receiver?: string }[];
  importedNames: string[];
  terms: string[];
  literals: CodeLiteral[];
}

const STRING_NODE = /(^|_)string(_literal)?$/;
// Numeric and regex leaves, named consistently enough across the grammars to
// match structurally: `integer`/`float`/`number`/`*_literal` for numbers,
// `regex`/`regex_pattern`/`regular_expression` for patterns.
const NUMBER_NODE = /(^|_)(integer|float|number|decimal|numeric)(_literal)?$/;
const REGEX_NODE = /(^|_)(regex|regular_expression)(_pattern|_literal)?$/;
// Children a string node may have and still be one fixed value. An
// interpolation (`${x}`, `#{x}`, `{}`) makes the text a TEMPLATE, whose
// concatenated source is not a value anything else can equal — storing it
// would invent duplications that do not exist. `start`/`end` are delimiter
// nodes: Python's string_start/string_end (which EVERY Python string has, so
// without them no Python string was ever plain) and C#'s raw_string_start/end.
const STRING_PART = /(^|_)(fragment|content|escape_sequence|character|start|end)$/;
// The parts of a string that carry its words (not delimiters or escapes).
const PROSE_PART = /(^|_)(fragment|content)$/;

// Type-class bits for collectAll's visitor, memoized per node type (see
// typeFlagsOf). The regexes above stay the single source of truth.
const T_REF_IDENT = 1;
const T_COMMENT = 2;
const T_STRING = 4;
const T_NUMBER = 8;
const T_REGEX = 16;
const typeFlags = new Map<string, number>();
function typeFlagsOf(type: string): number {
  let flags = typeFlags.get(type);
  if (flags === undefined) {
    flags =
      (REF_IDENT_TYPE.test(type) ? T_REF_IDENT : 0) |
      (COMMENT_NODE.test(type) ? T_COMMENT : 0) |
      (STRING_NODE.test(type) ? T_STRING : 0) |
      (NUMBER_NODE.test(type) ? T_NUMBER : 0) |
      (REGEX_NODE.test(type) ? T_REGEX : 0);
    typeFlags.set(type, flags);
  }
  return flags;
}
function isPlainString(node: TSNode): boolean {
  return node.namedChildren.every((c) => STRING_PART.test(c.type));
}
// A string that IS a statement — a Python docstring, a `"use strict"` /
// `"use client"` directive — is documentation or a pragma, not a value anyone
// could centralize. Kept out of `literals`, or every module restating
// """Tests for the CLI.""" or "use client" reads as a duplicated constant; its
// words still reach the prose terms.
function isStatementString(node: TSNode): boolean {
  const parent = node.parent;
  return parent !== null && parent.type === "expression_statement" && parent.namedChildCount === 1;
}

// The call sites a file keeps, sorted by name, line, then receiver (one line may
// call the same name on two receivers); `sites` is in source
// order. Past the cap the survivors are chosen BEFORE that sort: slicing the
// sorted list kept whatever sorts first, and code-unit order puts every
// uppercase name ahead of every lowercase one — tsgo's parser.go kept 512 of its
// 2,748 sites, every one an exported call, so `p.parseStatement()` (10 sites)
// had no caller at all. One site per distinct callee comes first, in source
// order, so every name a file calls stays bindable by the caller index, the call
// edges and dead code; the rest of the budget then goes in source order. Shared
// with the regex tier, so both keep the same sites.
export function capCallSites<T extends { name: string; line: number; receiver?: string; receiverIs?: "new" | "value"; within?: string }>(sites: T[], max: number): T[] {
  let kept = sites.slice();
  if (sites.length > max) {
    const keep = new Uint8Array(sites.length);
    const named = new Set<string>();
    let n = 0;
    for (let i = 0; i < sites.length && n < max; i++) {
      if (named.has(sites[i]!.name)) continue;
      named.add(sites[i]!.name);
      keep[i] = 1;
      n++;
    }
    for (let i = 0; i < sites.length && n < max; i++) {
      if (keep[i] === 0) {
        keep[i] = 1;
        n++;
      }
    }
    kept = sites.filter((_, i) => keep[i] === 1);
  }
  return kept.sort((a, b) => byStr(a.name, b.name) || a.line - b.line || byStr(a.receiver ?? "", b.receiver ?? "") || byStr(a.receiverIs ?? "", b.receiverIs ?? "") || byStr(a.within ?? "", b.within ?? ""));
}

function collectAll(
  root: TSNode,
  spec: LangSpec,
  defNames: Set<string>,
  maxCalls: number,
  bareCalls: ReadonlySet<number> | undefined,
): Collected {
  const identsFound = new Set<string>();

  const wantCalls = spec.calls !== undefined;
  const calls: Collected["calls"] = [];
  const callSeen = new Set<string>();
  // A one-letter callee is a name like any other: `a()` and `b()` calling each
  // other is a cycle, and i18n's `t()` and hyperscript's `h()` are real APIs. A
  // name nothing in the repo defines is discarded by the binder, which is the
  // noise a length floor used to guard against here. A bare `_` stays out: a
  // discard, or gettext's and lodash's alias — never a definition to reach; nor
  // is a bare `$`, jQuery's, left out by the regex tier too.
  const addCall = (name: string | undefined, node: TSNode, receiver?: string, { receiverIs, within }: CsharpReceiver = {}): void => {
    if (!name || name === "_" || name === "$" || !CALL_NAME.test(name)) return;
    const line = node.startPosition.row + 1;
    // The receiver is part of the key: `incremental.NewProgram(compiler.NewProgram())`
    // is two calls to two packages, and keeping one hid the other's caller.
    const key = `${name} ${line} ${receiver ?? ""}${receiverIs ? ` ${receiverIs}` : ""}${within ? ` ${within}` : ""}`;
    if (callSeen.has(key)) return;
    callSeen.add(key);
    calls.push({ name, line, ...(receiver ? { receiver } : {}), ...(receiverIs ? { receiverIs } : {}), ...(within ? { within } : {}) });
  };

  // Prose vocabulary, in source order (see MAX_TERMS on why order matters).
  const termsFound = new Set<string>();
  const addTerms = (text: string): void => {
    if (termsFound.size >= MAX_TERMS) return;
    for (const t of subtokens(text)) {
      if (termsFound.size >= MAX_TERMS) return;
      termsFound.add(t);
    }
  };

  // Literal VALUES, collected next to the prose pass rather than in a second
  // traversal — the node carries its own text and position already.
  const literals = new LiteralCollector();

  const wantNames = spec.imports?.import_statement !== undefined;
  const namesFound = new Set<string>();

  // C#: what the file's namespaces start with, met before any call of theirs.
  const csharp = spec.lang === "csharp";
  const namespaces = new Set(["System", "Microsoft"]);

  // Pre-order over an explicit stack, children pushed last-first so they come
  // off in source order — the order the recursive visit had. Recursion
  // overflowed the stack on deep nesting (a 2,000-level array literal), and a
  // worker thread's larger stack then extracted the same file at the AST tier
  // while the main thread fell back to regex: the index depended on how many
  // workers ran.
  const stack: TSNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    const type = node.type;
    if (bareCalls && type === "identifier" && bareCalls.has(node.startIndex)) addCall(node.text, node);
    const kids = node.namedChildren;
    // The five type-class tests below are pure functions of the node type, and
    // a grammar has a few hundred types at most — memoized once per type
    // instead of five regex runs on every node of every file.
    const flags = typeFlagsOf(type);
    if (csharp && (type === "using_directive" || type === "namespace_declaration" || type === "file_scoped_namespace_declaration")) {
      const namespace = csharpNamespaceRoot(node);
      if (namespace !== undefined) namespaces.add(namespace);
    }

    // --- distinctive referenced identifiers (leaves only) ---
    if (kids.length === 0 && flags & T_REF_IDENT) {
      const text = node.text;
      if (REF_IDENT_TEXT.test(text) && !defNames.has(text)) identsFound.add(text);
    }

    // A string node is rarely a leaf: TypeScript's `string` holds
    // string_fragment children, Go's its _content, every Python string its
    // string_start/string_end. So both passes below ask "is this one fixed
    // value" of its children — a leaf-only guard here once kept every string
    // word out of `body` for TypeScript, Python and Go.
    const plain = flags & T_STRING ? isPlainString(node) : false;

    // --- prose: comments and short string literals ---
    if (flags & T_COMMENT) {
      for (const line of node.text.split(/\r?\n/)) addTerms(stripCommentMarkers(line));
    } else if (flags & T_STRING && node.endIndex - node.startIndex <= MAX_LITERAL_LEN) {
      // A template is no VALUE, but its fixed text is still prose:
      // `Unknown command: ${cmd}` is where "unknown command" is handled.
      if (plain) addTerms(unquote(node.text));
      else for (const k of kids) if (PROSE_PART.test(k.type)) addTerms(k.text);
    }

    // --- literal values (kept verbatim, unlike the prose pass above) ---
    if (!literals.full) {
      if (flags & T_STRING) {
        if (plain && !isStatementString(node)) literals.addString(node.text, node.startPosition.row + 1);
      } else if (kids.length === 0 && flags & T_NUMBER) literals.add("number", node.text.trim(), node.startPosition.row + 1);
      else if (flags & T_REGEX) literals.add("regex", node.text, node.startPosition.row + 1);
    }

    // --- call sites ---
    // A node that DECLARES something is not a call site. Elixir needs this
    // outright: `def`, `defp` and `defmodule` are ordinary macro calls there, so
    // without the guard every declaration in the file also registers a call to
    // "def".
    if (wantCalls && !(spec.kindFrom?.[type] && spec.kindFrom[type]!(node)) && !spec.skipCall?.(node)) {
      const how = spec.calls![type];
      if (how === "function") {
        // Grammars name the callee field differently: `function` (TS/py/go/rust/
        // c#/php), `name` (Java's method_invocation), `method` (Ruby's call). The
        // receiver lives on the qualified callee node, or (java/ruby) on the call
        // node itself.
        // Grammars that name the callee field: `function`, `callee`, `method`,
        // `name`, `target`. Kotlin and Elixir name it NOTHING — the callee is
        // simply the first child — so a field-only read found no calls at all in
        // either language.
        const callee =
          node.childForFieldName("function") ??
          node.childForFieldName("callee") ??
          node.childForFieldName("method") ??
          node.childForFieldName("name") ??
          node.childForFieldName("target") ??
          kids[0] ??
          null;
        // A curried callee (`self.ensure_sync(f)()`) is named through the inner
        // call, so its receiver is the inner callee's; read off the outer call it
        // is nothing, and this site — visited first, so the inner one dedupes
        // away — would read as a bare `ensure_sync()`.
        const inner = callee && spec.calls![callee.type] === "function" ? callee.childForFieldName("function") : null;
        const receiver = readReceiver(inner ?? callee, false, spec.typeCalls) ?? readReceiver(node, true, spec.typeCalls);
        addCall(readName(callee), node, receiver, csharp ? csharpReceiver(callee, receiver, namespaces) : undefined);
      } else if (how === "member") {
        addCall(readName(node.childForFieldName("name")), node, readReceiver(node, false, spec.typeCalls));
      } else if (how === "constructor") {
        // TS/Java/C# expose the type under a `constructor`/`type` field; PHP's
        // object_creation_expression carries it as a bare `name` child, so fall
        // back to the first identifier-ish child when no field matches.
        let t = node.childForFieldName("constructor") ?? node.childForFieldName("type") ?? node.childForFieldName("name");
        for (let i = 0; !t && i < kids.length; i++) {
          const c = kids[i]!;
          if (IDENT_LEAF.test(c.type)) t = c;
        }
        addCall(readName(t), node, readReceiver(t ?? null), csharp ? { within: csharpWithin(t ?? null) } : undefined);
      }
    }

    // --- JS/TS named-import bindings: import_clause → named_imports →
    // import_specifier, reading each specifier's pre-alias `name`. Default and
    // namespace bindings are intentionally NOT collected — the call-resolution
    // gate only corroborates named imports.
    if (wantNames && type === "import_statement") {
      for (const clause of kids) {
        if (clause.type !== "import_clause") continue;
        for (const named of clause.namedChildren) {
          if (named.type !== "named_imports") continue;
          for (const specifier of named.namedChildren) {
            if (specifier.type !== "import_specifier") continue;
            const nm = specifier.childForFieldName("name") ?? specifier.namedChildren[0];
            if (nm?.text) namesFound.add(nm.text);
          }
        }
      }
    }

    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }

  // Every capped list below is truncated in SOURCE order (Set insertion order)
  // and only then sorted — see MAX_TERMS and capCallSites.
  return {
    idents: [...identsFound].slice(0, MAX_REF_IDENTS).sort(),
    calls: capCallSites(calls, maxCalls),
    importedNames: [...namesFound].slice(0, MAX_IMPORTED_NAMES).sort(byStr),
    terms: [...termsFound].sort(byStr),
    literals: literals.result() ?? [],
  };
}


// Parts of a declaration that can spell its name BEFORE the name itself does,
// or that hold free text — never searched for it: an annotation argument
// (`@Column(name = "name") private String name` — the JPA idiom), a modifier
// list, a parameter list, a body, a string.
const NAME_SEARCH_SKIP = /annotation|attribute|decorator|modifier|parameter|argument|body|block|string|comment|_list$/;

// Where a declaration's NAME starts: the first leaf, in source order, whose
// text is the name. Bounded to three levels (C#'s field_declaration →
// variable_declaration → variable_declarator is the deepest real shape), and
// undefined when a spec synthesized the name (`this[]`, `aws_instance.web`).
function nameStart(node: TSNode, name: string): number | undefined {
  const visit = (n: TSNode, depth: number): number | undefined => {
    for (const c of n.namedChildren) {
      if (c.namedChildren.length === 0) {
        if (c.text === name) return c.startIndex;
      } else if (depth < 3 && !NAME_SEARCH_SKIP.test(c.type)) {
        const hit = visit(c, depth + 1);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };
  return visit(node, 0);
}

// The last line a declaration occupies. A node whose final byte is a newline —
// every C preprocessor directive, `#define` included — ends at column 0 of the
// NEXT line, which is not part of it.
function endLineOf(node: TSNode): number {
  const end = node.endPosition;
  return end.column === 0 && end.row > node.startPosition.row ? end.row : end.row + 1;
}

// Every identifier a destructuring pattern BINDS, in source order. Recurses so
// nested and defaulted patterns (`const { a: { b }, c = 1 } = …`) yield `b` and
// `c` rather than the pattern's text.
function boundNames(pattern: TSNode): string[] {
  const out: string[] = [];
  const visit = (n: TSNode): void => {
    if (/^(shorthand_property_identifier_pattern|identifier)$/.test(n.type)) {
      if (!out.includes(n.text)) out.push(n.text);
      return;
    }
    // A `pair_pattern`'s KEY is the source property, not a binding; only its
    // value side binds a name.
    if (n.type === "pair_pattern") {
      const v = n.childForFieldName("value");
      if (v) visit(v);
      return;
    }
    for (const c of n.namedChildren) visit(c);
  };
  for (const c of pattern.namedChildren) visit(c);
  return out;
}

// What the walk knows about where it currently is. Threaded rather than stored,
// so the walk stays a pure function of the tree and two builds agree byte for byte.
interface WalkCtx {
  /** Immediate enclosing symbol name. */
  parent?: string;
  /** Full ancestor path ("Scheduler/dispatch"), for symbols nested 2+ deep. */
  parentPath?: string;
  /** Kind of the enclosing declaration — decides whether members are locals or fields. */
  ownerKind?: string;
  /** An enclosing `export`/`declare` marks everything inside it as public. */
  exported: boolean;
  /** Inside an interface/trait/enum, or a trait implementation: members are public. */
  forcePublic: boolean;
  /** Inside executable code: whatever is declared here is a local, not API. */
  inFunctionBody: boolean;
  /** How many function bodies deep, against MAX_FUNC_DEPTH. */
  funcDepth: number;
  /** Current visibility section (C++ `private:`, Ruby bare `private`). */
  sectionPublic: boolean;
  /** Inside a scope no other file can name (C++ `namespace { … }`), at any depth. */
  internal?: boolean;
  /** The names declared local so far, in this block and those around it (Lua). */
  locals?: { names: Set<string>; up?: WalkCtx["locals"] };
}

// Extract declared symbols from one file via its committed grammar. Returns
// undefined when no grammar is loaded for the extension (caller falls back to the
// regex extractor). Walks top-level declarations, type members, and declarations
// nested up to MAX_FUNC_DEPTH function bodies deep.
// `opts.maxCalls` overrides the per-file call-site cap (default DEFAULT_MAX_CALLS).
// `opts.imports` (default true) fills `refs`/`pkg` from extract/imports.ts — the
// very scan the index runs, so this API and the graph agree on every file;
// extractCode passes false because it runs that scan itself.
export function extractAst(
  rel: string,
  ext: string,
  content: string,
  opts: { maxCalls?: number; imports?: boolean; maxSymbols?: number; onFailure?: (error: unknown) => void } = {},
): AstResult | undefined {
  const key = grammarKeyFor(ext, content);
  if (!key || !grammarReady(key)) return undefined;
  const spec = SPECS[key];
  if (!spec) return undefined;
  // A `.h` read as C++ is still a "c" file (see grammarKeyFor), and its symbols
  // carry the language every other `.h` symbol carries.
  const lang = SPECS[grammarKeyForExt(ext) ?? key]?.lang ?? spec.lang;

  let tree: { rootNode: TSNode; delete(): void } | null = null;
  try {
    // Selecting the grammar runs in the wasm module too, and throws there once
    // an earlier file has trapped it.
    tree = parserFor(key)?.parse(content) as unknown as { rootNode: TSNode; delete(): void } | null;
    if (!tree) return undefined;
    const maxSymbols = opts.maxSymbols ?? MAX_SYMBOLS;
    const symbols: CodeSymbol[] = [];
    const root = tree.rootNode;
    // The file stem names an anonymous `export default` (Button.tsx → "Button").
    const stem = (rel.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
    // `export default Foo;` / `export { Foo }` re-export a declaration made
    // earlier in the file; record those names and mark the matching symbols
    // exported after the walk (the declaration node itself is not wrapped).
    // Keyed by the SCOPE the list was written in: it names that scope's own
    // bindings, never a class member or a function's local that happens to
    // share the name — `export { save }` used to publish `private save()` too.
    const exportedNames = new Map<string, Set<string>>();
    const scopeKey = (at: { parent?: string; parentPath?: string }): string => at.parentPath ?? at.parent ?? "";
    const exportName = (name: string, ctx: WalkCtx): void => {
      const key = scopeKey(ctx);
      let names = exportedNames.get(key);
      if (!names) exportedNames.set(key, (names = new Set()));
      names.add(name);
    };

    const emit = (s: CodeSymbol): void => {
      if (symbols.length < maxSymbols) symbols.push(s);
    };
    // The public surface the module declares (Python's `__all__`), read before
    // the walk: it decides visibility after it, and which imports are
    // re-exports during it.
    const publicNames = spec.publicNames?.(root);

    const relations: RawRelation[] = [];
    const relSeen = new Set<string>();
    // `self` is what the relation is ABOUT: a class's own name, Rust's impl
    // target, or the enclosing class for a Ruby `include`.
    // `as` reads the node as another type: a class EXPRESSION states its
    // heritage exactly like the declaration form, but only where the walk knows
    // what it is bound to (see declareValue) — keyed on its own type, every
    // `return class extends Base {}` would make the enclosing function extend Base.
    const collectRelations = (node: TSNode, self: string | undefined, as = node.type): void => {
      const reader = spec.relationsFrom?.[as];
      if (!reader) return;
      for (const r of reader(node, { self })) {
        if (r.from === r.to) continue; // a type does not inherit from itself
        const key = `${r.kind} ${r.from} ${r.to} ${r.within ?? ""}`;
        if (relSeen.has(key) || relations.length >= MAX_RELATIONS) continue;
        relSeen.add(key);
        relations.push(r);
      }
    };

    // Visibility of one declaration, in precedence order. A local always loses,
    // an explicit `private` beats an enclosing `export`, and an interface/trait
    // member wins over a missing keyword it is not allowed to write.
    const visibilityOf = (node: TSNode, header: string, name: string, ctx: WalkCtx): boolean => {
      if (ctx.inFunctionBody || ctx.internal) return false;
      // Defined in a block for a local of an enclosing one. Beside its own
      // `local`, a module's function is most often what the module returns.
      for (let l = ctx.locals?.up; l; l = l.up) if (l.names.has(name)) return false;
      if (spec.privateMember?.(node) === true) return false;
      if (spec.publicMember?.(node) === true) return true;
      if (!ctx.sectionPublic) return false;
      if (ctx.forcePublic) return true;
      if (ctx.exported) return true;
      const at = nameStart(node, name);
      return spec.exported(header, name, at === undefined ? header : content.slice(node.startIndex, at));
    };

    const docOf = (node: TSNode): string | undefined =>
      spec.docFrom?.(node) ?? (spec.docstring ? docstringFor(node) : undefined) ?? docCommentFor(node);

    // Iterate a container's children, tracking the visibility section its
    // markers set. The section is LOCAL to this container: a `private:` in one
    // class body must not leak into the next.
    const walkChildren = (container: TSNode, ctx: WalkCtx): void => {
      let sectionPublic = ctx.sectionPublic;
      const bareKind = spec.bareMembers?.[container.type];
      if (!ctx.inFunctionBody && spec.codeBlocks?.has(container.type)) ctx = { ...ctx, inFunctionBody: true };
      // Each block opens a scope; `local x = …`, walked as a container, does not.
      if (spec.localNames && !spec.localNames(container).length) ctx = { ...ctx, locals: { names: new Set(), up: ctx.locals } };
      for (const c of container.namedChildren) {
        if (spec.localNames) for (const name of spec.localNames(c)) ctx.locals!.names.add(name);
        if (spec.sectionVisibility) {
          const flip = spec.sectionVisibility(c);
          if (flip !== undefined) {
            sectionPublic = flip;
            continue;
          }
        }
        const childCtx = sectionPublic === ctx.sectionPublic ? ctx : { ...ctx, sectionPublic };
        const wrapped = spec.inlineVisibility?.(c);
        if (wrapped) {
          for (const inner of wrapped.nodes) walkMember(inner, bareKind, { ...childCtx, sectionPublic: wrapped.public });
        } else {
          walkMember(c, bareKind, childCtx);
        }
      }
    };

    // One member of a container body: a bare enum member, the extras the spec
    // reads off it, then the member itself.
    const walkMember = (c: TSNode, bareKind: string | undefined, childCtx: WalkCtx): void => {
      // Enum members written without an initialiser are a bare identifier
      // leaf, not a declaration node any table can key on.
      if (bareKind && c.namedChildren.length === 0 && IDENT_LEAF.test(c.type)) {
        emit({
          name: c.text,
          kind: bareKind,
          file: rel,
          line: c.startPosition.row + 1,
          endLine: endLineOf(c),
          ...(childCtx.parent ? { parent: childCtx.parent } : {}),
          exported: childCtx.forcePublic || childCtx.exported,
          lang,
        });
        return;
      }

      const extras = spec.extraMembers?.(c, { ownerKind: childCtx.ownerKind, inFunctionBody: childCtx.inFunctionBody, publicNames });
      for (const extra of extras ?? []) {
        const at = extra.node ?? c;
        const header = declHeader(at, content);
        const doc = spec.docFrom?.(at) ?? docCommentFor(at);
        emit({
          name: extra.name,
          kind: extra.kind,
          file: rel,
          line: at.startPosition.row + 1,
          endLine: endLineOf(at),
          ...(childCtx.parent ? { parent: childCtx.parent } : {}),
          ...(childCtx.parentPath && childCtx.parentPath !== childCtx.parent ? { parentPath: childCtx.parentPath } : {}),
          signature: header,
          ...(doc ? { doc } : {}),
          exported: visibilityOf(at, header, extra.name, childCtx),
          lang,
        });
      }

      walk(c, childCtx);
    };

    // The context a declaration's body is walked in: its members hang off it,
    // and a function's body is executable code, one level deeper.
    const bodyCtx = (name: string, kind: string, parentPath: string | undefined, ctx: WalkCtx, exported: boolean): WalkCtx => {
      const entersFunction = FUNCTION_KINDS.has(kind);
      return {
        parent: name,
        parentPath: parentPath ? `${parentPath}/${name}` : name,
        ownerKind: kind,
        exported,
        forcePublic: PUBLIC_MEMBER_KINDS.has(kind),
        inFunctionBody: ctx.inFunctionBody || entersFunction,
        funcDepth: ctx.funcDepth + (entersFunction ? 1 : 0),
        sectionPublic: true,
        internal: ctx.internal,
      };
    };

    // Descend into a declaration's body. Normally the body is a container CHILD
    // (a class_body, a declaration_list). Some grammars give a declaration no
    // body node at all and hang its members directly off it — Solidity's
    // `enum Outcome { Timeout, Rejected }` — so when no container child exists
    // and the declaration is itself a container, walk it directly. Guarded on
    // "no container child" precisely so a language whose declaration IS also a
    // container (Ruby's `class`, whose body_statement is the container) does not
    // get its body walked twice and emit every member twice.
    const walkBody = (node: TSNode, ctx: WalkCtx): void => {
      const holder = spec.bodyFrom?.[node.type]?.(node);
      // A holder that is itself a container IS the body: Ruby's `Struct.new(:x)
      // do … end`. Looking for one among its children would take a call in it
      // (`include Comparable`) for the body, and skip the methods beside it.
      if (holder) return spec.containers.has(holder.type) ? walkChildren(holder, ctx) : walkBody(holder, ctx);
      let descended = false;
      for (const c of node.namedChildren) {
        if (!spec.containers.has(c.type)) continue;
        descended = true;
        walkChildren(c, ctx);
      }
      if (!descended && spec.containers.has(node.type)) walkChildren(node, ctx);
    };

    // Walk a function or class VALUE as the declaration of a name the walk
    // assigned it: an anonymous `export default`, a `module.exports =` or an
    // `exports.x =`. A class expression is neither a def nor a container, so
    // without this every member of `export default class extends
    // React.Component { … }` or `module.exports = class { … }` was lost.
    const declareValue = (value: TSNode, name: string, kind: string, ctx: WalkCtx, exported: boolean): void => {
      collectRelations(value, name, value.type === "class" ? "class_declaration" : value.type);
      walkBody(value, bodyCtx(name, kind, ctx.parentPath, ctx, exported));
    };

    let walkDepth = 0;
    const walk = (node: TSNode, ctx: WalkCtx): void => {
      if (walkDepth >= MAX_WALK_DEPTH) return;
      walkDepth++;
      try {
        walkNode(node, ctx);
      } finally {
        walkDepth--;
      }
    };

    const walkNode = (node: TSNode, ctx: WalkCtx): void => {
      if (ctx.funcDepth > MAX_FUNC_DEPTH) return;
      const type = node.type;

      // `export …` / `declare …` marks everything it wraps as public.
      const isExportMarker = spec.exportMarkers?.has(type) === true;
      const nowExported = ctx.exported || isExportMarker;
      // `export { a } from "./x"` re-exports ANOTHER module's binding and
      // names nothing declared here.
      if (type === "export_statement" && !node.childForFieldName("source")) {
        for (const c of node.namedChildren) {
          if (c.type === "identifier") exportName(c.text, ctx);
          else if (c.type === "export_clause") {
            for (const clause of c.namedChildren) {
              const nm = clause.childForFieldName("name") ?? clause.namedChildren[0];
              if (nm?.text) exportName(nm.text, ctx);
            }
          }
        }
      }
      if (type === "export_statement") {
        // An anonymous `export default function/class/arrow` has no name node the
        // declaration walk could pick up — name it after the file stem (ultradoc
        // parity), so the module's default export is a real, referencable symbol.
        // Its body is then walked as that symbol's, so members and nested
        // declarations hang off the stem rather than off nothing.
        if (stem && node.children.some((c) => c.type === "default")) {
          for (const c of node.namedChildren) {
            const fnLike = ANON_DEFAULT_FN.has(c.type);
            const classLike = ANON_DEFAULT_CLASS.has(c.type);
            if ((fnLike || classLike) && !c.childForFieldName("name")) {
              const doc = docCommentFor(node);
              const kind = classLike ? "class" : "function";
              emit({
                name: stem,
                kind,
                file: rel,
                line: node.startPosition.row + 1,
                endLine: endLineOf(node),
                signature: declHeader(node, content),
                ...(doc ? { doc } : {}),
                exported: true,
                lang,
              });
              declareValue(c, stem, kind, ctx, true);
              return;
            }
          }
        }
      }

      // CommonJS-style definition: a top-level `<target> = <function|class>`
      // expression. Named after the assigned property (or identifier); only
      // `exports.*` / `module.exports.*` targets count as exported — augmenting
      // a local object (res.*, Foo.prototype.*) is not a module export.
      // `module.exports = <function|class>` itself is the module's DEFAULT
      // export, named like an anonymous ESM one: the value's own name, else the
      // file stem. Reading it as an assignment to a property named `exports` on
      // an object named `module` made every Express middleware and webpack
      // loader a private function called "exports".
      if (spec.assignments && type === "expression_statement") {
        const expr = node.namedChildren[0];
        if (expr?.type === "assignment_expression") {
          const left = expr.childForFieldName("left");
          const right = expr.childForFieldName("right");
          if (left?.type === "member_expression" && left.text === "module.exports" && right) {
            // `module.exports = { foo, bar: baz }` — a CJS export list: mark the
            // shorthand names, keys and identifier values as exported (key = the
            // exported surface, identifier value = the local declaration).
            if (right.type === "object") {
              for (const p of right.namedChildren) {
                if (p.type === "shorthand_property_identifier") exportName(p.text, ctx);
                else if (p.type === "pair") {
                  const k = p.childForFieldName("key");
                  const v = p.childForFieldName("value");
                  if (k?.type === "property_identifier") exportName(k.text, ctx);
                  if (v?.type === "identifier") exportName(v.text, ctx);
                }
              }
              return;
            }
            // `module.exports = Foo;` — the CJS default export of a local decl.
            if (right.type === "identifier") {
              exportName(right.text, ctx);
              return;
            }
          }
          const funcy = right && FUNCTION_VALUE_TYPES.has(right.type);
          if (left && right && funcy) {
            let name: string | undefined;
            let exportedAssign = false;
            if (left.type === "member_expression" && left.text === "module.exports") {
              name = right.childForFieldName("name")?.text ?? (stem || undefined);
              exportedAssign = true;
            } else if (left.type === "member_expression") {
              const prop = left.childForFieldName("property");
              if (prop?.type === "property_identifier") {
                name = prop.text;
                const obj = left.text.slice(0, left.text.length - prop.text.length - 1);
                exportedAssign = obj === "exports" || obj === "module.exports";
              }
            } else if (left.type === "identifier") {
              name = left.text;
            }
            if (name) {
              const doc = docCommentFor(node);
              const kind = right.type === "class" ? "class" : "function";
              const exported = !ctx.inFunctionBody && (nowExported || exportedAssign);
              emit({
                name,
                kind,
                file: rel,
                line: expr.startPosition.row + 1,
                endLine: endLineOf(expr),
                ...(ctx.parent ? { parent: ctx.parent } : {}),
                signature: declHeader(expr, content),
                ...(doc ? { doc } : {}),
                exported,
                lang,
              });
              declareValue(right, name, kind, ctx, exported);
              return;
            }
          } else if (left?.type === "member_expression" && right) {
            // CJS named VALUE export — `exports.foo = 42`, `exports.foo = bar`:
            // emit `foo` as an exported const (ultradoc parity); when the RHS is
            // a bare identifier, mark that local declaration exported too (and
            // skip the emission when it would only duplicate the same name).
            const prop = left.childForFieldName("property");
            if (prop?.type === "property_identifier") {
              const obj = left.text.slice(0, left.text.length - prop.text.length - 1);
              if (obj === "exports" || obj === "module.exports") {
                if (right.type === "identifier") exportName(right.text, ctx);
                if (right.type !== "identifier" || right.text !== prop.text) {
                  emit({
                    name: prop.text,
                    kind: "const",
                    file: rel,
                    line: expr.startPosition.row + 1,
                    endLine: endLineOf(expr),
                    ...(ctx.parent ? { parent: ctx.parent } : {}),
                    signature: declHeader(expr, content),
                    exported: true,
                    lang,
                  });
                }
                return;
              }
            }
          }
        }
      }

      // Lua-flavored assignment definitions: `M.alias = function(z) … end` /
      // `local alias = function(y) … end` — an assignment_statement pairs a
      // `variable_list` of targets with an `expression_list` of values (fields
      // name/value, index-aligned). Only function-valued targets become
      // symbols; a table field is the table's member (see luaMember).
      if (spec.assignments && type === "assignment_statement") {
        const vars = node.children.find((c) => c.type === "variable_list");
        const vals = node.children.find((c) => c.type === "expression_list");
        const targets = vars?.namedChildren ?? [];
        const values = vals?.namedChildren ?? [];
        const pairs = Math.min(targets.length, values.length);
        for (let i = 0; i < pairs; i++) {
          const member = luaMember(targets[i]);
          if (values[i]!.type !== "function_definition" || !member) continue;
          const header = declHeader(node, content);
          const doc = docCommentFor(node);
          const parent = member.table ?? ctx.parent;
          emit({
            name: member.name,
            kind: "function",
            file: rel,
            line: node.startPosition.row + 1,
            endLine: endLineOf(node),
            ...(parent ? { parent } : {}),
            signature: header,
            ...(doc ? { doc } : {}),
            exported: visibilityOf(node, header, member.name, { ...ctx, exported: nowExported, locals: member.table ? undefined : ctx.locals }),
            lang,
          });
        }
        return;
      }

      // A node type that qualifies what it holds with a type name: Rust's
      // `impl Scheduler`, and Go's method receiver.
      const qualifier = spec.parentFrom?.[type]?.(node);

      // A registered kind chooser is AUTHORITATIVE, like nameFrom: returning
      // undefined means "this node is not a declaration". Falling through to
      // `defs` here made every nested Terraform block (`lifecycle`, `ingress`)
      // a symbol, burying the resources that are ones.
      const chooser = spec.kindFrom?.[type];
      const kind = chooser ? chooser(node) : spec.defs[type];
      if (kind) {
        // A registered reader is AUTHORITATIVE: returning undefined means "this
        // node declares no name, skip it" — Go's embedded struct fields. Falling
        // back to the generic reader here would resurrect exactly the symbol the
        // override exists to suppress (`struct { Scheduler }` → a field named
        // Scheduler, colliding with the type it embeds).
        const reader = spec.nameFrom?.[type];
        const name = reader ? reader(node) : nameOf(node);

        // A DESTRUCTURING declaration binds several names at once
        // (`const { useTRPC, TRPCProvider } = …`, `const [a, b] = …`). The
        // generic reader returns the whole pattern's TEXT, so the index grew a
        // symbol literally named "{ useTRPC, TRPCProvider }" — worse than the
        // miss, because it is unsearchable and cites a name no source contains.
        // Emit each BOUND name instead. Found by the universal-ctags differential.
        const pattern = node.namedChildren.find((c) => c.type === "object_pattern" || c.type === "array_pattern");
        if (pattern && !ctx.inFunctionBody) {
          const header = declHeader(node, content);
          const doc = docOf(node);
          for (const bound of boundNames(pattern)) {
            emit({
              name: bound,
              kind,
              file: rel,
              line: node.startPosition.row + 1,
              endLine: endLineOf(node),
              ...(ctx.parent ? { parent: ctx.parent } : {}),
              signature: header,
              ...(doc ? { doc } : {}),
              exported: visibilityOf(node, header, bound, { ...ctx, exported: nowExported }),
              lang,
            });
          }
          return;
        }
        // Inside executable code, only FUNCTION-like declarations are worth
        // indexing: emitting every `const x = 1` in every function body would
        // bury the API surface in locals.
        // A TYPE declared inside a function body is a declaration, not a local:
        // Rust's `fn outer() { struct Nested; }` and TypeScript's in-function
        // `interface`/`type` are real, referencable declarations. Only VALUE
        // bindings are locals, which is what this filter is for.
        const declaresFunction =
          FUNCTION_KINDS.has(kind) ||
          NESTED_TYPE_KINDS.has(kind) ||
          spec.nestedDefs?.has(type) === true ||
          FUNCTION_VALUE_TYPES.has(node.childForFieldName("value")?.type ?? "");
        if (name && (!ctx.inFunctionBody || declaresFunction)) {
          const header = declHeader(node, content);
          const doc = docOf(node);
          const parent = qualifier ?? ctx.parent;
          const parentPath = qualifier ?? ctx.parentPath;
          // `var a, b int` / `int x, y;` declare every name they list.
          const several = spec.namesFrom?.[type]?.(node);
          for (const each of several && several.length > 1 ? several : [name]) {
            emit({
              name: each,
              kind,
              file: rel,
              line: node.startPosition.row + 1,
              endLine: endLineOf(node),
              ...(parent ? { parent } : {}),
              ...(parentPath && parentPath !== parent ? { parentPath } : {}),
              signature: header,
              ...(doc ? { doc } : {}),
              // `function M.x()` sets a field, whatever local is called `x`.
              exported: visibilityOf(node, header, each, { ...ctx, exported: nowExported, locals: qualifier ? undefined : ctx.locals }),
              lang,
            });
          }
          collectRelations(node, name);
          walkBody(node, spec.unscoped?.has(type) ? ctx : bodyCtx(name, kind, parentPath, ctx, nowExported));
          return;
        }
      }

      // Not a named declaration: an `impl` block, a Ruby `include`, a Go
      // embedded field. These state relations about their ENCLOSING type; in a
      // function's body there is none (Ruby's `def register(ext); include ext`).
      collectRelations(node, qualifier ?? (FUNCTION_KINDS.has(ctx.ownerKind ?? "") ? undefined : ctx.parent));

      if (spec.containers.has(type)) {
        const forcePublic = ctx.forcePublic || spec.publicMembersIn?.[type]?.(node) === true;
        // A container can itself BE a function body without being a declaration:
        // an arrow or function expression passed as a callback. Crossing into one
        // must set the same context a named function's body does, or everything
        // declared inside a callback would inherit the enclosing `export` and read
        // as module API.
        const entersFunction = FUNCTION_VALUE_TYPES.has(type);
        walkChildren(node, {
          ...ctx,
          exported: nowExported,
          forcePublic,
          inFunctionBody: ctx.inFunctionBody || entersFunction,
          funcDepth: ctx.funcDepth + (entersFunction ? 1 : 0),
          ...(qualifier ? { parent: qualifier, parentPath: qualifier, ownerKind: "type" } : {}),
          ...(spec.sectionScopes?.has(type) ? { sectionPublic: true } : {}),
          ...(spec.internalScope?.(node, ext) ? { internal: true } : {}),
        });
      }
    };

    walkChildren(root, {
      exported: false,
      forcePublic: false,
      inFunctionBody: false,
      funcDepth: 0,
      sectionPublic: true,
    });
    if (exportedNames.size) {
      for (const s of symbols) if (!s.exported && exportedNames.get(scopeKey(s))?.has(s.name)) s.exported = true;
    }
    // A module that STATES its public surface overrides the naming convention
    // for its own top-level names; members keep theirs.
    if (publicNames) {
      for (const s of symbols) if (s.parent === undefined) s.exported = publicNames.has(s.name);
      // A listed name the module both defines and imports — asyncio's
      // pure-Python functions, replaced by `_asyncio`'s when that import
      // succeeds — is declared once, by its definition.
      const defined = new Set(symbols.filter((s) => s.parent === undefined && s.kind !== "reexport").map((s) => s.name));
      let kept = 0;
      for (const s of symbols) if (s.parent !== undefined || s.kind !== "reexport" || !defined.has(s.name)) symbols[kept++] = s;
      symbols.length = kept;
    }

    const { idents, calls, importedNames, terms, literals } = collectAll(
      root,
      spec,
      new Set(symbols.map((s) => s.name)),
      opts.maxCalls ?? DEFAULT_MAX_CALLS,
      spec.bareCalls?.(root, symbols, relations),
    );
    const wantImports = opts.imports !== false;
    const refs = wantImports ? extractImports(ext, content) : [];
    const pkg = wantImports ? extractPackage(ext, content) : undefined;
    relations.sort((a, b) => byStr(a.from, b.from) || byStr(a.kind, b.kind) || byStr(a.to, b.to) || byStr(a.within ?? "", b.within ?? ""));
    return {
      symbols,
      refs,
      pkg,
      idents,
      calls,
      importedNames,
      importAliases: readImportAliases(root, spec.lang),
      relations,
      terms,
      literals,
      ...(symbols.length >= maxSymbols ? { truncated: true as const } : {}),
    };
  } catch (error) {
    // Any parse/walk failure → regex fallback, said to a caller that asks
    // (extractCode records it as FileRecord.astFallback).
    opts.onFailure?.(error);
    return undefined;
  } finally {
    tree?.delete(); // free wasm-side memory every file (not GC'd otherwise)
  }
}
