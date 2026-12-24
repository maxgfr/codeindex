// How each grammar's declarations map onto symbols — the data half of AST
// extraction, split out of extract.ts so the walk that consumes it stays
// readable and so adding a language is an edit to a table, not to an algorithm.
//
// `defs` maps a node type to a symbol kind; `containers` are nodes whose
// children we keep walking (bodies, declaration groups, `export …` wrappers);
// `exported` decides visibility from the declaration's HEADER (its full
// signature — see ast/signature.ts), its name, and the header's MODIFIER PREFIX
// (the text before the name, where visibility keywords live).
//
// Everything after `assignments` is an escape hatch for a grammar shape the two
// tables cannot express. Each one exists because a real language needs it, and
// each is documented with which.
import type { CodeSymbol, RawRelation } from "../types.js";
import type { TSNode, TypeCalls } from "./node.js";
import { csharpWithin, findFirst, nameOf, nextDeclarator, readTypeName } from "./node.js";
import { docCommentFor } from "./doc.js";
import { rubyBareCalls } from "./ruby-calls.js";

/** The types an inheritance clause lists, skipping type-argument noise. */
function heritageNodes(clause: TSNode | null | undefined): { to: string; type: TSNode }[] {
  if (!clause) return [];
  const out: { to: string; type: TSNode }[] = [];
  for (const type of clause.namedChildren) {
    // `class A extends B<C>` inherits from B, not from C.
    if (/arguments|parameters/.test(type.type)) continue;
    const to = readTypeName(type);
    if (to) out.push({ to, type });
  }
  return out;
}

const heritageTargets = (clause: TSNode | null | undefined): string[] => heritageNodes(clause).map((t) => t.to);

const childOfType = (node: TSNode, type: string): TSNode | undefined => node.namedChildren.find((c) => c.type === type);

const rel = (kind: RawRelation["kind"], from: string, to: string, node: TSNode): RawRelation => ({
  kind,
  from,
  to,
  line: node.startPosition.row + 1,
});

// JS/TS state both relations inside one `class_heritage` node. TypeScript
// splits it into clauses; JavaScript's grammar has no clause nodes and holds the
// extended expression directly, so reading only `extends_clause` gave no .js
// class a superclass at all.
function tsHeritage(node: TSNode, ctx: { self?: string }): RawRelation[] {
  if (!ctx.self) return [];
  const heritage = childOfType(node, "class_heritage");
  if (!heritage) return [];
  const clauses = heritage.namedChildren.some((c) => c.type.endsWith("_clause"));
  const out: RawRelation[] = [];
  for (const to of heritageTargets(clauses ? childOfType(heritage, "extends_clause") : heritage))
    out.push(rel("extends", ctx.self, to, node));
  for (const to of heritageTargets(childOfType(heritage, "implements_clause"))) out.push(rel("implements", ctx.self, to, node));
  return out;
}

// A base list the syntax does not split into "class" and "interfaces" (C#).
// C# requires the base CLASS first when there is one, so the first entry is
// `extends` and the rest are `implements`; graph resolution then corrects a
// first entry that turns out to name an interface (see relations.ts).
function firstIsBase(clause: TSNode | undefined, self: string, node: TSNode): RawRelation[] {
  const targets = heritageTargets(clause);
  return targets.map((to, i) => rel(i === 0 ? "extends" : "implements", self, to, node));
}

// The same for C#, with the namespace each type is written after.
function csharpBases(clause: TSNode | undefined, self: string, node: TSNode, others: RawRelation["kind"] = "implements"): RawRelation[] {
  return heritageNodes(clause).map(({ to, type }, i) => {
    // `record A(int X) : N.B(X)` holds N.B and its arguments in one node.
    const within = csharpWithin(type.childForFieldName("type") ?? type);
    return { ...rel(i === 0 ? "extends" : others, self, to, node), ...(within === undefined ? {} : { within }) };
  });
}

export interface LangSpec {
  lang: string;
  defs: Record<string, string>;
  containers: Set<string>;
  /** Declarations whose body names no parent: PHP's `namespace Foo { … }` holds
   * its functions and classes the way `namespace Foo;` above them does. */
  unscoped?: Set<string>;
  /** Containers that hold executable code, whatever declares them: what a
   * `val x = { … }` computes with is as local as a method's variables. */
  codeBlocks?: Set<string>;
  /** Whether a container hides what it holds from every other file. */
  internalScope?: (node: TSNode, ext: string) => boolean;
  /** The names a statement declares local to its block, for a language where a
   * later definition assigns to them without saying so (Lua). */
  localNames?: (node: TSNode) => string[];
  /**
   * `prefix` is the header up to the declared name — where every language here
   * but Solidity writes its visibility keyword. Rules that look for a keyword
   * read it rather than the whole header, whose parameters and default values
   * are free text: `setPrivate(bool $private)` is not private, and
   * `register(Object internal)` is not `internal`. When the name cannot be
   * located in the tree, `prefix` is the whole header.
   */
  exported: (header: string, name: string, prefix: string) => boolean;
  // Import-statement node types. Specifiers are NOT read from the tree (both
  // tiers use extract/imports.ts); the table marks the node types for grammar
  // coverage and gates the JS/TS imported-names pass (`import_statement`).
  imports?: Record<string, "string" | "path">;
  // Call-expression node type → how to read the callee name. "function": read the
  // callee/function field, descending to the rightmost segment of a member/
  // attribute/selector/scoped callee. "member": a dedicated member-call node —
  // read its `name` field. "constructor": a new/object-creation node — read the
  // constructed type identifier.
  calls?: Record<string, "function" | "member" | "constructor">;
  /** Where a capitalised call constructs the type it names (see readReceiver's TypeCalls). */
  typeCalls?: TypeCalls;
  // Also surface top-level ASSIGNMENTS of function/class expressions —
  // `res.sendStatus = function sendStatus() {}`, `Foo.prototype.bar = () => {}`,
  // `exports.helper = function () {}` — the CommonJS definition style that
  // declaration-node walks miss entirely (express, connect, older Node code).
  // Two grammar shapes are handled: JS/TS expression_statement>assignment_
  // expression and lua assignment_statement (variable_list = expression_list).
  assignments?: boolean;

  /**
   * Node types that mark everything they wrap as exported. JS/TS `export …`, and
   * `declare …` in a `.d.ts` — an ambient declaration IS the module's public
   * surface, and without this every `.d.ts` in a repo indexed to nothing at all.
   */
  exportMarkers?: Set<string>;

  /**
   * Per-node-type name reader, for shapes the generic `nameOf` gets wrong.
   * Returning undefined SKIPS the node — which is how Go's embedded struct
   * fields (`struct { Scheduler }`, a field_declaration with a type and no name)
   * stay out of the symbol table and become an `extends` relation instead.
   */
  nameFrom?: Record<string, (node: TSNode) => string | undefined>;

  /**
   * Every name a declaration node binds, for a node that can bind SEVERAL —
   * Go's `var a, b = 1, 2`, Java's `int x, y;`, PHP's `public $a, $b;`, C's
   * `int x, *y;`. The single-name readers stop at the first, so the rest of the
   * list was never indexed. Each name becomes a symbol sharing the node's line,
   * signature and doc; a node binding one name is read as before.
   */
  namesFrom?: Record<string, (node: TSNode) => string[]>;

  /**
   * Per-node-type kind chooser, for one node type that is two declarations.
   * C++ spells a method declaration and a data member both `field_declaration`,
   * and a namespace-scope constant and a free function both `declaration`;
   * only the presence of a function_declarator tells them apart.
   */
  kindFrom?: Record<string, (node: TSNode) => string | undefined>;

  /**
   * Container node types that QUALIFY their members with a type name. Rust's
   * `impl Scheduler { … }` is not itself a declaration, so without this its
   * methods surfaced as unparented top-level `new`/`dispatch`/`fmt` symbols —
   * colliding with every same-named method in the repo.
   */
  parentFrom?: Record<string, (node: TSNode) => string | undefined>;

  /**
   * Where a declaration's members hang when that is not the declaration itself.
   * The walk descends into a declaration's CONTAINER children; C's
   * `typedef struct { … } T` keeps its field list one level further down, inside
   * the struct_specifier under the typedef's `type` field. Returning undefined
   * means "the declaration itself", the default.
   */
  bodyFrom?: Record<string, (node: TSNode) => TSNode | undefined>;

  /**
   * Container node types whose members are public regardless of the visibility
   * heuristic: `impl Trait for Type` members are part of the trait's public
   * contract even without `pub`.
   */
  publicMembersIn?: Record<string, (node: TSNode) => boolean>;

  /** Read a symbol's doc from the first string INSIDE its body (Python docstrings). */
  docstring?: boolean;

  /**
   * Read a symbol's doc from somewhere neither a preceding comment nor a
   * docstring: Elixir documents with an `@doc "…"` module ATTRIBUTE, which is a
   * sibling expression, not a comment. Tried before the generic paths.
   */
  docFrom?: (node: TSNode) => string | undefined;

  /**
   * Honour section markers that flip visibility for the members that follow —
   * C++ `private:` / `public:` (an `access_specifier` node) and Ruby's bare
   * `private` (an identifier at body scope). Members default to public; C++
   * headers are the interface, and a `class`-vs-`struct` default would make the
   * common `class X { public: … }` case pay for the uncommon one.
   */
  sectionVisibility?: (node: TSNode) => boolean | undefined;

  /**
   * Containers that open a visibility section of their own, starting public
   * whatever the enclosing body's section says: Ruby's `class << self`, whose
   * methods a bare `private` above it does not reach.
   */
  sectionScopes?: Set<string>;

  /**
   * A body child that WRAPS declarations and states their visibility inline —
   * Ruby's `private def helper`, `protected attr_reader :x`,
   * `private_class_method def self.build`. The walk visits the wrapped nodes in
   * its place, as members of the same body, with that visibility for them alone.
   */
  inlineVisibility?: (node: TSNode) => { nodes: TSNode[]; public: boolean } | undefined;

  /** Force non-exported even inside an `export`ed declaration (TS `private`/`protected` members). */
  privateMember?: (node: TSNode) => boolean;

  /**
   * Force exported for a declaration whose visibility keyword is never written
   * because the language implies it. A Java or C# RECORD component is a public
   * accessor spelled `String name`, so the `public`-keyword heuristic reads it as
   * private — the same problem PUBLIC_MEMBER_KINDS solves for interface members,
   * but decided per NODE rather than by the owner's kind, since a record's other
   * members really can be private.
   */
  publicMember?: (node: TSNode) => boolean;

  /**
   * A mapped call node that is NOT a call site. Elixir needs this because its
   * declarations are macro calls: the inner `start(queue)` of `def start(queue)`
   * is the signature, and a module attribute (`@max_attempts 5`) is a call too.
   * Structural rather than a (name, line) match, so a genuine same-line
   * recursion still registers.
   */
  skipCall?: (node: TSNode) => boolean;

  /**
   * Calls no call node says: Ruby's `normalize`, without argument, receiver or
   * parentheses, is a plain identifier. Given what the file declares and which
   * types inherit from which, the start of each such site.
   */
  bareCalls?: (root: TSNode, symbols: readonly CodeSymbol[], relations: readonly RawRelation[]) => Set<number>;

  /** Emit a bare identifier child of these containers as this kind (TS `enum { A, B }`). */
  bareMembers?: Record<string, string>;

  /**
   * Node types that stay indexable INSIDE a function body even though their kind
   * is not function-like. The nested filter exists to keep locals out; a language
   * that spells "named constant" and "local binding" as different nodes (Rust's
   * `static_item` vs `let_declaration`) can say so here rather than lose both.
   */
  nestedDefs?: Set<string>;

  /**
   * The last resort: extra symbols a container child declares that no table
   * above can describe. Used by Python (module/class-scope assignments are the
   * only way constants and dataclass fields exist) and Ruby (`MAX = 5`,
   * `attr_reader :queue`). An extra is placed, signed and given visibility from
   * the child itself, or from `node` when the declaring part is narrower — one
   * constructor parameter that declares a property (TypeScript, PHP).
   */
  extraMembers?: (
    node: TSNode,
    ctx: { ownerKind?: string; inFunctionBody: boolean; publicNames?: Set<string> },
  ) => { name: string; kind: string; node?: TSNode }[];

  /**
   * The public surface a module DECLARES, overriding the naming convention for
   * its top-level names: Python's `__all__`. Undefined when the module states
   * none (or computes it at runtime).
   */
  publicNames?: (root: TSNode) => Set<string> | undefined;

  /**
   * Inheritance the declaration states: `extends` / `implements` targets, keyed
   * by node type. `ctx.self` is the declaring symbol — the declaration's own name
   * for a class/interface, the impl target for Rust, the enclosing class for a
   * Ruby `include`.
   *
   * The graph had no way to express "B is a kind of A", so "who implements this
   * interface" and "what overrides this method" were unanswerable from the index.
   */
  relationsFrom?: Record<string, (node: TSNode, ctx: { self?: string }) => RawRelation[]>;
}

/**
 * Kinds whose MEMBERS are public in every language here: an interface method, a
 * trait method and an enum constant are reachable by anyone who can name the
 * type, whatever modifier keyword the declaration lacks. Without this, Java and
 * C# interface members and Java enum constants all read as private, because the
 * `public` keyword they inherit is never written.
 */
export const PUBLIC_MEMBER_KINDS = new Set(["interface", "trait", "enum", "protocol", "annotation"]);

/** Kinds whose body is executable code, so members found inside are locals, not API. */
export const FUNCTION_KINDS = new Set(["function", "method", "def", "constructor", "operator"]);

/** Node types that are a function/class VALUE — a declarator holding one is a definition. */
export const FUNCTION_VALUE_TYPES = new Set([
  "function",
  "function_expression",
  "arrow_function",
  "generator_function",
  "class",
  "function_definition",
  "lambda",
]);

// Keyword rules read the modifier PREFIX (see LangSpec.exported), never the
// whole header: a keyword in a parameter list or a default string used to flip
// the declaration, and Scala's `class Svc(val name: String, private val secret:
// Int)` marked the whole CLASS private for one constructor parameter.
const byPublicKeyword = (_h: string, _n: string, prefix: string): boolean => /\b(public|internal)\b/.test(prefix);
// Scala is public by default; `private`/`protected` modifiers sit on the
// declaration's header (same stance as the regex tier).
const byNotPrivate = (_h: string, _n: string, prefix: string): boolean => !/\b(private|protected)\b/.test(prefix);
// Lua: `local function f` is file-local by construction. Assignment-style
// `local f = function()` stays exported — regex-tier parity (its rule marks
// those exported), and the `local` keyword lives on the wrapping
// variable_declaration, outside the assignment node this line is read from.
const byNotLocal = (line: string): boolean => !/^local\b/.test(line);
const byPub = (_h: string, _n: string, prefix: string): boolean => /\bpub\b/.test(prefix);
const byCapital = (_l: string, name: string): boolean => /^[A-Z]/.test(name);
const byPyConvention = (_l: string, name: string): boolean => !name.startsWith("_") || /^__\w+__$/.test(name);
const always = (): boolean => true;
// JS/TS export is structural (an `export` statement wraps the declaration); a
// bare declaration is module-private, so the name/header heuristic never marks it.
const neverExport = (): boolean => false;

// `if __name__ == "__main__":` is the SCRIPT half of a module. Now that the walk
// descends into `if` blocks, what the guard assigns (`parser = ArgumentParser()`,
// `args = parser.parse_args()`) would read as module constants, yet none of it
// exists when the module is imported. Checked only on the assignment path, the
// one place that noise could come from; ancestors are few at module scope.
const MAIN_GUARD = /^(__name__\s*==\s*(["'])__main__\2|(["'])__main__\3\s*==\s*__name__)$/;
function underMainGuard(node: TSNode): boolean {
  for (let p = node.parent; p && p.type !== "module"; p = p.parent) {
    if (p.type === "if_statement" && MAIN_GUARD.test(p.childForFieldName("condition")?.text ?? "")) return true;
  }
  return false;
}

// A name a module- or class-level loop assigns is its working variable, rebound
// on every turn: not a constant, unlike a function or a class declared there.
function underLoop(node: TSNode): boolean {
  for (let p = node.parent; p && p.type !== "class_definition"; p = p.parent) {
    if (p.type === "for_statement" || p.type === "while_statement") return true;
  }
  return false;
}

// `__all__` is the list `from m import *` exports and API docs publish — the
// module saying which of its names are public, where the underscore rule only
// guesses. Read statically, in every form the standard library writes it:
// `__all__ = […]`/`(…)` (typed or not), `+= […]`, `.extend([…])`,
// `.append("x")`, at module scope or under a module-level `if`/`try`. Any
// other write — a comprehension, `other.__all__ + […]`, `.extend(names())` —
// is computed at runtime; no static reading of it is honest, so the module
// keeps the convention (undefined), as it does when it declares no `__all__`.
const MODULE_BLOCKS = new Set(["block", "if_statement", "elif_clause", "else_clause", "try_statement", "except_clause", "finally_clause", "with_statement"]);
function pythonAll(root: TSNode): Set<string> | undefined {
  const names = new Set<string>();
  let declared = false;
  // A plain string literal's value; undefined for an f-string with a hole or
  // an implicit concatenation.
  const literal = (n: TSNode | undefined): string | undefined => {
    if (n?.type !== "string" || n.namedChildren.some((c) => c.type === "interpolation")) return undefined;
    const parts = n.namedChildren.filter((c) => c.type === "string_content");
    return parts.length <= 1 ? (parts[0]?.text ?? "") : undefined;
  };
  const literals = (n: TSNode | null | undefined): string[] | undefined => {
    if (n?.type !== "list" && n?.type !== "tuple") return undefined;
    const out: string[] = [];
    for (const c of n.namedChildren) {
      const v = literal(c);
      if (v === undefined) return undefined;
      out.push(v);
    }
    return out;
  };
  const isAll = (n: TSNode | null | undefined): boolean => n?.type === "identifier" && n.text === "__all__";
  // The values one statement adds, [] when it does not touch `__all__`, and
  // undefined when it writes it dynamically.
  const added = (stmt: TSNode, inBlock: boolean): string[] | undefined => {
    const e = stmt.namedChildren[0];
    if (!e) return [];
    if ((e.type === "assignment" || e.type === "augmented_assignment") && isAll(e.childForFieldName("left"))) {
      if (e.type === "assignment") {
        declared = true;
        // At module scope it replaces the list; in a block it is one of several
        // branches, and any of them may be the one that ran.
        if (!inBlock) names.clear();
      } else if (e.childForFieldName("operator")?.text !== "+=") return undefined;
      return literals(e.childForFieldName("right"));
    }
    const fn = e.type === "call" ? e.childForFieldName("function") : null;
    if (fn?.type !== "attribute" || !isAll(fn.childForFieldName("object"))) return [];
    const arg = e.childForFieldName("arguments")?.namedChildren;
    const method = fn.childForFieldName("attribute")?.text;
    if (method === "extend" && arg?.length === 1) return literals(arg[0]);
    const one = method === "append" && arg?.length === 1 ? literal(arg[0]) : undefined;
    return one === undefined ? undefined : [one];
  };
  const visit = (container: TSNode, inBlock = false): boolean => {
    for (const stmt of container.namedChildren) {
      if (MODULE_BLOCKS.has(stmt.type)) {
        if (!visit(stmt, true)) return false;
        continue;
      }
      if (stmt.type !== "expression_statement") continue;
      const values = added(stmt, inBlock);
      if (values === undefined) return false;
      for (const v of values) names.add(v);
    }
    return true;
  };
  return visit(root) && declared ? names : undefined;
}

// A conversion operator (`operator bool() const`) is an `operator_cast` holding
// an abstract_function_declarator, so a test for function_declarator alone
// filed it as a data member.
const hasFunctionDeclarator = (node: TSNode): boolean =>
  findFirst(node, (n) => n.type === "function_declarator" || n.type === "operator_cast") !== undefined;

// The names a repeated field holds, in source order: Go's `name`s, the
// `variable_declarator`s of Java and C#. A grammar can file the separating
// commas under the field too (Go's const_spec does), so only identifiers count.
const fieldNames = (field: string) => (node: TSNode): string[] =>
  node.childrenForFieldName(field).flatMap((n) => (/identifier$/.test(n.type) ? n.text : []));
const csharpDeclaratorNames = (node: TSNode): string[] =>
  (childOfType(node, "variable_declaration")?.namedChildren ?? []).flatMap((d) =>
    d.type === "variable_declarator" ? (d.childForFieldName("name")?.text ?? []) : [],
  );
const declaratorNames = (node: TSNode): string[] =>
  node.childrenForFieldName("declarator").flatMap((d) => d.childForFieldName("name")?.text ?? []);

// --- C and C++ share their preprocessor and their `typedef struct` idiom -----

// `int x, *y, z[3];` — one name per `declarator`, each at the end of its own
// chain (pointer, array, init, function declarators wrap it). A bare
// identifier declarator IS the name.
const cDeclaratorNames = (node: TSNode): string[] =>
  node
    .childrenForFieldName("declarator")
    .flatMap((d) => (d.namedChildren.length > 0 ? (nameOf(d) ?? []) : /identifier$/.test(d.type) ? d.text : []));

const TAGGED_SPECIFIER: Record<string, string> = {
  struct_specifier: "struct",
  union_specifier: "union",
  enum_specifier: "enum",
  class_specifier: "class",
};

// `typedef struct job { int id; } job_t;` keeps its members inside the
// struct_specifier under the typedef's `type` field — a child no container list
// names, so the walk emitted `job_t` and never looked inside. cJSON's `cJSON`,
// the one struct its whole API is about, indexed with no fields at all.
const typedefBody = (node: TSNode): TSNode | undefined => {
  const t = node.childForFieldName("type");
  return t && TAGGED_SPECIFIER[t.type] && t.childForFieldName("body") ? t : undefined;
};

// The TAG of that struct (`job`) is a name in its own right — code writes
// `struct job *next` — so it is emitted beside the typedef, unless the two are
// spelled the same (`typedef struct cJSON {…} cJSON`). A body-less typedef
// (`typedef struct opaque opaque_t;`) defines no tag and emits none.
function typedefTag(node: TSNode): { name: string; kind: string }[] {
  if (node.type !== "type_definition") return [];
  const t = typedefBody(node);
  const tag = t?.childForFieldName("name")?.text;
  return t && tag && tag !== nameOf(node) ? [{ name: tag, kind: TAGGED_SPECIFIER[t.type]! }] : [];
}

// A valueless `#define ACME_SCHEDULER_H` directly inside the `#ifndef` of the
// same name is a header's include guard: every header has one and it names
// nothing a reader looks up. A guard wraps the rest of the header; an `#ifndef`
// holding nothing but its define (`#ifndef API\n#define API\n#endif`) is a
// real default and stays.
function isIncludeGuard(node: TSNode): boolean {
  if (node.childForFieldName("value")) return false;
  const guard = node.parent;
  if (guard?.type !== "preproc_ifdef" || guard.namedChildCount <= 2) return false;
  if (guard.childForFieldName("name")?.text !== node.childForFieldName("name")?.text) return false;
  return guard.firstChild?.type === "#ifndef";
}

// `void Widget::draw() const {…}` defines a MEMBER out of line, and its class is
// the scope nearest the name (`Outer::Inner::deep` → Inner). Without this the
// definition hung off the enclosing namespace, so a .cc file's methods could
// not be tied to the class they implement — 243 of leveldb's 993 functions.
// Also covers a static data member defined out of line (`int Widget::count = 0;`).
function cppMemberScope(node: TSNode): string | undefined {
  let d = node.childForFieldName("declarator");
  while (d && d.type !== "qualified_identifier") d = nextDeclarator(d);
  let scope: TSNode | null = null;
  while (d?.type === "qualified_identifier") {
    scope = d.childForFieldName("scope");
    d = d.childForFieldName("name");
  }
  return scope ? readTypeName(scope) : undefined;
}

// A Scala or Kotlin constructor parameter declares a MEMBER when `val`/`var` is
// the last word before its name — after any modifier or annotation. A
// start-of-text test dropped every modified one (`private val secret`,
// `@Transient var z`), which the tags.scm oracle then listed as missing.
function memberKeyword(node: TSNode, name: TSNode | undefined | null): string | undefined {
  if (!name) return undefined;
  return /\b(val|var)\s*$/.exec(node.text.slice(0, name.startIndex - node.startIndex))?.[1];
}

// Elixir's declaring macros, by callee name. Anything not here is an ordinary
// call, not a declaration.
const ELIXIR_DEFS: Record<string, string> = {
  defmodule: "module",
  defprotocol: "protocol",
  defimpl: "impl",
  defstruct: "struct",
  defexception: "exception",
  def: "function",
  defp: "function",
  defmacro: "macro",
  defmacrop: "macro",
  defguard: "guard",
  defguardp: "guard",
  defdelegate: "function",
};

// A guarded head — `def fetch(id) when is_integer(id)`, and every `defguard` —
// wraps the declared head in a `when` operator, so the macro's first argument
// is that operator rather than the `fetch(id)` call. Reading through it is the
// difference between indexing a pattern-matched function and dropping it.
const isElixirGuard = (n: TSNode): boolean =>
  n.type === "binary_operator" && n.childForFieldName("operator")?.text === "when";
const elixirHead = (arg: TSNode): TSNode => (isElixirGuard(arg) ? (arg.childForFieldName("left") ?? arg) : arg);

// A Lua function stored in a table — `function M.go()`, `function M:start()`,
// `M.alias = function() end` — is the table's MEMBER, the way a Go receiver or
// a Rust impl owns its methods: named by its last segment, parented to the
// table path. Named "M.go" whole, it could never meet a call site, which reads
// `u.go()` as "go" — so no module function had a caller and deadcode flagged
// every one. Undefined for a target that is not a plain name path (`t[k]`).
export function luaMember(target: TSNode | null | undefined): { name: string; table?: string } | undefined {
  if (!target) return undefined;
  if (target.type === "identifier") return { name: target.text };
  if (target.type !== "dot_index_expression" && target.type !== "method_index_expression") return undefined;
  const table = target.childForFieldName("table");
  const field = target.childForFieldName("field") ?? target.childForFieldName("method");
  return table && field && /^[\w.]+$/.test(table.text) ? { name: field.text, table: table.text } : undefined;
}

// Ruby's visibility methods, by whether what they wrap ends up public. Called
// with a definition (`private def x`), they apply to it alone.
const RUBY_VISIBILITY: Record<string, boolean> = {
  public: true,
  private: false,
  protected: false,
  module_function: true,
  public_class_method: true,
  private_class_method: false,
};

// `Point = Struct.new(:x, :y) do … end` defines a CLASS, whose block body holds
// its methods — `Class.new(Base)`, `Module.new` and `Data.define` likewise.
// Read as a plain constant, the block was never walked.
const RUBY_CLASS_FACTORY: Record<string, string> = {
  "Struct.new": "class",
  "Class.new": "class",
  "Data.define": "class",
  "Module.new": "module",
};
function rubyFactoryKind(node: TSNode): string | undefined {
  if (node.childForFieldName("left")?.type !== "constant") return undefined;
  const call = node.childForFieldName("right");
  if (call?.type !== "call") return undefined;
  return RUBY_CLASS_FACTORY[`${call.childForFieldName("receiver")?.text}.${call.childForFieldName("method")?.text}`];
}

// HCL/Terraform declares everything as a labelled block. Only these top-level
// block types name something a reader looks up; `lifecycle`, `ingress` and the
// rest are nested configuration, and treating them as symbols would bury the
// real ones.
const HCL_BLOCKS = new Set(["resource", "data", "variable", "output", "module", "provider", "locals", "terraform"]);

const TERRAFORM_SPEC: LangSpec = {
  lang: "terraform",
  defs: { block: "block" },
  containers: new Set(["config_file", "body"]),
  exported: always,
  kindFrom: {
    block: (node) => {
      const type = node.namedChildren.find((c) => c.type === "identifier")?.text;
      return type && HCL_BLOCKS.has(type) ? type : undefined;
    },
  },
  nameFrom: {
    // A block's identity is its labels: `resource "aws_instance" "web"` is
    // addressed as aws_instance.web, which is exactly how Terraform names it.
    block: (node) => {
      const labels = node.namedChildren
        .filter((c) => c.type === "string_lit")
        .map((c) => c.text.replace(/^"|"$/g, ""));
      if (labels.length) return labels.join(".");
      return node.namedChildren.find((c) => c.type === "identifier")?.text;
    },
  },
};

// A constructor parameter with a visibility, `readonly` or `override` modifier
// DECLARES a class property — TypeScript's parameter property, the form every
// NestJS/Angular service injects its dependencies with. PHP 8 spells the same
// thing `property_promotion_parameter`. The constructor's other parameters are
// arguments. Parented to the class (the constructor's container), not to the
// constructor.
function tsParameterProperties(node: TSNode, ctx: { inFunctionBody: boolean }): { name: string; kind: string; node: TSNode }[] {
  if (ctx.inFunctionBody || node.type !== "method_definition" || node.childForFieldName("name")?.text !== "constructor") return [];
  const out: { name: string; kind: string; node: TSNode }[] = [];
  for (const p of node.childForFieldName("parameters")?.namedChildren ?? []) {
    if (p.type !== "required_parameter" && p.type !== "optional_parameter") continue;
    // `readonly` is an anonymous token; the other two are named modifier nodes.
    if (!p.children.some((c) => c.type === "accessibility_modifier" || c.type === "override_modifier" || c.type === "readonly"))
      continue;
    const name = p.childForFieldName("pattern");
    if (name?.type === "identifier") out.push({ name: name.text, kind: "property", node: p });
  }
  return out;
}

function phpPromotedProperties(node: TSNode, ctx: { inFunctionBody: boolean }): { name: string; kind: string; node: TSNode }[] {
  if (ctx.inFunctionBody || node.type !== "method_declaration") return [];
  if (!/^__construct$/i.test(node.childForFieldName("name")?.text ?? "")) return [];
  const out: { name: string; kind: string; node: TSNode }[] = [];
  for (const p of node.childForFieldName("parameters")?.namedChildren ?? []) {
    if (p.type !== "property_promotion_parameter") continue;
    const name = p.childForFieldName("name")?.text.replace(/^\$/, "");
    if (name) out.push({ name, kind: "property", node: p });
  }
  return out;
}

// TypeScript is the base for tsx and javascript, so it is a named const rather
// than indexed back out of SPECS (which noUncheckedIndexedAccess would widen to
// `LangSpec | undefined`, breaking the derived spreads below).
const TS_SPEC: LangSpec = {
  lang: "typescript",
  defs: {
    function_declaration: "function",
    generator_function_declaration: "function",
    // `declare function f(): void` and an overload signature — the ENTIRE
    // content of a typical `.d.ts`, previously indexed as nothing.
    function_signature: "function",
    class_declaration: "class",
    abstract_class_declaration: "class",
    interface_declaration: "interface",
    type_alias_declaration: "type",
    enum_declaration: "enum",
    enum_assignment: "enum-member",
    method_definition: "method",
    method_signature: "method",
    abstract_method_signature: "method",
    // Interface members and class fields — the shape of the data, and the half
    // of a TypeScript API that an index of declarations alone never showed.
    property_signature: "property",
    public_field_definition: "property",
    // The three ANONYMOUS interface members. `property_signature` and
    // `method_signature` were already mapped, so these were the one remaining
    // part of a `.d.ts` still invisible: a callable interface, a constructor
    // type, an index signature. They carry no name node — see nameFrom.
    call_signature: "call-signature",
    construct_signature: "construct-signature",
    index_signature: "index-signature",
    // `namespace X {}` / `module X {}`
    internal_module: "namespace",
    module: "namespace",
    variable_declarator: "const",
  },
  containers: new Set([
    "class_body",
    "export_statement",
    "ambient_declaration",
    "program",
    "lexical_declaration",
    "variable_declaration",
    "interface_body",
    "object_type",
    "enum_body",
    // Function bodies, for nested declarations — route handlers, hooks, helper
    // closures.
    //
    // `statement_block` alone was NOT enough, and the gap was measured: the walk
    // descends into a non-declaration node only when THAT node's own type is a
    // container, so listing the block without the statements that OWN one stops
    // the descent exactly one node short. Same declaration, one block apart, one
    // indexed and one not:
    //
    //   function f() { function a() {} }      → found
    //   try { function a() {} } catch {}      → lost
    //   if (x) { function a() {} }            → lost
    //   app.get("/x", (req, res) => { … })    → lost
    //
    // That last one is the case this comment already claimed to support. The
    // AST-vs-regex differential found 91 such declarations in THIS repo alone,
    // including every closure `src/ast/extract.ts` is built from — `walk`,
    // `emit`, `walkChildren`, `walkBody`, `docOf` — all declared inside a `try`,
    // so codeindex could not find its own AST walk by name.
    "statement_block",
    "try_statement",
    "catch_clause",
    "finally_clause",
    "if_statement",
    "else_clause",
    "for_statement",
    "for_in_statement",
    "while_statement",
    "do_statement",
    "switch_statement",
    "switch_body",
    "switch_case",
    "switch_default",
    "labeled_statement",
    "return_statement",
    // A callback passed as an argument: expression_statement → call_expression →
    // arguments → arrow_function → statement_block. Every link has to be walkable
    // or the chain breaks at the first missing one.
    "expression_statement",
    "call_expression",
    "arguments",
    "arrow_function",
    "function_expression",
    "function",
    // The IIFE's own link: `(function () { … })()` parses as
    // expression_statement → call_expression → parenthesized_expression →
    // function_expression, and without the parens listed the descent stopped one
    // node short — the same break the statement containers above were added for.
    // Whole categories of file are written inside one (browser scripts, UMD and
    // loader bundles), so for those the index held no functions at all. Named by
    // the ctags differential on a real loader script.
    "parenthesized_expression",
  ]),
  exported: neverExport, // export is tracked structurally; see LangSpec.exportMarkers
  exportMarkers: new Set(["export_statement", "ambient_declaration"]),
  bareMembers: { enum_body: "enum-member" },
  nameFrom: {
    // Anonymous by construction: an interface's call/construct/index signature
    // has no identifier to read. Naming them after the FORM they take keeps them
    // addressable and stable instead of dropping them for want of a name.
    call_signature: () => "(call)",
    construct_signature: () => "(construct)",
    index_signature: (node) => `[${node.namedChildren.find((c) => c.type === "identifier")?.text ?? "key"}]`,
  },
  privateMember: (node) => {
    for (const c of node.namedChildren) {
      if (c.type === "accessibility_modifier" && /^(private|protected)/.test(c.text)) return true;
      // `#field` — private by syntax, with no modifier keyword.
      if (c.type === "private_property_identifier") return true;
    }
    return false;
  },
  imports: { import_statement: "string" },
  calls: { call_expression: "function", new_expression: "constructor" },
  assignments: true,
  extraMembers: tsParameterProperties,
  relationsFrom: {
    class_declaration: tsHeritage,
    abstract_class_declaration: tsHeritage,
    interface_declaration: (node, ctx) =>
      ctx.self
        ? heritageTargets(childOfType(node, "extends_type_clause")).map((to) => rel("extends", ctx.self!, to, node))
        : [],
  },
};

export const SPECS: Record<string, LangSpec> = {
  typescript: TS_SPEC,
  tsx: { ...TS_SPEC, lang: "typescript" },
  javascript: {
    ...TS_SPEC,
    lang: "javascript",
    defs: {
      function_declaration: "function",
      generator_function_declaration: "function",
      class_declaration: "class",
      method_definition: "method",
      field_definition: "property",
      variable_declarator: "const",
    },
  },
  python: {
    lang: "python",
    defs: { function_definition: "function", class_definition: "class" },
    containers: new Set([
      "block",
      "decorated_definition",
      "module",
      // Compound statements, for the same reason TypeScript lists its own: the
      // walk only descends through a node whose type is a container, so `block`
      // alone stopped one level short of every declaration under an `if`/`try`.
      // Python declares conditionally all the time — `if TYPE_CHECKING:` (seven
      // classes in flask/globals.py), `except ImportError:` fallbacks, version
      // switches — and the regex tier found all of them while the AST tier did
      // not. None of these enters a function, so a local stays a local and a
      // module-level assignment inside one stays a module constant.
      "if_statement",
      "elif_clause",
      "else_clause",
      "try_statement",
      "except_clause",
      "finally_clause",
      "with_statement",
      "match_statement",
      "case_clause",
      // What a loop assigns is left out of the constants (see underLoop).
      "for_statement",
      "while_statement",
    ]),
    exported: byPyConvention,
    publicNames: pythonAll,
    imports: { import_statement: "path", import_from_statement: "path" },
    calls: { call: "function" },
    typeCalls: "qualified",
    docstring: true,
    // Python has no interfaces, so every base is an `extends`; graph resolution
    // reclassifies one that turns out to name a Protocol.
    relationsFrom: {
      class_definition: (node, ctx) =>
        ctx.self
          ? heritageTargets(node.childForFieldName("superclasses")).map((to) => rel("extends", ctx.self!, to, node))
          : [],
    },
    // Python declares constants and dataclass fields by ASSIGNING them; there is
    // no declaration node to map. `X = 1` at module scope is a constant, the same
    // shape inside a class body is a field, and inside a function it is a local
    // (excluded via ctx.inFunctionBody).
    extraMembers: (node, ctx) => {
      if (ctx.inFunctionBody) return [];
      // `from .app import Flask as Flask` — PEP 484's explicit re-export marker.
      // Redundant-looking aliasing is the language's way of saying "this name is
      // part of MY public surface", which is exactly what a package's
      // `__init__.py` is made of: flask re-exports 39 names this way and the
      // index reported none of them. Only the same-name form counts, so an
      // ordinary `import x as y` rename is still just an import.
      // A name the module imports and lists in `__all__` is re-exported the
      // same way — `from .decoder import JSONDecoder` under
      // `__all__ = ["JSONDecoder", …]` is how json/__init__.py, and most
      // package `__init__.py` files, publish what their submodules define.
      if (node.type === "import_from_statement") {
        const out: { name: string; kind: string }[] = [];
        const from = node.childForFieldName("module_name");
        for (const child of node.namedChildren) {
          if (from && child.startIndex === from.startIndex) continue;
          if (child.type === "aliased_import") {
            const original = child.namedChildren[0]?.text;
            const alias = child.childForFieldName("alias")?.text;
            if (alias && (original === alias || (ctx.ownerKind === undefined && ctx.publicNames?.has(alias))))
              out.push({ name: alias, kind: "reexport" });
          } else if (child.type === "dotted_name" && ctx.ownerKind === undefined && ctx.publicNames?.has(child.text)) {
            out.push({ name: child.text, kind: "reexport" });
          }
        }
        return out;
      }
      if (node.type !== "expression_statement") return [];
      const assign = node.namedChildren[0];
      if (!assign || assign.type !== "assignment") return [];
      if (underMainGuard(node) || underLoop(node)) return [];
      // `a, b = 1, 2` and `a = b = 0` bind every name they list; an attribute
      // or subscript target (`self.x, y = …`) binds nothing here.
      const names: string[] = [];
      for (let a: TSNode | null = assign; a?.type === "assignment"; a = a.childForFieldName("right")) {
        const left = a.childForFieldName("left");
        if (left?.type === "identifier") names.push(left.text);
        else if (left && /^(pattern_list|tuple_pattern|list_pattern)$/.test(left.type)) {
          for (const t of left.namedChildren) {
            const bound = t.type === "list_splat_pattern" ? t.namedChildren[0] : t;
            if (bound?.type === "identifier") names.push(bound.text);
          }
        }
      }
      const kind = ctx.ownerKind === "class" ? "field" : "const";
      return names.map((name) => ({ name, kind }));
    },
  },
  go: {
    lang: "go",
    defs: {
      function_declaration: "function",
      method_declaration: "method",
      type_spec: "type",
      // `type B = int` is NOT a type_spec: tree-sitter-go gives an alias its own
      // node, so every alias — top-level or grouped in `type ( … )` — was
      // dropped. The grammar's own tags.scm misses it too, which is why no
      // oracle comparing against it could notice.
      type_alias: "type",
      const_spec: "const",
      var_spec: "var",
      field_declaration: "field",
      // Interface method sets: `method_spec` through grammar 0.22, renamed
      // `method_elem` in 0.23 — both listed so a grammar bump cannot silently
      // drop every interface method from the index.
      method_spec: "method",
      method_elem: "method",
      // The `package` clause. PHP's `namespace` and Scala's `package` are already
      // symbols — Go's is the same declaration and was the single largest cluster
      // the universal-ctags differential reported against gin (one per file).
      package_clause: "package",
    },
    containers: new Set([
      "type_declaration",
      "const_declaration",
      "var_declaration",
      // A GROUPED `var ( … )` nests its specs in a var_spec_list; the ungrouped
      // form hangs them off var_declaration directly. Only the grouped shape has
      // this extra level, which is why grouped `const ( … )` worked and grouped
      // `var ( … )` did not — 14 exported names per file in gin, found by the
      // universal-ctags differential.
      "var_spec_list",
      "source_file",
      // A struct/interface body hangs one level below its type_spec.
      "struct_type",
      "interface_type",
      "field_declaration_list",
    ]),
    exported: byCapital,
    imports: { import_declaration: "string" },
    // A generic call (`pkg.Fn[Widget](x)`) parses as a conversion to a generic
    // type, which no grammar rule can tell apart from one: it is read as the
    // call it usually is, as `T(x)` is. Any other conversion (`[]byte(s)`) is
    // not a call site.
    calls: { call_expression: "function", type_conversion_expression: "function" },
    typeCalls: "plain",
    skipCall: (node) => node.type === "type_conversion_expression" && node.childForFieldName("type")?.type !== "generic_type",
    // A method's receiver is what it belongs to: `func (s *Scheduler) Start()`
    // is Scheduler.Start, not a free function named Start.
    parentFrom: {
      method_declaration: (node) => readTypeName(node.childForFieldName("receiver")),
    },
    nameFrom: {
      // An EMBEDDED field (`struct { Scheduler }`) has a type and no name. The
      // generic reader would return the type as the field name; returning
      // undefined skips it, and the relation below records the embedding instead.
      field_declaration: (node) => node.childForFieldName("name")?.text,
    },
    namesFrom: { var_spec: fieldNames("name"), const_spec: fieldNames("name"), field_declaration: fieldNames("name") },
    relationsFrom: {
      // Embedding IS Go's inheritance: `type Audited struct { Scheduler }`
      // promotes every Scheduler method onto Audited.
      field_declaration: (node, ctx) => {
        if (!ctx.self || node.childForFieldName("name")) return [];
        const to = readTypeName(node.childForFieldName("type"));
        return to ? [rel("extends", ctx.self, to, node)] : [];
      },
    },
  },
  ruby: {
    lang: "ruby",
    defs: { method: "def", singleton_method: "def", class: "class", module: "module" },
    containers: new Set([
      "class",
      "module",
      "body_statement",
      "program",
      // `class << self` — its methods are the enclosing class's own.
      "singleton_class",
      // The `{ … }` body of a class factory's block (see rubyFactoryKind).
      "block_body",
      // Conditional definitions: `if RUBY_VERSION < …`, `rescue LoadError`.
      "if",
      "unless",
      "elsif",
      "else",
      "then",
      "begin",
      "rescue",
      "ensure",
      "case",
      "when",
      // `included do … end`, `class_methods do … end`: the block's methods are
      // declared for the module that opens it.
      "call",
      "do_block",
    ]),
    // A block opens its own section: a `private` above it does not reach in.
    sectionScopes: new Set(["singleton_class", "do_block"]),
    exported: always,
    kindFrom: { assignment: rubyFactoryKind },
    nameFrom: { assignment: (node) => node.childForFieldName("left")?.text },
    bodyFrom: { assignment: (node) => node.childForFieldName("right")?.childForFieldName("block")?.childForFieldName("body") ?? undefined },
    inlineVisibility: (node) => {
      if (node.type !== "call" || node.childForFieldName("receiver")) return undefined;
      const pub = RUBY_VISIBILITY[node.childForFieldName("method")?.text ?? ""];
      if (pub === undefined) return undefined;
      const nodes = (node.childForFieldName("arguments")?.namedChildren ?? []).filter(
        (a) => a.type === "method" || a.type === "singleton_method" || a.type === "call",
      );
      return nodes.length ? { nodes, public: pub } : undefined;
    },
    // A wrapped definition's doc sits above the wrapping call.
    docFrom: (node) => {
      const call = node.parent?.type === "argument_list" ? node.parent.parent : null;
      return call?.type === "call" && RUBY_VISIBILITY[call.childForFieldName("method")?.text ?? ""] !== undefined
        ? docCommentFor(call)
        : undefined;
    },
    // Ruby models every invocation — dotted, parenthesized, or bare command form
    // (`puts "x"`) — as a `call` node whose callee is the `method` field.
    calls: { call: "function" },
    bareCalls: rubyBareCalls,
    // A bare `private` switches every following definition in the body to
    // private. It is a method call, not a keyword, so nothing but position says so.
    sectionVisibility: (node) =>
      (node.type === "identifier" || node.type === "call") && /^(private|protected)$/.test(node.text)
        ? false
        : node.type === "identifier" && node.text === "public"
          ? true
          : undefined,
    relationsFrom: {
      class: (node, ctx) => {
        if (!ctx.self) return [];
        const superclass = node.childForFieldName("superclass");
        // `class Point < Struct.new(:x)` extends what a call returns: no name
        // here says which class, and `new` is not one.
        if (superclass?.namedChildren.some((c) => c.type === "call")) return [];
        const to = readTypeName(superclass);
        return to ? [rel("extends", ctx.self, to, node)] : [];
      },
      // `include Runnable` mixes a module in — Ruby's only `implements`. It is a
      // method call, so nothing but the callee name identifies it. With a
      // receiver (`klass.extend Mixin`, inside a hook method) it mixes into
      // something else, not into the enclosing declaration.
      call: (node, ctx) => {
        const method = node.childForFieldName("method");
        const receiver = node.childForFieldName("receiver");
        if (!ctx.self || !method || !/^(include|prepend|extend)$/.test(method.text)) return [];
        if (receiver && receiver.type !== "self") return [];
        const out: RawRelation[] = [];
        for (const a of node.childForFieldName("arguments")?.namedChildren ?? []) {
          const to = readTypeName(a);
          if (to) out.push(rel("implements", ctx.self, to, node));
        }
        return out;
      },
    },
    extraMembers: (node, ctx) => {
      if (ctx.inFunctionBody) return [];
      // `MAX_ATTEMPTS = 5` — a constant is an assignment to a `constant` node
      // (unless it builds a class, which the walk declares as one).
      if (node.type === "assignment") {
        const left = node.childForFieldName("left");
        return left?.type === "constant" && !rubyFactoryKind(node) ? [{ name: left.text, kind: "const" }] : [];
      }
      // `attr_reader :queue` declares real accessor methods; nothing else in the
      // file mentions `queue`, so without this the attribute does not exist.
      if (node.type === "call") {
        const method = node.childForFieldName("method");
        if (!method || !/^attr_(reader|writer|accessor)$/.test(method.text)) return [];
        const args = node.childForFieldName("arguments");
        const out: { name: string; kind: string }[] = [];
        for (const a of args?.namedChildren ?? []) {
          if (a.type === "simple_symbol") out.push({ name: a.text.replace(/^:/, ""), kind: "attr" });
        }
        return out;
      }
      return [];
    },
  },
  java: {
    lang: "java",
    defs: {
      class_declaration: "class",
      interface_declaration: "interface",
      annotation_type_declaration: "annotation",
      enum_declaration: "enum",
      enum_constant: "enum-member",
      record_declaration: "record",
      method_declaration: "method",
      constructor_declaration: "constructor",
      compact_constructor_declaration: "constructor",
      field_declaration: "field",
      // `interface Cfg { int MAX = 5; }` — an interface constant is its OWN node,
      // not a field_declaration, so interface constants were invisible.
      constant_declaration: "field",
      // `@interface Marker { String value(); }` — the annotation type was mapped
      // and its body was a container, but its ELEMENTS had no entry, so every
      // `@interface` in a repo indexed as an empty shell.
      annotation_type_element_declaration: "method",
    },
    containers: new Set([
      "class_body",
      "interface_body",
      "enum_body",
      "enum_body_declarations",
      "annotation_type_body",
      "program",
      // A record's components ARE its public accessors.
      "formal_parameters",
      // A class, record, enum or interface may be local to a method.
      "block",
      "constructor_body",
    ]),
    codeBlocks: new Set(["block", "constructor_body"]),
    exported: byPublicKeyword,
    imports: { import_declaration: "path" },
    calls: { method_invocation: "function", object_creation_expression: "constructor" },
    kindFrom: {
      // A RECORD's components are its public accessors and belong in the index; a
      // method's or constructor's parameters are arguments and do not. Both are
      // `formal_parameter` under `formal_parameters`, so only the grandparent
      // distinguishes them.
      formal_parameter: (node) => (node.parent?.parent?.type === "record_declaration" ? "field" : undefined),
    },
    publicMember: (node) => node.parent?.parent?.type === "record_declaration",

    nameFrom: {
      // `private final List<JobSpec> pending = …` — the generic reader's last
      // resort would return the TYPE (`List`); the name is on the declarator.
      field_declaration: (node) => findFirst(node, (n) => n.type === "variable_declarator")?.childForFieldName("name")?.text,
      // Same declarator shape as a field.
      constant_declaration: (node) => findFirst(node, (n) => n.type === "variable_declarator")?.childForFieldName("name")?.text,
    },
    namesFrom: { field_declaration: declaratorNames, constant_declaration: declaratorNames },
    relationsFrom: {
      class_declaration: (node, ctx) => {
        if (!ctx.self) return [];
        const out: RawRelation[] = [];
        for (const to of heritageTargets(node.childForFieldName("superclass"))) out.push(rel("extends", ctx.self, to, node));
        const interfaces = node.childForFieldName("interfaces");
        for (const to of heritageTargets(childOfType(interfaces ?? node, "type_list") ?? interfaces))
          out.push(rel("implements", ctx.self, to, node));
        return out;
      },
      interface_declaration: (node, ctx) => {
        const extendsClause = node.childForFieldName("interfaces") ?? childOfType(node, "extends_interfaces");
        return ctx.self
          ? heritageTargets(childOfType(extendsClause ?? node, "type_list") ?? extendsClause).map((to) =>
              rel("extends", ctx.self!, to, node),
            )
          : [];
      },
      record_declaration: (node, ctx) => {
        const interfaces = node.childForFieldName("interfaces");
        return ctx.self
          ? heritageTargets(childOfType(interfaces ?? node, "type_list") ?? interfaces).map((to) =>
              rel("implements", ctx.self!, to, node),
            )
          : [];
      },
    },
  },
  rust: {
    lang: "rust",
    defs: {
      function_item: "function",
      // A trait's method declarations have no body and are a different node.
      function_signature_item: "function",
      struct_item: "struct",
      enum_item: "enum",
      enum_variant: "enum-member",
      field_declaration: "field",
      trait_item: "trait",
      type_item: "type",
      associated_type: "type",
      mod_item: "mod",
      const_item: "const",
      static_item: "static",
      union_item: "union",
      macro_definition: "macro",
    },
    containers: new Set([
      "impl_item",
      "declaration_list",
      "source_file",
      "field_declaration_list",
      "enum_variant_list",
      // `extern "C" { fn … }` — an FFI block's items sit in a declaration_list
      // under this node, so without it a crate's whole foreign interface was
      // unreachable by the walk.
      "foreign_mod_item",
      // A `fn` or `struct` declared inside a function body. The AST-vs-regex
      // differential found 21 of these in ripgrep that the AST tier missed and
      // the regex tier caught — the cheapest oracle in the repo pointing
      // straight at a hole.
      "block",
    ]),
    exported: byPub,
    calls: { call_expression: "function" },
    typeCalls: "qualified",
    parentFrom: {
      // `impl Scheduler` / `impl Display for Scheduler` — the members belong to
      // the TYPE in both forms (the trait is recorded as a relation, not a parent).
      impl_item: (node) => readTypeName(node.childForFieldName("type")),
    },
    // `static ARGS_GZIP: &[&str] = …` inside a function is a named, addressable
    // declaration — Rust keeps `let` for the local binding, so these two node
    // types are never one. ripgrep declares ~15 of them inside functions and the
    // ctags differential caught every one.
    nestedDefs: new Set(["const_item", "static_item"]),
    publicMembersIn: {
      // A trait implementation's methods are callable by anyone holding the
      // trait, so `pub` is neither required nor allowed on them.
      impl_item: (node) => node.childForFieldName("trait") !== null,
    },
    relationsFrom: {
      impl_item: (node, ctx) => {
        const to = readTypeName(node.childForFieldName("trait"));
        return ctx.self && to ? [rel("implements", ctx.self, to, node)] : [];
      },
    },
  },
  c_sharp: {
    lang: "csharp",
    defs: {
      class_declaration: "class",
      interface_declaration: "interface",
      struct_declaration: "struct",
      enum_declaration: "enum",
      enum_member_declaration: "enum-member",
      record_declaration: "record",
      delegate_declaration: "delegate",
      method_declaration: "method",
      constructor_declaration: "constructor",
      property_declaration: "property",
      indexer_declaration: "indexer",
      operator_declaration: "operator",
      field_declaration: "field",
      event_declaration: "event",
      event_field_declaration: "event",
      // `property_declaration` and `operator_declaration` were mapped; a
      // user-defined conversion and a finalizer were not, and both are part of
      // the type's surface.
      conversion_operator_declaration: "operator",
      destructor_declaration: "destructor",
      local_function_statement: "function",
    },
    containers: new Set([
      "namespace_declaration",
      "declaration_list",
      "compilation_unit",
      "file_scoped_namespace_declaration",
      "enum_member_declaration_list",
      // One construct the grammar does not know may leave the whole file under
      // an ERROR, its members listed there.
      "ERROR",
      // A positional record's parameters ARE its public properties.
      "parameter_list",
      // Local functions, in a member or in a file's top-level statements.
      "block",
      "global_statement",
    ]),
    codeBlocks: new Set(["block", "global_statement"]),
    exported: byPublicKeyword,
    calls: { invocation_expression: "function", object_creation_expression: "constructor" },
    kindFrom: {
      // Same rule as Java: a positional RECORD's parameters are its properties,
      // while a delegate's or a method's are arguments.
      parameter: (node) => (node.parent?.parent?.type === "record_declaration" ? "field" : undefined),
    },
    publicMember: (node) => node.parent?.parent?.type === "record_declaration",
    nameFrom: {
      // C# wraps a field's declarator one level deeper than Java's, inside a
      // `variable_declaration` — same problem, same fix.
      field_declaration: (node) => findFirst(node, (n) => n.type === "variable_declarator")?.childForFieldName("name")?.text,
      event_field_declaration: (node) =>
        findFirst(node, (n) => n.type === "variable_declarator")?.childForFieldName("name")?.text,
      // `operator int(...)` names its TARGET type, and for a predefined target
      // (`int`, `bool`, `string` — the common case) that is a `predefined_type`
      // node the identifier-ish reader skips, so the declaration vanished. Only a
      // user-defined target happened to work.
      conversion_operator_declaration: (node) => node.childForFieldName("type")?.text,
      // `public static Svc operator +(Svc a, Svc b)` has no name node, so the
      // generic reader returned the RETURN type ("Svc"). The operator token is
      // the identity, spelled like C++'s (`operator+`, `operator true`).
      operator_declaration: (node) => {
        const op = node.childForFieldName("operator")?.text;
        return op ? `operator${/^\w/.test(op) ? " " : ""}${op}` : undefined;
      },
      // `public int this[int i]` is named by the keyword, which the generic
      // reader cannot see, so every indexer was dropped.
      indexer_declaration: () => "this[]",
    },
    namesFrom: {
      // One level deeper than Java's: the declarators hang off a
      // variable_declaration.
      field_declaration: (node) => csharpDeclaratorNames(node),
      event_field_declaration: (node) => csharpDeclaratorNames(node),
    },
    relationsFrom: {
      class_declaration: (node, ctx) => (ctx.self ? csharpBases(childOfType(node, "base_list"), ctx.self, node) : []),
      struct_declaration: (node, ctx) => (ctx.self ? csharpBases(childOfType(node, "base_list"), ctx.self, node) : []),
      record_declaration: (node, ctx) => (ctx.self ? csharpBases(childOfType(node, "base_list"), ctx.self, node) : []),
      interface_declaration: (node, ctx) =>
        ctx.self ? csharpBases(childOfType(node, "base_list"), ctx.self, node, "extends") : [],
    },
  },
  php: {
    lang: "php",
    defs: {
      function_definition: "function",
      class_declaration: "class",
      interface_declaration: "interface",
      trait_declaration: "trait",
      enum_declaration: "enum",
      enum_case: "enum-member",
      method_declaration: "method",
      property_declaration: "property",
      const_declaration: "const",
      namespace_definition: "namespace",
    },
    containers: new Set([
      "declaration_list",
      "enum_declaration_list",
      "program",
      // `namespace Foo { … }`, whose body is a compound_statement.
      "namespace_definition",
      // Conditional definitions: the `if (! function_exists('x')) { … }` every
      // helpers file is made of, in both the brace and the colon form.
      "compound_statement",
      "colon_block",
      "if_statement",
      "else_if_clause",
      "else_clause",
      "try_statement",
      "catch_clause",
      "finally_clause",
      "foreach_statement",
      "for_statement",
      "while_statement",
      "do_statement",
      "switch_statement",
      "switch_block",
      "case_statement",
      "default_statement",
    ]),
    unscoped: new Set(["namespace_definition"]),
    // PHP has real visibility keywords, so `always` was throwing away a fact the
    // source states outright — a `private function` read as part of the API.
    exported: byNotPrivate,
    calls: {
      function_call_expression: "function",
      member_call_expression: "member",
      // `$a?->run()` and `A::create()` / `self::make()`.
      nullsafe_member_call_expression: "member",
      scoped_call_expression: "member",
      object_creation_expression: "constructor",
    },
    extraMembers: phpPromotedProperties,
    nameFrom: {
      property_declaration: (node) => findFirst(node, (n) => n.type === "variable_name")?.text.replace(/^\$/, ""),
      const_declaration: (node) => findFirst(node, (n) => n.type === "const_element")?.namedChildren[0]?.text,
    },
    namesFrom: {
      property_declaration: (node) =>
        node.namedChildren.flatMap((e) =>
          e.type === "property_element" ? (e.childForFieldName("name")?.text.replace(/^\$/, "") ?? []) : [],
        ),
      const_declaration: (node) =>
        node.namedChildren.flatMap((e) => (e.type === "const_element" ? (e.namedChildren[0]?.text ?? []) : [])),
    },
    relationsFrom: {
      class_declaration: (node, ctx) => {
        if (!ctx.self) return [];
        const out: RawRelation[] = [];
        for (const to of heritageTargets(childOfType(node, "base_clause"))) out.push(rel("extends", ctx.self, to, node));
        for (const to of heritageTargets(childOfType(node, "class_interface_clause")))
          out.push(rel("implements", ctx.self, to, node));
        return out;
      },
      interface_declaration: (node, ctx) =>
        ctx.self ? heritageTargets(childOfType(node, "base_clause")).map((to) => rel("extends", ctx.self!, to, node)) : [],
    },
  },
  c: {
    lang: "c",
    defs: {
      function_definition: "function",
      struct_specifier: "struct",
      enum_specifier: "enum",
      enumerator: "enum-member",
      union_specifier: "union",
      type_definition: "type",
      field_declaration: "field",
      // A prototype (`int foo(int);`) or an `extern` global. C++ has mapped this
      // all along and C did not, so a header of prototypes — the entire public
      // interface of a C library — indexed to NOTHING, while the byte-identical
      // file read as C++ indexed fully. A same-family asymmetry is a miss, not a
      // stance. Found by the grammar-vocabulary oracle.
      declaration: "const",
      // `#define MAX_JOBS 64` / `#define SQUARE(x) …`. In a C API the macros ARE
      // part of the public surface (cJSON's 32 — its version numbers, type tags
      // and `cJSON_ArrayForEach` — were all absent), and ctags indexes both forms.
      preproc_def: "macro",
      preproc_function_def: "macro",
    },
    // C has no visibility keyword — headers are the interface, so everything
    // counts as exported (same stance as the regex extractor).
    containers: new Set([
      "translation_unit",
      "declaration_list",
      "field_declaration_list",
      "enumerator_list",
      "linkage_specification",
      "preproc_ifdef",
      "preproc_if",
      "preproc_elif",
      "preproc_elifdef",
      "preproc_else",
    ]),
    exported: always,
    calls: { call_expression: "function" },
    kindFrom: {
      // In a struct body a `field_declaration` is a data member; with a
      // function_declarator it is a function-pointer member.
      field_declaration: (node) => (hasFunctionDeclarator(node) ? "method" : "field"),
      // Same split as C++: a `declaration` is a prototype or a variable.
      declaration: (node) => (hasFunctionDeclarator(node) ? "function" : "const"),
    },
    nameFrom: {
      preproc_def: (node) => (isIncludeGuard(node) ? undefined : node.childForFieldName("name")?.text),
    },
    namesFrom: { field_declaration: cDeclaratorNames, declaration: cDeclaratorNames },
    bodyFrom: { type_definition: typedefBody },
    extraMembers: typedefTag,
  },
  cpp: {
    lang: "cpp",
    defs: {
      function_definition: "function",
      class_specifier: "class",
      struct_specifier: "struct",
      enum_specifier: "enum",
      enumerator: "enum-member",
      union_specifier: "union",
      type_definition: "type",
      alias_declaration: "type",
      concept_definition: "concept",
      namespace_definition: "namespace",
      namespace_alias_definition: "namespace",
      field_declaration: "field",
      declaration: "const",
      // `using Base::f;` re-exports a base member into this class, a real part of
      // the type's surface. `alias_declaration` (`using X = Y`) was mapped; this
      // form was not.
      using_declaration: "using",
      friend_declaration: "friend",
      // Same preprocessor as C; see the C spec.
      preproc_def: "macro",
      preproc_function_def: "macro",
    },
    containers: new Set([
      "translation_unit",
      "declaration_list",
      "field_declaration_list",
      "enumerator_list",
      "template_declaration",
      "linkage_specification",
      // `namespace { … }` has no name, so it is no declaration of its own.
      "namespace_definition",
      "preproc_ifdef",
      "preproc_if",
      "preproc_elif",
      "preproc_elifdef",
      "preproc_else",
    ]),
    // An unnamed namespace has internal linkage: a source file keeps it to
    // itself, while a header's is part of every file that includes it.
    internalScope: (node, ext) => node.type === "namespace_definition" && /^\.c/.test(ext) && !node.childForFieldName("name"),
    exported: always,
    calls: { call_expression: "function", new_expression: "constructor" },
    typeCalls: "plain",
    kindFrom: {
      // C++ spells a member FUNCTION declaration and a data member with the same
      // node; only a function_declarator inside tells them apart. Likewise a
      // namespace-scope `declaration` is a constant or a free function.
      field_declaration: (node) => (hasFunctionDeclarator(node) ? "method" : "field"),
      declaration: (node) => (hasFunctionDeclarator(node) ? "function" : "const"),
    },
    sectionVisibility: (node) =>
      node.type === "access_specifier" ? !/^(private|protected)/.test(node.text) : undefined,
    nameFrom: {
      // `friend class X;` works through the last-resort reader (its type_identifier
      // is a direct child), but `friend void g();` wraps the name in a nested
      // `declaration` the reader will not cross — so the function form emitted
      // nothing. Descend one level when the direct read fails.
      friend_declaration: (node) => nameOf(node) ?? (node.namedChildren[0] ? nameOf(node.namedChildren[0]) : undefined),
      preproc_def: (node) => (isIncludeGuard(node) ? undefined : node.childForFieldName("name")?.text),
    },
    namesFrom: { field_declaration: cDeclaratorNames, declaration: cDeclaratorNames },
    parentFrom: {
      function_definition: cppMemberScope,
      declaration: cppMemberScope,
    },
    bodyFrom: { type_definition: typedefBody },
    extraMembers: typedefTag,
    relationsFrom: {
      // C++ has no interfaces — a pure-virtual base is still `extends`.
      class_specifier: (node, ctx) =>
        ctx.self
          ? heritageTargets(childOfType(node, "base_class_clause")).map((to) => rel("extends", ctx.self!, to, node))
          : [],
      struct_specifier: (node, ctx) =>
        ctx.self
          ? heritageTargets(childOfType(node, "base_class_clause")).map((to) => rel("extends", ctx.self!, to, node))
          : [],
    },
  },
  scala: {
    lang: "scala",
    defs: {
      class_definition: "class",
      object_definition: "object",
      trait_definition: "trait",
      enum_definition: "enum",
      function_definition: "def",
      function_declaration: "def",
      val_definition: "val",
      val_declaration: "val",
      var_definition: "var",
      type_definition: "type",
      given_definition: "given",
      // NOTE: `extension_definition` is deliberately NOT a def. The node is
      // anonymous — its children are the receiver `parameters` and the `def`s —
      // so there is no name to emit. It qualifies its members instead; see
      // parentFrom below.
      // The `package` clause, which the grammar's own tags.scm reports as a
      // definition and we did not. Same reasoning as PHP's `namespace_definition`:
      // "where is this package declared" is a real navigation question, and the
      // clause is already walked as a container either way.
      package_clause: "package",
    },
    // package_clause carries braced-package bodies (`package com.acme { … }`);
    // template_body is every class/object/trait body.
    containers: new Set([
      "compilation_unit",
      "package_clause",
      "template_body",
      "class_parameters",
      "parameters",
      // The `def`s an `extension` block introduces hang directly off it.
      "extension_definition",
      // Types and `def`s local to a method, in braces or indented.
      "block",
      "indented_block",
    ]),
    codeBlocks: new Set(["block", "indented_block"]),
    parentFrom: {
      // `extension (queue: String) def shout` adds `shout` TO String. Without
      // this the def surfaced unparented, reading as a top-level `shout` — the
      // same collision the Rust `impl` fix removed.
      extension_definition: (node) =>
        readTypeName(childOfType(node, "parameters")?.namedChildren[0]?.childForFieldName("type") ?? null),
    },
    exported: byNotPrivate,
    kindFrom: {
      // `class Scheduler(val queue: String)` declares a public accessor;
      // `class Scheduler(queue: String)` declares a private constructor
      // parameter. Only the first is a member of the type — and a `case class`
      // makes every parameter one.
      class_parameter: (node) => {
        const keyword = memberKeyword(node, node.childForFieldName("name"));
        if (keyword) return keyword;
        return node.parent?.parent?.type === "class_definition" && /\bcase\s+class\b/.test(node.parent.parent.text.slice(0, 80))
          ? "val"
          : undefined;
      },
    },
    // Qualified calls are call_expression → field_expression (value/field);
    // `new Widget(...)` is an instance_expression with a bare type child.
    calls: { call_expression: "function", instance_expression: "constructor" },
    typeCalls: "qualified",
    relationsFrom: {
      // `extends Base with A with B` — the first parent is the superclass, the
      // `with` mixins are traits, i.e. Scala's `implements`.
      class_definition: (node, ctx) => (ctx.self ? firstIsBase(childOfType(node, "extends_clause"), ctx.self, node) : []),
      object_definition: (node, ctx) => (ctx.self ? firstIsBase(childOfType(node, "extends_clause"), ctx.self, node) : []),
      trait_definition: (node, ctx) =>
        ctx.self
          ? heritageTargets(childOfType(node, "extends_clause")).map((to) => rel("extends", ctx.self!, to, node))
          : [],
    },
  },
  bash: {
    lang: "shell",
    // `declaration_command` is `declare`/`readonly`/`export` — the only way a
    // shell script states a named constant. Without it bash indexed functions and
    // nothing else, so a config script of `export` lines came back empty.
    defs: { function_definition: "function", declaration_command: "const" },
    // if/compound bodies carry guarded definitions (`if …; then f() { … }; fi`).
    // A loop is left out: what it exports is its working variable.
    containers: new Set([
      "program",
      "if_statement",
      "elif_clause",
      "else_clause",
      "case_statement",
      "case_item",
      "list",
      "compound_statement",
    ]),
    // Shell has no visibility — every function is callable from outside.
    exported: always,
    // Every invocation is a `command` whose `name` field is a command_name
    // wrapping a `word` leaf (hence IDENT_LEAF includes `word`).
    calls: { command: "function" },
    nameFrom: {
      // The name is on the ASSIGNMENT, not the command: `declare -r RO=1` leads
      // with its flag word, which the generic reader would return as the name.
      // `local` is function-scoped, so it declares nothing about the script.
      declaration_command: (node) =>
        /^\s*local\b/.test(node.text) ? undefined : findFirst(node, (n) => n.type === "variable_name")?.text,
    },
  },
  // --- EXTENDED TIER (pull-only; see scripts/fetch-grammars.mjs) --------------

  kotlin: {
    lang: "kotlin",
    defs: {
      class_declaration: "class",
      object_declaration: "object",
      function_declaration: "function",
      property_declaration: "property",
      enum_entry: "enum-member",
      type_alias: "type",
      class_parameter: "property",
    },
    containers: new Set([
      "source_file",
      "class_body",
      "enum_class_body",
      "companion_object",
      "object_declaration",
      // `class Worker(val queue: String)` — a val/var primary-constructor
      // parameter is a property of the class, not just an argument.
      "primary_constructor",
      "class_parameters",
    ]),
    // Kotlin is public by default; `internal` is module-wide, which still counts
    // as reachable from outside the file.
    exported: byNotPrivate,
    calls: { call_expression: "function" },
    typeCalls: "qualified",
    kindFrom: {
      // A bare `(queue: String)` parameter is an argument, not a property; only
      // `val`/`var` (or a `data class`, where every parameter is one) declares a member.
      class_parameter: (node) =>
        memberKeyword(node, node.namedChildren.find((c) => /identifier$/.test(c.type))) ||
        /\bdata\s+class\b/.test(node.parent?.parent?.parent?.text.slice(0, 80) ?? "")
          ? "property"
          : undefined,
      // One node type covers class, interface, enum class and annotation class —
      // only the leading keyword tells them apart.
      class_declaration: (node) => {
        const head = node.text.slice(0, 80);
        if (/\binterface\b/.test(head)) return "interface";
        if (/\benum\s+class\b/.test(head)) return "enum";
        if (/\bannotation\s+class\b/.test(head)) return "annotation";
        return "class";
      },
    },
    nameFrom: {
      // `val depth: Int` wraps the name in a variable_declaration.
      property_declaration: (node) =>
        findFirst(node, (n) => n.type === "variable_declaration")?.namedChildren[0]?.text ??
        node.namedChildren.find((c) => c.type === "identifier")?.text,
    },
    relationsFrom: {
      class_declaration: (node, ctx) => {
        if (!ctx.self) return [];
        const out: RawRelation[] = [];
        for (const spec of childOfType(node, "delegation_specifiers")?.namedChildren ?? []) {
          const to = readTypeName(spec);
          if (!to) continue;
          // `: Base()` invokes a constructor — that is the superclass. A bare
          // `: Runnable` names an interface.
          out.push(rel(findFirst(spec, (n) => n.type === "constructor_invocation") ? "extends" : "implements", ctx.self, to, node));
        }
        return out;
      },
    },
  },

  elixir: {
    lang: "elixir",
    // Elixir has NO declaration node types: `defmodule`, `def` and `defp` are
    // ordinary macro CALLS, so every declaration in the language arrives as the
    // same `call` node and only its callee name says what it declares.
    defs: {},
    containers: new Set(["source", "do_block", "else_block", "call", "stab_clause"]),
    // `defp`/`defmacrop`/`defguardp` are the private forms; everything else is
    // public.
    exported: (header) => !/^\s*def(p|macrop|guardp)\b/.test(header),
    calls: { call: "function" },
    kindFrom: {
      call: (node) => ELIXIR_DEFS[node.childForFieldName("target")?.text ?? node.namedChildren[0]?.text ?? ""],
    },
    skipCall: (node) => {
      // A module attribute: `@max_attempts 5` parses as unary_operator > call.
      if (node.parent?.type === "unary_operator") return true;
      // The declaration's own signature: `def start(queue)` nests the name in a
      // `call` under the declaring macro's `arguments` — one `when` operator
      // further down when the head is guarded.
      // (The guard's left operand is the one that starts where it does.)
      const guard = node.parent;
      const head = guard && isElixirGuard(guard) && guard.startIndex === node.startIndex ? guard : node;
      if (head.parent?.type !== "arguments") return false;
      const decl = head.parent.parent;
      const target = decl?.childForFieldName("target") ?? decl?.namedChildren[0];
      return target !== undefined && ELIXIR_DEFS[target.text] !== undefined;
    },
    // Elixir documents with `@doc "…"` / `@moduledoc "…"` — a preceding
    // `unary_operator` wrapping a call, not a comment. Without this, Elixir
    // symbols carry no intent at all, which is the one thing the doc field is for.
    docFrom: (node) => {
      let prev = node.previousNamedSibling;
      while (prev && prev.type === "unary_operator") {
        const inner = prev.namedChildren[0];
        const target = inner?.childForFieldName("target") ?? inner?.namedChildren[0];
        if (target && /^(doc|moduledoc)$/.test(target.text)) {
          const str = findFirst(prev, (n) => n.type === "string");
          if (str) return str.text.replace(/^"""|"""$/g, "").replace(/^"|"$/g, "").trim() || undefined;
        }
        prev = prev.previousNamedSibling;
      }
      return undefined;
    },
    nameFrom: {
      call: (node) => {
        const args = node.childForFieldName("arguments") ?? node.namedChildren.find((c) => c.type === "arguments");
        const arg = args?.namedChildren[0];
        if (!arg) return undefined;
        const first = elixirHead(arg);
        // `defmodule Worker.Scheduler` names an alias; `def start(queue)` wraps
        // the name in an inner call; `defstruct` has no name of its own.
        if (first.type === "alias") return first.text;
        if (first.type === "identifier") return first.text;
        // `def a <~> b` defines the OPERATOR; its left operand is a parameter,
        // which the generic read below would have returned as the name.
        if (first.type === "binary_operator") return first.childForFieldName("operator")?.text;
        const inner = first.childForFieldName("target") ?? first.namedChildren[0];
        return inner && /identifier|alias/.test(inner.type) ? inner.text : undefined;
      },
    },
  },

  zig: {
    lang: "zig",
    defs: {
      function_declaration: "function",
      variable_declaration: "const",
      container_field: "field",
      test_declaration: "test",
    },
    containers: new Set([
      "source_file",
      // A type is a `const X = struct { … }`, so the declaration itself must be
      // walked into to reach the members.
      "variable_declaration",
      "struct_declaration",
      "enum_declaration",
      "union_declaration",
      "error_set_declaration",
      "opaque_declaration",
      "block",
    ]),
    exported: byPub,
    calls: { call_expression: "function" },
    kindFrom: {
      // Zig declares every type as a constant bound to a container literal.
      variable_declaration: (node) => {
        // `const std = @import("std")` binds an IMPORT, not a declaration this
        // file makes; treating it as a constant put every dependency in the
        // symbol table.
        const builtin = node.namedChildren.find((c) => c.type === "builtin_function");
        if (builtin && /^@(import|cImport)\b/.test(builtin.text)) return undefined;
        for (const c of node.namedChildren) {
          if (c.type === "struct_declaration") return "struct";
          if (c.type === "enum_declaration") return "enum";
          if (c.type === "union_declaration") return "union";
          if (c.type === "error_set_declaration") return "error";
          if (c.type === "opaque_declaration") return "opaque";
        }
        return /^\s*(?:pub\s+)?var\b/.test(node.text.slice(0, 24)) ? "var" : "const";
      },
      // The same node is a struct field and an enum member; only the enclosing
      // container literal distinguishes them.
      container_field: (node) => (node.parent?.type === "enum_declaration" ? "enum-member" : "field"),
    },
  },

  solidity: {
    lang: "solidity",
    defs: {
      contract_declaration: "contract",
      interface_declaration: "interface",
      library_declaration: "library",
      function_definition: "function",
      constructor_definition: "constructor",
      modifier_definition: "modifier",
      event_definition: "event",
      error_declaration: "error",
      struct_declaration: "struct",
      struct_member: "field",
      enum_declaration: "enum",
      enum_value: "enum-member",
      state_variable_declaration: "field",
      constant_variable_declaration: "const",
      user_defined_type_definition: "type",
      // `fallback()` / `receive()` are a distinct node from `function_definition`
      // and are part of the contract's ABI — arguably its most
      // security-relevant part.
      fallback_receive_definition: "function",
    },
    containers: new Set(["source_file", "contract_body", "struct_declaration", "enum_declaration", "enum_body"]),
    // Solidity states visibility on every member; `public`/`external` is the
    // contract's ABI, `internal`/`private` is not.
    exported: (header, name) => (/\b(public|external)\b/.test(header) ? true : /\b(internal|private)\b/.test(header) ? false : byCapital(header, name) || true),
    calls: { call_expression: "function" },
    // `IToken(token).transfer(…)`: a cast to a contract or interface.
    typeCalls: "plain",
    nameFrom: {
      // `uint256 public constant MAX = 5` leads with its TYPE, and `type_name`
      // ends in "name", so the generic reader's last resort would return the type.
      state_variable_declaration: (node) => node.namedChildren.find((c) => c.type === "identifier")?.text,
      // `fallback()` / `receive()` carry NO identifier child at all — the keyword
      // IS the name — so the generic reader returned undefined and the node was
      // skipped, making the `defs` entry unreachable. The name comes from which
      // keyword opens the declaration.
      fallback_receive_definition: (node) => (/^\s*receive\b/.test(node.text) ? "receive" : "fallback"),
      // An enum member is a LEAF whose own text is the name — it has no
      // identifier child for the generic reader to find.
      enum_value: (node) => node.text,
    },
    relationsFrom: {
      // `contract S is Base, IRunnable` does not distinguish a base contract
      // from an interface; resolution corrects whichever turns out to be one.
      contract_declaration: (node, ctx) =>
        ctx.self
          ? node.namedChildren
              .filter((c) => c.type === "inheritance_specifier")
              .map((c) => readTypeName(c))
              .filter((to): to is string => to !== undefined)
              .map((to) => rel("extends", ctx.self!, to, node))
          : [],
      interface_declaration: (node, ctx) =>
        ctx.self
          ? node.namedChildren
              .filter((c) => c.type === "inheritance_specifier")
              .map((c) => readTypeName(c))
              .filter((to): to is string => to !== undefined)
              .map((to) => rel("extends", ctx.self!, to, node))
          : [],
    },
  },

  terraform: TERRAFORM_SPEC,
  hcl: { ...TERRAFORM_SPEC, lang: "hcl" },
  lua: {
    lang: "lua",
    defs: { function_declaration: "function" },
    // variable_declaration wraps `local x = function()` assignment statements.
    containers: new Set([
      "chunk",
      "variable_declaration",
      "block",
      "if_statement",
      "elseif_statement",
      "else_statement",
      "for_statement",
      "while_statement",
      "repeat_statement",
      "do_statement",
    ]),
    exported: byNotLocal,
    // `local decode; do function decode() … end end` defines the local.
    localNames: (node) => {
      if (node.type !== "variable_declaration") return [];
      const held = node.namedChildren.find((c) => c.type === "assignment_statement") ?? node;
      const names = held.namedChildren.find((c) => c.type === "variable_list")?.namedChildren ?? [];
      return names.filter((n) => n.type === "identifier").map((n) => n.text);
    },
    // function_call's `name` is an identifier, a dot_index_expression
    // (table/field) or a method_index_expression (table/method) — the receiver
    // is the `table` field in both qualified forms.
    calls: { function_call: "function" },
    assignments: true, // `M.alias = function(z) … end` (assignment_statement shape)
    nameFrom: { function_declaration: (node) => luaMember(node.childForFieldName("name"))?.name },
    parentFrom: { function_declaration: (node) => luaMember(node.childForFieldName("name"))?.table },
  },
};
