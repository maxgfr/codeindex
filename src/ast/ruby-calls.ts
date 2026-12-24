// Ruby's bare calls. `normalize` alone on a line, or in `save if ready`, calls
// the method when no local variable has that name; the grammar reads it as an
// identifier either way (only `valid?` and `save!`, which no variable can be
// called, are calls to it).
//
// Only what the file itself declares for the class around the call is looked for:
// its methods, those of the classes and modules of the file it takes from, and
// the top-level ones. Any other bare name may come from a `let(:user)`, a gem's
// DSL or a superclass, and the binder would take the one `user` of the repo for it.
import type { CodeSymbol, RawRelation } from "../types.js";
import type { TSNode } from "./node.js";

/** What opens a scope that sees no variable from outside. A block does not. */
const SCOPES = new Set(["method", "singleton_method", "class", "module", "singleton_class"]);

/** What binds every identifier written directly in it. */
const BINDERS = new Set([
  "method_parameters", "block_parameters", "lambda_parameters", "destructured_parameter",
  "splat_parameter", "hash_splat_parameter", "block_parameter",
  "left_assignment_list", "destructured_left_assignment", "rest_assignment",
  "exception_variable", "array_pattern", "find_pattern", "as_pattern", "keyword_pattern", "alternative_pattern",
]);

/** What binds the first one only: `y = compute`, `name: default`. */
const FIRST = new Set(["optional_parameter", "keyword_parameter", "assignment", "operator_assignment", "for", "in_clause"]);

/** Where an identifier names a method without calling it. */
const NAMES = new Set(["setter", "alias", "undef", "scope_resolution"]);

interface Scope {
  /** The class or module around it. */
  type: string | undefined;
  bound: Set<string>;
  sites: TSNode[];
}

/**
 * Where a method is called as a bare identifier (its start index). A name that
 * is a variable anywhere in a method is one everywhere in it.
 */
export function rubyBareCalls(root: TSNode, symbols: readonly CodeSymbol[], relations: readonly RawRelation[]): Set<number> {
  const out = new Set<number>();
  const declared = new Set<string>();
  const methodsOf = new Map<string | undefined, Set<string>>();
  for (const s of symbols) {
    if (s.kind !== "def" && s.kind !== "attr") continue;
    declared.add(s.name);
    let own = methodsOf.get(s.parent);
    if (!own) methodsOf.set(s.parent, (own = new Set()));
    own.add(s.name);
  }
  if (!declared.size) return out;
  const reaches = (type: string | undefined, name: string): boolean => {
    if (methodsOf.get(undefined)?.has(name)) return true;
    if (type === undefined) return false;
    // A set grows while it is walked, and holds each type once.
    const from = new Set([type]);
    for (const t of from) {
      if (methodsOf.get(t)?.has(name)) return true;
      for (const r of relations) if (r.from === t) from.add(r.to);
    }
    return false;
  };
  const scopes: Scope[] = [{ type: undefined, bound: new Set(), sites: [] }];
  const stack: { node: TSNode; scope: Scope }[] = [{ node: root, scope: scopes[0]! }];
  while (stack.length) {
    const { node, scope } = stack.pop()!;
    const type = node.type;
    let inner = scope;
    if (SCOPES.has(type)) {
      const own = type === "class" || type === "module" ? node.childForFieldName("name")?.text : undefined;
      scopes.push((inner = { type: own ?? scope.type, bound: new Set(), sites: [] }));
    }
    // `/(?<year>\d+)/ =~ s` assigns `year`.
    if (type === "regex") for (const m of node.text.matchAll(/\(\?<(\w+)>/g)) inner.bound.add(m[1]!);
    const kids = node.namedChildren;
    const named = type === "call" ? node.childForFieldName("method") : SCOPES.has(type) ? node.childForFieldName("name") : null;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i]!;
      if (c.type === "hash_key_symbol" && type === "keyword_pattern") inner.bound.add(c.text);
      if (c.type !== "identifier") {
        stack.push({ node: c, scope: inner });
        continue;
      }
      // `value => name` and `value in name` bind the second.
      const binds = BINDERS.has(type) || (i === 0 && FIRST.has(type)) || (i === 1 && (type === "match_pattern" || type === "test_pattern"));
      if (binds) inner.bound.add(c.text);
      else if (!NAMES.has(type) && c.startIndex !== named?.startIndex && declared.has(c.text)) inner.sites.push(c);
    }
  }
  for (const { type, bound, sites } of scopes)
    for (const s of sites) if (!bound.has(s.text) && reaches(type, s.text)) out.add(s.startIndex);
  return out;
}
