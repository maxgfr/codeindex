import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanRepo, type RepoScan } from "../src/scan.js";
import { buildCallerIndex } from "../src/callers.js";
import { resolveCallEdges } from "../src/calls.js";
import { buildSymbolGraph } from "../src/symbolgraph.js";
import { buildTypeHierarchy, implementationsOf } from "../src/relations.js";
import { importPairsFor, resolveContextFor } from "../src/derived.js";
import { collectCallsRegex, extractCode } from "../src/extract/code.js";
import { readImportAliases } from "../src/ast/aliases.js";
import { UNNAMED_RECEIVER } from "../src/types.js";
import { buildArtifactsFromScan } from "../src/pipeline.js";

// The shared call-site binder (src/bind.ts) on a real extraction: every case
// here bound to the WRONG declaration, or to none, when binding looked at the
// callee name alone. One repo per language family keeps each rule visible.

const FILES: Record<string, string> = {
  // --- Go: package `app` at the root, `use` importing it, `sub` not ----------
  "go.mod": "module example.com/app\n\ngo 1.21\n",
  "gin.go": [
    "package app",
    "",
    'import "errors"',
    "",
    "type Engine struct{}",
    "",
    "func New() *Engine { return &Engine{} }",
    "",
    "func (e *Engine) Run() error { return nil }",
    "",
    "func (e *Engine) Start() error {",
    '\tdebugPrint("start")',
    "\treturn e.Run()",
    "}",
    "",
    'func fail() error { return errors.New("x") }',
    "",
  ].join("\n"),
  "debug.go": 'package app\n\nimport "fmt"\n\nfunc debugPrint(format string) { fmt.Println(format) }\n',
  "context.go": 'package app\n\ntype Context struct{}\n\nfunc (c *Context) ClientIP() string { return "" }\n\ntype ResponseWriter interface{ Header() }\n',
  "logger.go": [
    "package app",
    "",
    "type LogParams struct {",
    "\tClientIP string",
    "}",
    "",
    "func logWith(c *Context) LogParams {",
    "\tp := LogParams{}",
    "\tp.ClientIP = c.ClientIP()",
    "\treturn p",
    "}",
    "",
  ].join("\n"),
  "reset.go": "package app\n\nfunc resetAll(x interface{ Reset() }) { x.Reset() }\n",
  // Sorts first in the directory, yet the package's import resolves to its
  // first non-test file (context.go) — a non-test importer must never see it.
  "app_test.go": [
    "package app",
    "",
    'import "testing"',
    "",
    "type fakeBuffer struct{}",
    "",
    "func (fakeBuffer) Reset() {}",
    "",
    "func TestRun(t *testing.T) {",
    '\tt.Run("x", func(t *testing.T) {})',
    "\tfail()",
    "}",
    "",
  ].join("\n"),
  "use/use.go": [
    "package use",
    "",
    'import "example.com/app"',
    "",
    "func Boot() error {",
    "\te := app.New()",
    "\treturn e.Run()",
    "}",
    "",
    "var _ app.ResponseWriter",
    "",
    "var _ app.LogParams",
    "",
  ].join("\n"),
  // Names gin's unique `ResponseWriter` — as net/http's, since it imports no
  // package of the repo.
  "sub/sub.go": [
    "package sub",
    "",
    'import (\n\t"errors"\n\t"net/http"\n)',
    "",
    'func Make() error { return errors.New("x") }',
    "",
    "func Call(e interface{ Run() error }) error { return e.Run() }",
    "",
    "func Write(w http.ResponseWriter) {}",
    "",
  ].join("\n"),

  // --- Python: a package with a re-exporting __init__, an example app -------
  "pkg/__init__.py": "from .helpers import url_for as url_for\nfrom .app import App\n",
  "pkg/helpers.py": [
    "def url_for(endpoint):",
    "    return endpoint",
    "",
    "",
    "def update_all(kwargs):",
    "    kwargs.update(x=1)",
    "    return kwargs",
    "",
  ].join("\n"),
  "pkg/app.py": [
    "class App:",
    "    def ensure_sync(self, f):",
    "        return f",
    "",
    "    def run(self, g):",
    "        return self.ensure_sync(g)()",
    "",
  ].join("\n"),
  "pkg/sansio/base.py": "class Base:\n    def _private(self):\n        return 1\n",
  "pkg/blueprints.py": [
    "from .sansio.base import Base as SansioBase",
    "",
    "",
    "class Blueprint(SansioBase):",
    "    def go(self):",
    "        return self._private()",
    "",
  ].join("\n"),
  "examples/blog.py": "def update():\n    return 1\n",
  "tests/test_app.py": 'import pkg\n\n\ndef test_url():\n    assert pkg.url_for("x") == "x"\n',

  // --- TypeScript: a barrel, renamed / default / namespace imports ----------
  "ts/lib/greet.ts": [
    "export function greet(name: string): string {",
    '  return "hi " + name;',
    "}",
    "export default function defaultGreet(): string {",
    '  return greet("default");',
    "}",
    "export class Greeter {",
    "  hello(): string {",
    '    return greet("x");',
    "  }",
    "  static make(): Greeter {",
    "    return new Greeter();",
    "  }",
    "}",
    "",
  ].join("\n"),
  "ts/lib/index.ts": 'export { greet, Greeter } from "./greet.js";\n',
  "ts/viabarrel.ts": [
    'import { greet, Greeter } from "./lib/index.js";',
    "export function viaBarrel(): string {",
    "  const g = new Greeter();",
    "  g.hello();",
    "  Greeter.make();",
    '  return greet("barrel");',
    "}",
    "",
  ].join("\n"),
  "ts/aliased.ts": [
    'import { greet as salute } from "./lib/greet.js";',
    'import dflt from "./lib/greet.js";',
    'import * as G from "./lib/greet.js";',
    "export function useAlias(): void {",
    '  salute("a");',
    "  dflt();",
    '  G.greet("ns");',
    "}",
    "",
  ].join("\n"),
  "ts/store.ts": [
    "export class Store {",
    "  private map = new Map<string, string>();",
    "  get(k: string): string | undefined {",
    "    return this.map.get(k);",
    "  }",
    "  set(k: string, v: string): void {",
    "    this.map.set(k, v);",
    "  }",
    "}",
    "",
  ].join("\n"),
  "ts/useStore.ts": [
    'import { Store } from "./store.js";',
    "export function run(): string | undefined {",
    "  const s = new Store();",
    '  s.set("a", "b");',
    '  return s.get("a");',
    "}",
    "",
  ].join("\n"),
};

let repo: string;
let scan: RepoScan;
let pairs: Set<string>;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "ci-call-binding-"));
  for (const [rel, content] of Object.entries(FILES)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
  scan = scanRepo(repo);
  pairs = importPairsFor(scan);
});

afterAll(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
});

// Every bound site as `file:line -> [Parent.]name@file:line`, sorted.
function bindings(opts: { recall?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const e of buildCallerIndex(scan, pairs, opts).values()) {
    for (const c of e.callers) out.push(`${c.file}:${c.line} -> ${e.def.parent ? e.def.parent + "." : ""}${e.def.name}@${e.def.file}:${e.def.line}`);
  }
  return out.sort();
}
const sitesIn = (all: string[], file: string): string[] => all.filter((b) => b.startsWith(file + ":"));

describe("import aliases (extraction)", () => {
  // Cut at the first `<` of what ends with `>`. From every `<` in turn, 64,000
  // of them took ten seconds.
  it("reads a C# alias target of many type arguments in one pass", () => {
    const node = (type: string, text: string, startIndex: number, namedChildren: unknown[] = []) => ({
      type,
      text,
      startIndex,
      namedChildren,
      childForFieldName: (field: string) => (field === "name" ? (namedChildren[0] ?? null) : null),
    });
    const read = (target: string) => {
      const using = node("using_directive", "", 0, [node("identifier", "X", 6), node("qualified_name", target, 10)]);
      return readImportAliases({ namedChildren: [using] } as unknown as Parameters<typeof readImportAliases>[0], "csharp");
    };
    expect(read("global::A.List<B<int>>")).toEqual([{ local: "X", name: "List", from: "A.List" }]);
    expect(read("A.B")).toEqual([{ local: "X", name: "B", from: "A.B" }]);
    const started = performance.now();
    expect(read("A<int>.".repeat(64_000) + "Z")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_500);
  });

  it("records renamed, default and namespace imports, and the module's own default export", () => {
    const rec = scan.files.find((f) => f.rel === "ts/aliased.ts")!;
    expect(rec.importAliases).toEqual([
      { local: "G", name: "*", from: "./lib/greet.js" },
      { local: "dflt", name: "default", from: "./lib/greet.js" },
      { local: "salute", name: "greet", from: "./lib/greet.js" },
    ]);
    expect(scan.files.find((f) => f.rel === "ts/lib/greet.ts")!.importAliases).toEqual([{ local: "default", name: "defaultGreet" }]);
  });

  it("records Python module imports and `from m import a as b`, but not the `a as a` re-export marker", () => {
    expect(scan.files.find((f) => f.rel === "tests/test_app.py")!.importAliases).toEqual([{ local: "pkg", name: "*", from: "pkg" }]);
    expect(scan.files.find((f) => f.rel === "pkg/blueprints.py")!.importAliases).toEqual([
      { local: "SansioBase", name: "Base", from: ".sansio.base" },
    ]);
    expect(scan.files.find((f) => f.rel === "pkg/__init__.py")!.importAliases).toBeUndefined();
  });

  it("records an explicit Go package name only", () => {
    const { importAliases } = extractCode("x.go", ".go", 'package x\n\nimport (\n\tfoo "example.com/bar"\n\t"fmt"\n\t_ "embed"\n)\n', {});
    expect(importAliases).toEqual([{ local: "foo", name: "*", from: "example.com/bar" }]);
  });

  it("gives a curried call the receiver of its inner callee", () => {
    const rec = scan.files.find((f) => f.rel === "pkg/app.py")!;
    expect(rec.calls).toContainEqual({ name: "ensure_sync", line: 6, receiver: "self" });
  });
});

describe("the call-site binder", () => {
  it("Go: a package call binds only into the package it names, never into one outside the repo", () => {
    const all = bindings();
    // errors.New / fmt.Println are the standard library's, not app.New.
    expect(all.filter((b) => b.includes("-> New@"))).toEqual(["use/use.go:6 -> New@gin.go:7"]);
    expect(all.some((b) => b.includes("Println"))).toBe(false);
  });

  it("Go: an unexported function binds from every file of its package", () => {
    const all = bindings();
    expect(all).toContain("gin.go:12 -> debugPrint@debug.go:5");
    expect(all).toContain("app_test.go:11 -> fail@gin.go:16");
  });

  it("Go: a method binds through the receiver's type, not a same-file field of that name", () => {
    const all = bindings();
    expect(sitesIn(all, "logger.go")).toEqual(["logger.go:9 -> Context.ClientIP@context.go:5"]);
    expect(all).toContain("gin.go:13 -> Engine.Run@gin.go:9");
    // Another package reaches a method only through a package it imports.
    expect(all).toContain("use/use.go:7 -> Engine.Run@gin.go:9");
    expect(sitesIn(all, "sub/sub.go")).toEqual([]);
  });

  it("Go: a _test.go file is invisible to the rest of its package, and a stdlib-typed receiver binds nothing", () => {
    const all = bindings();
    expect(sitesIn(all, "reset.go")).toEqual([]); // not fakeBuffer.Reset
    expect(all.some((b) => b.startsWith("app_test.go:10 "))).toBe(false); // t.Run on *testing.T is not Engine.Run
  });

  it("Python: a call on a variable never binds to a free function, a tail file never serves the product", () => {
    expect(sitesIn(bindings(), "pkg/helpers.py")).toEqual([]); // kwargs.update is not examples/blog.py's view
  });

  it("Python: self-calls reach the enclosing class and an imported base, through a curried call and a rename", () => {
    const all = bindings();
    expect(all).toContain("pkg/app.py:6 -> App.ensure_sync@pkg/app.py:2");
    expect(all).toContain("pkg/blueprints.py:6 -> Base._private@pkg/sansio/base.py:2");
  });

  it("Python: a module attribute binds through the package's __init__ re-exports", () => {
    expect(sitesIn(bindings(), "tests/test_app.py")).toEqual(["tests/test_app.py:5 -> url_for@pkg/helpers.py:1"]);
  });

  it("TS: calls through a barrel, a renamed, a default and a namespace import all bind", () => {
    const all = bindings();
    expect(sitesIn(all, "ts/viabarrel.ts")).toEqual([
      "ts/viabarrel.ts:3 -> Greeter@ts/lib/greet.ts:7",
      "ts/viabarrel.ts:4 -> Greeter.hello@ts/lib/greet.ts:8",
      "ts/viabarrel.ts:5 -> Greeter.make@ts/lib/greet.ts:11",
      "ts/viabarrel.ts:6 -> greet@ts/lib/greet.ts:1",
    ]);
    expect(sitesIn(all, "ts/aliased.ts")).toEqual([
      "ts/aliased.ts:5 -> greet@ts/lib/greet.ts:1",
      "ts/aliased.ts:6 -> defaultGreet@ts/lib/greet.ts:4",
      "ts/aliased.ts:7 -> greet@ts/lib/greet.ts:1",
    ]);
  });

  it("TS: a call on some other object is not a call to the enclosing class's homonym", () => {
    const all = bindings();
    expect(sitesIn(all, "ts/store.ts")).toEqual([]); // this.map.get is Map#get, not Store.get
    expect(sitesIn(all, "ts/useStore.ts")).toEqual([
      "ts/useStore.ts:3 -> Store@ts/store.ts:1",
      "ts/useStore.ts:4 -> Store.set@ts/store.ts:6",
      "ts/useStore.ts:5 -> Store.get@ts/store.ts:3",
    ]);
  });

  it("recall mode keeps the name-driven shadowing, labelled", () => {
    const recall = buildCallerIndex(scan, pairs, { recall: true });
    expect(recall.get("get")?.callers).toContainEqual({ file: "ts/store.ts", line: 4, confidence: "corroborated" });
  });

  it("graph call edges, the caller index and the symbol graph agree", () => {
    const edges = resolveCallEdges(scan, pairs).map((e) => `${e.from}->${e.to} ${e.confidence}`);
    // No inference crosses a Go package boundary, or from the product into examples.
    expect(edges.filter((e) => e.startsWith("sub/"))).toEqual([]);
    expect(edges.some((e) => e.includes("examples/"))).toBe(false);
    expect(edges).toContain("use/use.go->gin.go extracted");
    expect(edges).toContain("ts/aliased.ts->ts/lib/greet.ts extracted");
    expect(edges).toContain("ts/viabarrel.ts->ts/lib/greet.ts extracted");
    expect(edges.filter((e) => e.endsWith(" inferred"))).toEqual([]);

    const graph = buildSymbolGraph(scan, pairs);
    const calls = graph.edges.filter((e) => e.kind === "calls").map((e) => `${e.from} -> ${e.to}`);
    expect(calls).toContain("logger.go#logWith -> context.go#Context/ClientIP");
    expect(calls).toContain("ts/aliased.ts#useAlias -> ts/lib/greet.ts#defaultGreet");
    expect(calls.some((c) => c.startsWith("ts/store.ts#Store/get -> ts/store.ts#Store/get"))).toBe(false);
  });
});

describe("Go use edges", () => {
  it("never link a Go file to a package it does not import", () => {
    const edges = buildArtifactsFromScan(scan).graph.fileEdges;
    const uses = edges.filter((e) => e.kind === "use").map((e) => `${e.from}->${e.to}`);
    // The package import resolves to its first non-test file, context.go, so
    // that pair is already linked by the import (no `use` on top of it)...
    expect(edges.filter((e) => e.from === "use/use.go" && e.to === "context.go").map((e) => e.kind)).toEqual(["import"]);
    // ...and another file of the imported package is reached by a `use` edge.
    expect(uses).toContain("use/use.go->logger.go");
    expect(uses.filter((u) => u.startsWith("sub/"))).toEqual([]);
  });
});

describe("relations through a renaming import", () => {
  it("resolves `class Blueprint(SansioBase)` to the base it renames", () => {
    const hierarchy = buildTypeHierarchy(scan, pairs);
    const entry = [...hierarchy.values()].find((e) => e.name === "Blueprint" && e.file === "pkg/blueprints.py");
    expect(entry?.extends.map((r) => `${r.name}@${r.file}`)).toEqual(["Base@pkg/sansio/base.py"]);
    expect(entry?.unresolved).toEqual([]);
    expect(implementationsOf(hierarchy, "Base").map((r) => `${r.name}@${r.file}`)).toEqual(["Blueprint@pkg/blueprints.py"]);
  });
});

// A member call is not a bare call. The AST tier used to drop a receiver whose
// name is not `[A-Za-z_]\w*`, so the call lost its receiver and bound, by name
// alone, to a same-file function it never calls.
describe("a receiver named with `$`, a private field or an instance variable", () => {
  const SOURCES: Record<string, string> = {
    "dollar.ts": [
      "export function render(): void {}",
      "export function drawDollar($el: { render(): void }): void {",
      "  $el.render();",
      "}",
      "export function drawPlain(el: { render(): void }): void {",
      "  el.render();",
      "}",
      "",
    ].join("\n"),
    "obs.js": ["export function subscribe() {}", "export function watch(clicks$) {", "  clicks$.subscribe();", "}", ""].join("\n"),
    "priv.ts": [
      "export function get(): number { return 1; }",
      "export class Store {",
      "  #cache = new Map<string, number>();",
      "  read(k: string): number | undefined {",
      "    return this.#cache.get(k);",
      "  }",
      "}",
      "",
    ].join("\n"),
    "ivar.rb": ["class Service", "  def save", "  end", "  def run", "    @repo.save", "  end", "end", ""].join("\n"),
  };
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-sigil-"));
    for (const [rel, content] of Object.entries(SOURCES)) writeFileSync(join(dir, rel), content);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const callsIn = (rel: string) => local.files.find((f) => f.rel === rel)!.calls;

  it("keeps the receiver on the call site", () => {
    expect(callsIn("dollar.ts")).toEqual([
      { name: "render", line: 3, receiver: "$el" },
      { name: "render", line: 6, receiver: "el" },
    ]);
    expect(callsIn("obs.js")).toEqual([{ name: "subscribe", line: 3, receiver: "clicks$" }]);
    expect(callsIn("priv.ts")).toContainEqual({ name: "get", line: 5, receiver: "cache" });
    expect(callsIn("ivar.rb")).toEqual([{ name: "save", line: 5, receiver: "repo" }]);
  });

  it("binds none of them to the same-file function of that name", () => {
    const edges = buildSymbolGraph(local, importPairsFor(local))
      .edges.filter((e) => e.kind === "calls")
      .map((e) => `${e.from} -> ${e.to}`);
    expect(edges).toEqual([]);
  });
});

// A call made on something with no name at all — a literal, a subscript, a
// constructor's result — is still a member call. Recorded without a receiver it
// read as a bare call, and `'a,b'.split(',')` bound to a same-file `split`.
describe("a receiver that has no name", () => {
  const SOURCES: Record<string, string> = {
    "lit.ts": [
      "export function split(): void {}",
      "export function run(): void {}",
      "export function go(): void {}",
      "export function own(): void {}",
      "export class K {",
      "  own(): void {}",
      "  m(items: { run(): void }[]): void {",
      "    'a,b'.split(',');",
      "    items[0].run();",
      "    new K().go();",
      "    this.own();",
      "    split();",
      "  }",
      "}",
      "",
    ].join("\n"),
    "lit.py": ["def join():", "    pass", "", "def index():", "    pass", "", "def m(parts):", "    ', '.join(parts)", "    [1, 2].index(1)", "    join()", ""].join("\n"),
    "lit.go": ["package lit", "", "func Run() {}", "", "func M(items []T) {", "\titems[0].Run()", "\tRun()", "}", ""].join("\n"),
    "lit.rb": ["def split", "end", "", "def m(items)", "  'a,b'.split(',')", "  items[0].split", "end", ""].join("\n"),
    "Lit.java": ["class Lit {", "  void split() {}", "  void m() {", '    "a,b".split(",");', "    this.split();", "  }", "}", ""].join("\n"),
    "lit.rs": ["fn own() {}", "", "struct K;", "", "impl K {", "    fn own(&self) {}", "    fn m(&self) {", "        self.own();", "    }", "}", ""].join("\n"),
  };
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-unnamed-"));
    for (const [rel, content] of Object.entries(SOURCES)) writeFileSync(join(dir, rel), content);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const callsIn = (rel: string) => local.files.find((f) => f.rel === rel)!.calls;

  it("is recorded as UNNAMED_RECEIVER; a call on this keeps `this`, a bare call keeps none", () => {
    expect(UNNAMED_RECEIVER).toBe("?");
    expect(callsIn("lit.ts")).toEqual([
      { name: "K", line: 10 },
      // A `new` is a call on what it builds.
      { name: "go", line: 10, receiver: "K" },
      { name: "own", line: 11, receiver: "this" },
      { name: "run", line: 9, receiver: "?" },
      { name: "split", line: 8, receiver: "?" },
      { name: "split", line: 12 },
    ]);
    expect(callsIn("lit.py")).toEqual([
      { name: "index", line: 9, receiver: "?" },
      { name: "join", line: 8, receiver: "?" },
      { name: "join", line: 10 },
    ]);
    expect(callsIn("lit.go")).toEqual([
      { name: "Run", line: 6, receiver: "?" },
      { name: "Run", line: 7 },
    ]);
    expect(callsIn("lit.rb")).toEqual([
      { name: "split", line: 5, receiver: "?" },
      { name: "split", line: 6, receiver: "?" },
    ]);
    expect(callsIn("lit.rs")).toEqual([{ name: "own", line: 8, receiver: "self" }]);
    expect(callsIn("Lit.java")).toEqual([
      { name: "split", line: 4, receiver: "?" },
      { name: "split", line: 5, receiver: "this" },
    ]);
  });

  it("binds only the calls that are really bare or on this, and `this.own()` to the method, not the function", () => {
    const edges = buildSymbolGraph(local, importPairsFor(local))
      .edges.filter((e) => e.kind === "calls")
      .map((e) => `${e.from} -> ${e.to}`)
      .sort();
    expect(edges).toEqual([
      "Lit.java#Lit/m -> Lit.java#Lit/split", // this.split()
      "lit.go#M -> lit.go#Run", // Run()
      "lit.py#m -> lit.py#join", // join()
      "lit.rs#K/m -> lit.rs#K/own", // self.own(), not the free fn own
      "lit.ts#K/m -> lit.ts#K", // new K()
      "lit.ts#K/m -> lit.ts#K/own", // this.own()
      "lit.ts#K/m -> lit.ts#split", // split()
    ]);
  });

  it("the regex tier reads the same sites the same way", () => {
    const sites = (code: string) => collectCallsRegex(code).map((c) => `${c.receiver ?? "-"}.${c.name}`);
    expect(sites("'a,b'.split(',');")).toEqual(["?.split"]);
    expect(sites("items[0].run();")).toEqual(["?.run"]);
    expect(sites("fetch(url)\n  .then(handle);")).toEqual(["-.fetch", "?.then"]);
    // The receiver of an optional or asserted access is named.
    expect(sites("a?.b?.opt(); obj!.bang();")).toEqual(["obj.bang", "b.opt"]);
    expect(sites("super().base()")).toEqual(["super.base", "-.super"]);
    // Not a member access: a range, a spread, PHP's spaced concatenation, a bare call.
    expect(sites("for i in 0..len(xs) {}")).toEqual(["-.len"]);
    expect(sites("call(...rest(xs));")).toEqual(["-.call", "-.rest"]);
    expect(sites("'x' . strlen($b);")).toEqual(["-.strlen"]);
    expect(sites("plain(1);")).toEqual(["-.plain"]);
  });
});

describe("one line calling a declaration under two names", () => {
  it("lists that line once among its callers", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-alias-"));
    try {
      writeFileSync(join(dir, "m.ts"), "export function a(): number {\n  return 1;\n}\n");
      // `a` and its alias `b` on line 3, and `a` again on line 4: the sites sort
      // a@3, a@4, b@3, so the twin of a@3 is not the last caller pushed.
      writeFileSync(join(dir, "use.ts"), 'import { a, a as b } from "./m";\n\nexport const x = a() + b();\nexport const y = a();\n');
      const local = scanRepo(dir);
      const callers = buildCallerIndex(local, importPairsFor(local)).get("a")!.callers;
      expect(callers).toEqual([
        { file: "use.ts", line: 3 },
        { file: "use.ts", line: 4 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Cases the review of the receiver changes found: each bound correctly before
// keyword and unnamed receivers were recorded, or never did.
describe("receivers the binder must still read right", () => {
  const SOURCES: Record<string, string> = {
    // Rust `self::f()` is a path into the current module, not an instance call.
    "m.rs": "fn helper() {}\nstruct K;\nimpl K {\n    fn helper(&self) {}\n    fn m(&self) {\n        self::helper();\n    }\n}\nfn free() {\n    self::helper();\n}\nfn only() {}\nfn caller() {\n    self::only();\n}\n",
    // A prototype method's `this` has no class the extractor knows.
    "w.js": "function Widget() {\n  this.setup();\n}\nWidget.prototype.setup = function () {};\nWidget.prototype.draw = function () {\n  return this.setup();\n};\n",
    // A generic method call has a receiver; it is not the same-file function.
    "g.rs": 'fn collect() {}\nfn parse() {}\nfn run(xs: Vec<u8>) {\n    let v = xs.iter().collect::<Vec<_>>();\n    let n = "1".parse::<u8>();\n}\n',
    // The last name inside an index or a call's arguments is not the receiver.
    "i.ts": "export function run(): void {}\nexport function go(): void {}\nexport class Thing {\n  constructor(c: number) {}\n  go(): void {}\n}\nexport function m(items: { run(): void }[], i: number, cfg: number): void {\n  items[i].run();\n  new Thing(cfg).go();\n}\n",
  };
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-review-"));
    for (const [rel, content] of Object.entries(SOURCES)) writeFileSync(join(dir, rel), content);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const edgesFrom = (file: string): string[] =>
    buildSymbolGraph(local, importPairsFor(local))
      .edges.filter((e) => e.kind === "calls" && e.from.startsWith(file + "#"))
      .map((e) => `${e.from} -> ${e.to}`)
      .sort();
  const callsIn = (rel: string) => local.files.find((f) => f.rel === rel)!.calls!;

  it("Rust self::f() calls the module's function", () => {
    expect(edgesFrom("m.rs")).toEqual(["m.rs#K/m -> m.rs#helper", "m.rs#caller -> m.rs#only", "m.rs#free -> m.rs#helper"]);
  });

  it("a JS prototype method's this.f() reaches f", () => {
    expect(edgesFrom("w.js")).toEqual(["w.js#Widget -> w.js#setup", "w.js#draw -> w.js#setup"]);
  });

  it("a generic method call keeps its receiver and binds no same-file function", () => {
    expect(callsIn("g.rs").filter((c) => c.name === "collect" || c.name === "parse")).toEqual([
      { name: "collect", line: 4, receiver: "?" },
      { name: "parse", line: 5, receiver: "?" },
    ]);
    expect(edgesFrom("g.rs")).toEqual([]);
  });

  it("an index is an unnamed receiver and a `new` the type it builds, not the name inside either", () => {
    expect(callsIn("i.ts")).toContainEqual({ name: "run", line: 8, receiver: "?" });
    expect(callsIn("i.ts")).toContainEqual({ name: "go", line: 9, receiver: "Thing" });
    expect(edgesFrom("i.ts")).toEqual(["i.ts#m -> i.ts#Thing", "i.ts#m -> i.ts#Thing/go"]);
  });
});

// The receiver shapes the second review listed, across the grammars. A
// receiver is a name only where the source states one: an identifier, a
// member's last segment, what a `new` (or, where the language writes a
// construction so, a capitalised call) builds. Anything else is "?", never
// some variable found inside it.
describe("a receiver is named only where the source names one", () => {
  // [file, source, [line, callee, receiver ("-" for none)][]]
  const CASES: [string, string, [number, string, string][]][] = [
    ["a.ts", "function m(cfg: number) {\n  new Thing(cfg).go();\n  make(cfg).go();\n  items[i].run();\n  (obj as T).cast();\n  a!.b();\n}\n", [[2, "go", "Thing"], [3, "go", "?"], [4, "run", "?"], [5, "cast", "T"], [6, "b", "a"]]],
    ["a.py", "def run(t, p):\n    Parser(t).parse()\n    pathlib.Path(p).read_text()\n    get_parser(t).parse()\n    super().base()\n", [[2, "parse", "Parser"], [3, "read_text", "Path"], [4, "parse", "?"], [5, "base", "super"]]],
    ["a.go", "package p\nfunc m() {\n\tT(x).M()\n\t(&T{X: y}).M()\n\tpkg.Fn[Widget](x)\n\tFn[Widget](x)\n\tobj.Method[int](x)\n\tmake2().Chain()\n\tc.Flags().VisitAll(f)\n\t_ = []byte(s)\n}\n", [[3, "M", "T"], [4, "M", "T"], [5, "Fn", "pkg"], [6, "Fn", "-"], [7, "Method", "obj"], [8, "Chain", "?"], [9, "VisitAll", "?"]]],
    ["a.cpp", "void m(int c) {\n  Thing(c).go();\n  make(c).go();\n}\n", [[2, "go", "Thing"], [3, "go", "?"]]],
    ["a.php", "<?php\nfunction run($cfg) {\n  (new Thing($cfg))->go();\n  make($cfg)->go();\n}\n", [[3, "go", "Thing"], [4, "go", "?"]]],
    ["a.cs", "class A {\n  void M(B x, int cfg) {\n    new Thing { X = cfg }.Go();\n    x.Get<Widget>();\n    Make<Widget>();\n    x.Get<int>();\n    x?.Run();\n    Switcher.FromAssembly(a).Run(args);\n  }\n}\n", [[3, "Go", "Thing"], [4, "Get", "x"], [5, "Make", "-"], [6, "Get", "x"], [7, "Run", "x"], [8, "Run", "?"]]],
    ["a.lua", "local function m(items, idx)\n  items[idx].run()\nend\n", [[2, "run", "?"]]],
    ["a.rb", "def run(xs, a, b)\n  xs.map { |user| user }.save\n  xs.select { |u| u.active }.count\n  User.new(1).save\n  xs.map(&:id).compact\n  (a + b).f\n  user.profile.save\nend\n", [[2, "save", "?"], [3, "count", "?"], [4, "save", "User"], [5, "compact", "?"], [6, "f", "?"], [7, "save", "profile"]]],
    ["a.java", "class A {\n  void m(int c) {\n    new Thing(c).go();\n    make(c).go();\n    new ArrayList<String>().add(s);\n  }\n}\n", [[3, "go", "Thing"], [4, "go", "?"], [5, "add", "ArrayList"]]],
    ["a.rs", "fn m(c: u8) {\n    Thing::new(c).go();\n    make(c).go();\n    (*s).clone();\n}\n", [[2, "go", "Thing"], [3, "go", "?"], [4, "clone", "s"]]],
  ];
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-shapes-"));
    for (const [rel, src] of CASES) writeFileSync(join(dir, rel), src);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  for (const [rel, , expected] of CASES) {
    it(`reads each receiver in ${rel}`, () => {
      const calls = local.files.find((f) => f.rel === rel)!.calls ?? [];
      const got = expected.map(([line, name]) => [line, name, calls.filter((c) => c.line === line && c.name === name).map((c) => c.receiver ?? "-").join(",")]);
      expect(got).toEqual(expected);
    });
  }

  it("a C# generic call is named for its method, not its type argument, and a Go conversion is no call", () => {
    const cs = local.files.find((f) => f.rel === "a.cs")!.calls!.map((c) => c.name);
    expect(cs).not.toContain("Widget");
    const go = local.files.find((f) => f.rel === "a.go")!.calls!.map((c) => c.name);
    expect(go).not.toContain("byte");
  });
});

// tree-sitter-c-sharp 0.25 moved everything after the `?` INSIDE the
// conditional access: the callee of `x?.Run()` is the binding `.Run`, and `x`
// the condition of a node above the call. Read off the callee alone, every
// `?.` call lost its receiver and bound to a same-file method of that name.
describe("a C# call through ?. keeps the receiver its condition states", () => {
  const SRC = `class Repo {
  public void Save() {}
  public Repo Next;
  public Repo Find() { return this; }
}
class Svc {
  void Save() {}
  void M(Repo x, Repo[] xs) {
    x?.Save();
    x?.Next.Save();
    x?.Next?.Save();
    x.Next?.Save();
    x?.Next!.Save();
    x?.Find()?.Save();
    x?.Find().Save();
    xs?[0].Save();
    this?.Save();
    x?.Find(xs?.Pick());
    x?
      .Save();
  }
}
`;
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-conditional-"));
    writeFileSync(join(dir, "s.cs"), SRC);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads each shape of chain", () => {
    const calls = local.files[0]!.calls!.map((c) => [c.line, c.name, c.receiver ?? "-"]).sort((a, b) => (a[0] as number) - (b[0] as number));
    expect(calls).toEqual([
      [9, "Save", "x"],
      [10, "Save", "Next"],
      [11, "Save", "Next"],
      [12, "Save", "Next"],
      [13, "Save", "Next"],
      [14, "Find", "x"],
      [14, "Save", "?"],
      [15, "Find", "x"],
      [15, "Save", "?"],
      [16, "Save", "?"],
      [17, "Save", "this"],
      [18, "Find", "x"],
      [18, "Pick", "xs"],
      [20, "Save", "x"],
    ]);
  });

  it.each([
    ["x?.Save()", "External x"],
    ["x?[Save]()", "External x, int Save"],
  ])("binds %s to nothing in the caller's own class", (call, params) => {
    const only = mkdtempSync(join(tmpdir(), "ci-call-binding-conditional-edge-"));
    try {
      writeFileSync(join(only, "s.cs"), `class Svc {\n  void Save() {}\n  void M(${params}) {\n    ${call};\n  }\n}\n`);
      const scan = scanRepo(only);
      expect(buildSymbolGraph(scan, importPairsFor(scan)).edges.filter((e) => e.kind === "calls")).toEqual([]);
    } finally {
      rmSync(only, { recursive: true, force: true });
    }
  });
});

describe("a construction call binds the method of the type it builds", () => {
  it("Python's Parser(t).parse() reaches Parser.parse", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-ctor-"));
    try {
      writeFileSync(join(dir, "p.py"), "class Parser:\n    def parse(self):\n        pass\n\ndef parse():\n    pass\n\ndef run(t):\n    return Parser(t).parse()\n");
      const local = scanRepo(dir);
      const edges = buildSymbolGraph(local, importPairsFor(local))
        .edges.filter((e) => e.kind === "calls")
        .map((e) => `${e.from} -> ${e.to}`)
        .sort();
      expect(edges).toEqual(["p.py#run -> p.py#Parser", "p.py#run -> p.py#Parser/parse"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A JS `this` with no class is read as a bare call only in a plain function
// (a constructor function, a prototype method): elsewhere it is not the
// file's free function of that name.
describe("a JS this or self outside a class", () => {
  it("binds the free function from a plain function only", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-this-"));
    try {
      writeFileSync(
        join(dir, "a.js"),
        [
          "function b() {}",
          "function close() {}",
          "function setup() {}",
          "const o = { a() { this.b(); }, b() {} };",
          "function run() { self.close(); }",
          "function Widget() { this.setup(); }",
          "const arrow = () => { this.close(); };",
          // What binds `this` decides, not the kind of the enclosing symbol.
          "const Gadget = function () { this.setup(); };",
          "Widget.prototype.tick = () => { this.close(); };",
          "function outer() { const p = { m() { this.b(); } }; return p; }",
          "class K {",
          "  m() {",
          "    const f = () => this.own();",
          "    return f;",
          "  }",
          "  own() {}",
          "}",
          "",
        ].join("\n"),
      );
      const local = scanRepo(dir);
      const edges = buildSymbolGraph(local, importPairsFor(local))
        .edges.filter((e) => e.kind === "calls")
        .map((e) => `${e.from} -> ${e.to}`)
        .sort();
      expect(edges).toEqual(["a.js#Gadget -> a.js#setup", "a.js#Widget -> a.js#setup", "a.js#m/f -> a.js#K/own"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The third review's shapes: type assertions, dereferences, non-null and
// try operators, a trait's path, conditional access, casts that name no type,
// a `new` with no arguments, PHP static and null-safe calls, and the grammars
// whose access names no object field (Kotlin, Elixir, Solidity, Zig).
describe("a receiver is named through wrappers, in every grammar", () => {
  const CASES: [string, string, [number, string, string][]][] = [
    ["b.go", "package p\nfunc m(w W, t T) {\n\tw.(Flusher).Flush()\n\tt.(*Named).Method()\n\t(*p).M()\n\t(&x).M()\n\tNew[T]()\n\tFn[T](a, b)\n\tpkg.New[string]().Run()\n}\n",
    [[3, "Flush", "Flusher"], [4, "Method", "Named"], [5, "M", "p"], [6, "M", "x"], [7, "New", "-"], [8, "Fn", "-"], [9, "New", "pkg"], [9, "Run", "?"]]],
    ["b.zig", "fn run(self: *App) void {\n    self.parser.parse();\n    std.debug.print(\"x\", .{});\n}\n", [[2, "parse", "parser"], [3, "print", "debug"]]],
    ["b.cs", "class A {\n  void M(S s, R repo) {\n    repo!.Save();\n    s.repo!.Save();\n    s?.repo.Save();\n    ((Repo)x).Save();\n    ((Repo[])x).Save();\n  }\n}\n",
    [[3, "Save", "repo"], [4, "Save", "repo"], [5, "Save", "repo"], [6, "Save", "Repo"], [7, "Save", "?"]]],
    ["b.rs", "fn m(s: S) {\n    <T as Parser>::parse();\n    s?.get();\n    (*s).get();\n    (&x).go();\n    <T>::make();\n}\n", [[2, "parse", "Parser"], [3, "get", "s"], [4, "get", "s"], [5, "go", "x"], [6, "make", "T"]]],
    ["b.c", "void m(struct s *p) {\n  (*p).go();\n  (&x)->go();\n}\n", [[2, "go", "p"], [3, "go", "x"]]],
    ["b.ts", "function f(x: boolean) {\n  x && onDisk!.bytes();\n  (rows as Row[]).filter(g);\n  (x as { a: Foo }).run();\n  (x as A | B).run();\n  (<Repo>make(cfg)).save();\n  (<Repo>r).save();\n  (r as Map<K, V>).get(k);\n  (r satisfies ns.Repo).save();\n}\n",
    [[2, "bytes", "onDisk"], [3, "filter", "?"], [4, "run", "?"], [5, "run", "?"], [6, "save", "Repo"], [7, "save", "Repo"], [8, "get", "Map"], [9, "save", "Repo"]]],
    ["b.rb", "def run\n  Service.new.call\n  Mod::Service.new.call\n  user.profile.save\nend\n", [[2, "call", "Service"], [3, "call", "Service"], [4, "save", "profile"]]],
    ["b.php", "<?php\nfunction run($a) {\n  A::create();\n  $a?->run();\n  self::make();\n  parent::boot();\n  static::build();\n}\n", [[3, "create", "A"], [4, "run", "a"], [5, "make", "self"], [6, "boot", "super"], [7, "build", "self"]]],
    ["b.kt", "class Repo { fun save() {} }\nfun main(r: Repo) {\n  r.save()\n  r?.save()\n  r!!.save()\n  a.b.save()\n  a.b().save()\n  Repo().save()\n  (r as Repo).save()\n  items[0].save()\n  this.save()\n  Repo.Companion.create()\n  lower().save()\n}\n",
    [[3, "save", "r"], [4, "save", "r"], [5, "save", "r"], [6, "save", "b"], [7, "save", "?"], [8, "save", "Repo"], [9, "save", "Repo"], [10, "save", "?"], [11, "save", "this"], [12, "create", "Companion"], [13, "save", "?"]]],
    ["b.ex", "defmodule M do\n  def run(x) do\n    Repo.save(x)\n    x.field.go()\n  end\nend\n", [[3, "save", "Repo"]]],
    ["b.sol", "contract C {\n  function f() public {\n    token.transfer(a, 1);\n    this.g();\n  }\n}\n", [[3, "transfer", "token"], [4, "g", "this"]]],
  ];
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-shapes3-"));
    for (const [rel, src] of CASES) writeFileSync(join(dir, rel), src);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  for (const [rel, , expected] of CASES) {
    it(`reads each receiver in ${rel}`, () => {
      const calls = local.files.find((f) => f.rel === rel)!.calls ?? [];
      const got = expected.map(([line, name]) => [line, name, calls.filter((c) => c.line === line && c.name === name).map((c) => c.receiver ?? "-").join(",")]);
      expect(got).toEqual(expected);
    });
  }

  it("a Go call on a map index is no call to the index's name", () => {
    const dir2 = mkdtempSync(join(tmpdir(), "ci-call-binding-goidx-"));
    try {
      writeFileSync(join(dir2, "a.go"), "package p\nfunc m() {\n\thandler[r.URL.Path](w, r)\n\tfns[i]()\n}\n");
      const names = scanRepo(dir2).files[0]!.calls!.map((c) => c.name);
      expect(names).not.toContain("Path");
      expect(names).not.toContain("i");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

// A receiver that names a type reaches that type's members, a trait's it may
// implement, or nothing; one imported from outside the repo reaches nothing;
// a Go receiver that is a function of the package is a call's result.
describe("a type-named receiver binds only to that type", () => {
  const FILES: Record<string, string> = {
    "js/encode.ts": "export function encode(s: string): number[] { return []; }\n",
    "js/index.ts": 'import { encode } from "./encode";\nexport function serialize(h: string) {\n  const a = encode(h);\n  return new TextEncoder().encode(h);\n}\n',
    "py/store.py": "class Store:\n    def resolve(self):\n        pass\n",
    "py/use.py": "from pathlib import Path\nfrom store import Store\n\ndef run(p):\n    return Path(p).resolve()\n\ndef own(s):\n    return Store().resolve()\n",
    "rs/Cargo.toml": '[package]\nname = "rs"\nversion = "0.1.0"\n',
    "rs/src/lib.rs": "mod error;\nmod factory;\nuse crate::error::Error as AppError;\nuse crate::factory::Factory;\nstruct Store;\nimpl Store {\n    fn map(&self) {}\n    fn get(&self) {}\n}\nstruct Cli;\nfn run() {\n    Some(1).map(|x| x);\n    Vec::<u8>::new().get(0);\n    Store::new().get();\n    AppError::raise();\n    Cli::command();\n}\n",
    "rs/src/error.rs": "pub struct Error;\nimpl Error {\n    pub fn raise() {}\n}\n",
    "rs/src/factory.rs": "pub trait Factory {\n    fn command() {}\n}\n",
    "go/a/checker.go": "package a\n\ntype Checker struct{}\n\nfunc NewChecker() *Checker { return &Checker{} }\n\nfunc (c *Checker) Files() {}\n\ntype Other struct{}\n\nfunc (o *Other) Files() {}\n",
    "go/a/use.go": "package a\n\nfunc run() {\n\tNewChecker().Files()\n\tChecker{}.Files()\n}\n",
    "rb/net.rb": "class Net::HTTPResponse\n  def self.read_new(sock)\n  end\nend\nclass Net::HTTP\n  def self.new(a)\n  end\nend\n",
    "rb/use.rb": "def run(sock)\n  HTTPResponse.read_new(sock)\n  StringIO.new(1)\nend\n",
  };
  it("binds each site as the source says", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-typed-"));
    try {
      for (const [rel, src] of Object.entries(FILES)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), src);
      }
      const local = scanRepo(dir);
      const sites: string[] = [];
      for (const entry of buildCallerIndex(local, importPairsFor(local)).values())
        for (const c of entry.callers) sites.push(`${c.file}:${c.line} -> ${entry.def.parent ? entry.def.parent + "." : ""}${entry.def.name}`);
      expect(sites.sort()).toEqual([
        "go/a/use.go:4 -> NewChecker",
        "go/a/use.go:5 -> Checker.Files",
        "js/index.ts:3 -> encode",
        "py/use.py:8 -> Store",
        "py/use.py:8 -> Store.resolve",
        "rb/use.rb:2 -> Net::HTTPResponse.read_new",
        "rs/src/lib.rs:14 -> Store.get",
        "rs/src/lib.rs:15 -> Error.raise",
        "rs/src/lib.rs:16 -> Factory.command",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The fourth review's cases: a type-named receiver reaches what the type
// inherits or mixes in; a capitalised VALUE (a constant, a field, a
// `require`d module) binds as a value; an Elixir module calls its own
// functions; a Solidity cast binds the interface; a Rust alias whose crate
// path the resolver cannot place (no Cargo.toml) is not read as outside.
describe("a type-named receiver, its bases, and the values that look like types", () => {
  const REPOS: Record<string, Record<string, string>> = {
    inh_py: {"base.py": "class Base:\n    def run(self):\n        pass\n    @classmethod\n    def make(cls):\n        pass\n", "child.py": "from base import Base\n\nclass Child(Base):\n    pass\n", "main.py": "from child import Child\n\ndef inst():\n    Child(1).run()\n\ndef static():\n    Child.make()\n"},
    inh_java: {"p/Base.java": "package p;\npublic class Base {\n  public void run() {}\n  public static void make() {}\n}\n", "p/Child.java": "package p;\npublic class Child extends Base {}\n", "p/Main.java": "package p;\npublic class Main {\n  void inst() { new Child().run(); }\n  void stat() { Child.make(); }\n}\n"},
    inh_rb: {"base.rb": "class Base\n  def run; end\n  def self.make; end\nend\n", "child.rb": "require_relative \"base\"\nclass Child < Base\nend\n", "main.rb": "require_relative \"child\"\ndef inst\n  Child.new.run\nend\ndef stat\n  Child.make\nend\n"},
    inh_php: {"Base.php": "<?php\nclass Base { public function run() {} public static function make() {} }\n", "Child.php": "<?php\nclass Child extends Base {}\n", "main.php": "<?php\nfunction inst() { (new Child())->run(); }\nfunction stat() { Child::make(); }\n"},
    val_js: {"client.js": "export class Client { get() {} }\n", "utils.js": "exports.format = function format() {};\n", "utils2.js": "export function shape() {}\n", "main.js": "import { Client } from \"./client.js\";\nimport * as NS from \"./utils2.js\";\nconst Utils = require(\"./utils\");\nconst API = new Client();\nexport function constant() { API.get(); }\nexport function cjs() { Utils.format(); }\nexport function ns() { NS.shape(); }\nexport function lower() { const api = new Client(); api.get(); }\n"},
    val_py: {"registry.py": "class Registry:\n    def register(self, x):\n        pass\n\nREGISTRY = Registry()\n", "main.py": "from registry import REGISTRY\nfrom registry import Registry\n\ndef constant():\n    REGISTRY.register(1)\n\ndef lower():\n    registry = Registry()\n    registry.register(1)\n"},
    val_java: {"p/Client.java": "package p;\npublic class Client { public void get() {} }\n", "p/Color.java": "package p;\npublic enum Color { RED, GREEN; public String describe() { return \"\"; } }\n", "p/Main.java": "package p;\npublic class Main {\n  static final Client API = new Client();\n  void constant() { API.get(); }\n  void enumConst() { Color.RED.describe(); }\n  void lower(Client client) { client.get(); }\n}\n"},
    val_cpp: {"world.h": "class UWorld {\n public:\n  void Tick();\n  void SpawnActor();\n};\n", "game.cpp": "#include \"world.h\"\nUWorld* World;\nvoid Update() { World->Tick(); }\nvoid Lower(UWorld* w) { w->SpawnActor(); }\nvoid Local() { UWorld* W = Get(); W->SpawnActor(); }\n"},
    val_rb: {"utils.rb": "module Utils\n  module_function\n  def helper; end\nend\nmodule App\n  module Util\n    def self.run; end\n  end\nend\nmodule Greeter\n  def hello; end\nend\nclass Person\n  include Greeter\nend\nclass Log\n  def info; end\nend\nLOGGER = Log.new\n", "main.rb": "require_relative \"utils\"\ndef a\n  Utils.helper\nend\ndef b\n  App::Util.run\nend\ndef c\n  Person.new.hello\nend\ndef d\n  LOGGER.info\nend\n"},
    elixir: {"lib/a.ex": "defmodule App.Worker do\n  def run(x) do\n    App.Worker.step(x)\n    __MODULE__.step(x)\n    Worker.step(x)\n    step(x)\n    App.Other.go(x)\n  end\n  def step(x), do: x\nend\n", "lib/b.ex": "defmodule App.Other do\n  def go(x), do: x\n  def step(x), do: x\nend\n"},
    solidity: {"a.sol": "contract Token {\n  function transfer(address to, uint v) public {}\n}\ncontract Vault {\n  Token token;\n  struct S { Token t; }\n  S s;\n  function a() public { token.transfer(msg.sender, 1); }\n  function b() public { s.t.transfer(msg.sender, 1); }\n  function c() public { this.a(); }\n  function d() public { Token(address(0)).transfer(msg.sender, 1); }\n}\n"},
    out_rust_nocargo: {"lib.rs": "pub mod models;\npub mod sub;\n", "models.rs": "pub struct User;\nimpl User {\n    pub fn find() {}\n}\n", "sub.rs": "use crate::models::User as U;\nuse crate::models::User;\npub fn aliased() { U::find(); }\npub fn plain() { User::find(); }\n"},
    cast_c: {"a.cpp": "struct Repo { void save(); };\nvoid f(void* p) { ((Repo*)p)->save(); }\nvoid g(void* p) { static_cast<Repo*>(p)->save(); }\n"},
  };
  const EXPECTED: Record<string, string[]> = {
    inh_py: ["main.py#inst -> base.py#Base/run", "main.py#inst -> child.py#Child", "main.py#static -> base.py#Base/make"],
    inh_java: ["p/Main.java#Main/inst -> p/Base.java#Base/run", "p/Main.java#Main/inst -> p/Child.java#Child", "p/Main.java#Main/stat -> p/Base.java#Base/make"],
    inh_rb: ["main.rb#inst -> base.rb#Base/run", "main.rb#stat -> base.rb#Base/make"],
    inh_php: ["main.php#inst -> Base.php#Base/run", "main.php#inst -> Child.php#Child", "main.php#stat -> Base.php#Base/make"],
    val_js: ["main.js#API -> client.js#Client", "main.js#cjs -> utils.js#format", "main.js#constant -> client.js#Client/get", "main.js#lower -> client.js#Client", "main.js#lower -> client.js#Client/get", "main.js#ns -> utils2.js#shape"],
    val_py: ["main.py#constant -> registry.py#Registry/register", "main.py#lower -> registry.py#Registry", "main.py#lower -> registry.py#Registry/register", "registry.py#REGISTRY -> registry.py#Registry"],
    val_java: ["p/Main.java#Main/API -> p/Client.java#Client", "p/Main.java#Main/constant -> p/Client.java#Client/get", "p/Main.java#Main/enumConst -> p/Color.java#Color/describe", "p/Main.java#Main/lower -> p/Client.java#Client/get"],
    val_cpp: ["game.cpp#Local -> world.h#UWorld/SpawnActor", "game.cpp#Lower -> world.h#UWorld/SpawnActor", "game.cpp#Update -> world.h#UWorld/Tick"],
    val_rb: ["main.rb#a -> utils.rb#Utils/helper", "main.rb#b -> utils.rb#Util/run", "main.rb#c -> utils.rb#Greeter/hello", "main.rb#d -> utils.rb#Log/info"],
    elixir: ["lib/a.ex#App.Worker/run -> lib/a.ex#App.Worker/step", "lib/a.ex#App.Worker/run -> lib/b.ex#App.Other/go"],
    solidity: ["a.sol#Vault/a -> a.sol#Token/transfer", "a.sol#Vault/c -> a.sol#Vault/a", "a.sol#Vault/d -> a.sol#Token", "a.sol#Vault/d -> a.sol#Token/transfer"],
    out_rust_nocargo: ["sub.rs#aliased -> models.rs#User/find", "sub.rs#plain -> models.rs#User/find"],
    cast_c: ["a.cpp#f -> a.cpp#Repo/save", "a.cpp#g -> a.cpp#Repo/save"],
  };
  for (const [name, files] of Object.entries(REPOS)) {
    it(`binds ${name} as the source says`, () => {
      const dir = mkdtempSync(join(tmpdir(), `ci-call-binding-${name}-`));
      try {
        for (const [rel, src] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, rel)), { recursive: true });
          writeFileSync(join(dir, rel), src);
        }
        const local = scanRepo(dir);
        const edges = buildSymbolGraph(local, importPairsFor(local))
          .edges.filter((e) => e.kind === "calls")
          .map((e) => `${e.from} -> ${e.to}`)
          .sort();
        expect(edges).toEqual(EXPECTED[name]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("the receiver forms the fourth review left", () => {
  const CASES: [string, string, [number, string, string][]][] = [
    ["c.kt", "open class B { open fun go() {} }\nclass C : B() {\n  override fun go() { super.go() }\n}\n", [[3, "go", "super"]]],
    ["c.cpp", "struct Repo { void save(); };\nvoid f(void* p) {\n  ((Repo*)p)->save();\n  static_cast<Repo*>(p)->save();\n}\n", [[3, "save", "Repo"], [4, "save", "Repo"]]],
    ["c.php", "<?php\nfunction f() {\n  \\App\\Models\\User::find();\n}\n", [[3, "find", "User"]]],
    ["c.go", "package p\nfunc f() {\n\tNew[*T]()\n}\n", [[3, "New", "-"]]],
    ["c.js", "function init() {}\nconst o = {\n  stop: function () { this.init(); },\n};\n", [[3, "init", "?"]]],
    ["c.ex", "defmodule App.Worker do\n  def run(x) do\n    __MODULE__.step(x)\n  end\nend\n", [[3, "step", "self"]]],
  ];
  let dir: string;
  let local: RepoScan;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-call-binding-shapes4-"));
    for (const [rel, src] of CASES) writeFileSync(join(dir, rel), src);
    local = scanRepo(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, , expected] of CASES) {
    it(`reads each receiver in ${rel}`, () => {
      const calls = local.files.find((f) => f.rel === rel)!.calls ?? [];
      const got = expected.map(([line, name]) => [line, name, calls.filter((c) => c.line === line && c.name === name).map((c) => c.receiver ?? "-").join(",")]);
      expect(got).toEqual(expected);
    });
  }
});

// A C# type split over files is one type: its parts used to tie as homonyms,
// so nothing that built or extended it was bound to it.
describe("the partial declarations of one C# type", () => {
  const bound = (files: Record<string, string>): string[] => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-partial-"));
    try {
      for (const [rel, src] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), src);
      }
      const local = scanRepo(dir);
      return buildArtifactsFromScan(local)
        .graph.fileEdges.filter((e) => e.kind === "call" || e.kind === "extends")
        .map((e) => `${e.from} ${e.kind} ${e.to}`)
        .sort();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const USE = "namespace App.Tests {\n  class T : Doc {\n    void Run() { new Doc(); }\n  }\n}\n";

  it("binds to the main part, whichever namespace form declares it", () => {
    const block = (body: string) => `namespace App {\n  public partial class Doc { ${body} }\n}\n`;
    const scoped = (body: string) => `namespace App;\npublic sealed partial class Doc { ${body} }\n`;
    for (const part of [block, scoped])
      expect(
        bound({ "src/Doc.Async.cs": part("void LoadAsync() {}"), "src/Doc.cs": part("void Load() {}"), "test/T.cs": USE }),
      ).toEqual(["test/T.cs call src/Doc.cs", "test/T.cs extends src/Doc.cs"]);
  });

  it("still binds nothing between two types that share a name", () => {
    const part = (ns: string, word: string) => `namespace ${ns} {\n  public ${word}class Doc { }\n}\n`;
    expect(bound({ "a/Doc.cs": part("A", "partial "), "b/Doc.cs": part("B", "partial "), "test/T.cs": USE })).toEqual([]);
    expect(bound({ "a/Doc.cs": part("A", ""), "a/Doc2.cs": part("A", ""), "test/T.cs": USE })).toEqual([]);
    expect(
      bound({ "a/Doc.cs": "namespace A;\npartial class Doc { }\n", "b/Doc.cs": "namespace B;\npartial class Doc { }\n", "test/T.cs": USE }),
    ).toEqual([]);
    // Nested in a type of the same name, the namespace is all that differs;
    // between `Doc` and `Doc<T>`, the type parameters.
    const nested = (ns: string) => `namespace ${ns} {\n  public partial class Outer { public partial class Doc { } }\n}\n`;
    expect(bound({ "a/Doc.cs": nested("A"), "b/Doc.cs": nested("B"), "test/T.cs": USE })).toEqual([]);
    expect(bound({ "a/Doc.cs": nested("A"), "a/Doc.More.cs": nested("A"), "test/T.cs": USE })).toEqual(["test/T.cs call a/Doc.cs", "test/T.cs extends a/Doc.cs"]);
    expect(
      bound({ "a/Doc.cs": part("A", "partial "), "a/DocOfT.cs": "namespace A {\n  public partial class Doc<T> { }\n}\n", "test/T.cs": USE }),
    ).toEqual([]);
  });
});

// The class a call is made on says whose method it is, or that it is nobody's
// here. C# writes a property in the same capitals as a type, so a name that any
// declaration gives a value stays a variable.
describe("a call on a type the repo does not declare", () => {
  const withRepo = <T>(files: Record<string, string>, run: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-external-"));
    try {
      for (const [rel, src] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), src);
      }
      return run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const calls = (files: Record<string, string>): string[] =>
    withRepo(files, (dir) => {
      const local = scanRepo(dir);
      const out: string[] = [];
      for (const e of buildCallerIndex(local, importPairsFor(local)).values())
        for (const c of e.callers) if (c.file.startsWith("test/")) out.push(`${c.line} ${e.def.file} ${e.def.parent ?? ""}.${e.def.name}`);
      return out.sort();
    });
  // The same at the regex tier: `--no-ast`, or an engine vendored alone.
  const regexCalls = (files: Record<string, string>): string[] =>
    withRepo(files, (dir) => {
      const cli = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));
      const index = JSON.parse(execFileSync(process.execPath, [cli, "callers", "--repo", dir, "--no-ast"], { encoding: "utf8" })) as Record<
        string,
        { def: { file: string; name: string }; callers: { file: string; line: number }[] }
      >;
      const out = Object.values(index).flatMap((e) => e.callers.filter((c) => c.file.startsWith("test/")).map((c) => `${c.line} ${e.def.file} ${e.def.name}`));
      return out.sort();
    });
  const cs = (head: string, ...body: string[]): string =>
    `${head}\nnamespace App.Tests { class T : Base { void Run(dynamic x) {\n${body.join("\n")}\n} } }\n`;

  it("C#: Assert.Equal is not the one method of the repo named Equal", () => {
    const src = { "src/Cmp.cs": "namespace App { public class Cmp { public void Equal() {} } }\n" };
    expect(calls({ ...src, "test/T.cs": cs("using Xunit;", "Assert.Equal(1, 2);", "Xunit.Assert.Equal(1, 2);", "new Checker().Equal();") })).toEqual([]);
    // A variable says nothing of its type: the only `Equal` there is.
    expect(calls({ ...src, "test/T.cs": cs("", "x.Equal();") })).toEqual(["3 src/Cmp.cs Cmp.Equal"]);
  });

  it("C#: a known type reaches its members, its bases' and extension methods", () => {
    expect(
      calls({
        "src/Base.cs": "namespace App { public class Root { public static void Make() {} } }\n",
        "src/Doc.cs": "namespace App { public partial class Doc : Root { public static void Load() {} } }\n",
        "src/Doc.Async.cs": "namespace App { public partial class Doc { public static void LoadAsync() {} } }\n",
        "src/Ext.cs": "namespace App { public static class Ext { public static void Print([NotNull] this Doc d, int n) {} } }\n",
        "src/Other.cs": "namespace App { public class Other { public static void Parse() {} } }\n",
        "test/T.cs": cs("", "Doc.Load();", "Doc.LoadAsync();", "Doc.Make();", "new Doc().Print(1);", "Doc.Parse();"),
      }),
    ).toEqual(["3 src/Doc.cs Doc.Load", "4 src/Doc.Async.cs Doc.LoadAsync", "5 src/Base.cs Root.Make", "6 src/Doc.cs .Doc", "6 src/Ext.cs Ext.Print"]);
  });

  it("C#: base.X() is the base's X, never the override it is called from", () => {
    const src = {
      "src/Root.cs": "namespace App { public class Root { public virtual void Setup() {} public virtual void Close() {} } }\n",
      "src/Base.cs": "namespace App { public class Base : Root { public virtual void Run() {} } }\n",
      "src/Other.cs": "namespace App { public class Other { public void Dispose() {} public void Setup() {} } }\n",
    };
    const test = (head: string, tail = ""): string =>
      `namespace App.Tests { ${head} {\npublic override void Run() { base.Run(); }\npublic override void Setup() { base.Setup(); }\npublic override void Dispose() { base.Dispose(); }\n${tail}} }\n`;
    expect(calls({ ...src, "test/T.cs": test("class T : Base") })).toEqual(["2 src/Base.cs Base.Run", "3 src/Root.cs Root.Setup"]);
    // Overridden on the way up: the nearest base's.
    const nearest = { ...src, "src/Base.cs": src["src/Base.cs"].replace("Run() {}", "Run() {} public override void Setup() {}") };
    expect(calls({ ...nearest, "test/T.cs": test("class T : Base") })).toEqual(["2 src/Base.cs Base.Run", "3 src/Base.cs Base.Setup"]);
    expect(calls({ ...nearest, "src/Mid.cs": "namespace App { public class Mid : Base {} }\n", "test/T.cs": test("class T : Mid") })).toEqual([
      "2 src/Base.cs Base.Run",
      "3 src/Base.cs Base.Setup",
    ]);
    // An external base, or none stated: nothing of this repo's.
    expect(calls({ ...src, "test/T.cs": test("class T : DbContext") })).toEqual([]);
    expect(calls({ ...src, "test/T.cs": test("class T") })).toEqual([]);
    // Stated by another part, and declared in this very file.
    expect(calls({ ...src, "src/T.cs": "namespace App.Tests { public partial class T : Base {} }\n", "test/T.cs": test("partial class T") })).toEqual([
      "2 src/Base.cs Base.Run",
      "3 src/Root.cs Root.Setup",
    ]);
    expect(calls({ ...src, "test/T.cs": test("class T : Near", "}\nclass Near : Base { protected virtual void Dispose() {} ") })).toEqual([
      "2 src/Base.cs Base.Run",
      "3 src/Root.cs Root.Setup",
      "4 test/T.cs Near.Dispose",
    ]);
  });

  it("C#: a property is a variable, one of an outside type takes extension methods", () => {
    expect(
      calls({
        "src/Base.cs": "namespace App { public class Base { protected Repo Store { get; } } }\n",
        "src/Repo.cs": "namespace App { public class Repo { public void Save() {} } }\n",
        "src/Ext.cs":
          "namespace App { public static class Ext {\n" +
          "public static void AddApp(this IServiceCollection s) {}\npublic static bool Max(this DbFunctions f, int n) => true;\n" +
          "public static bool IsLocal(this HttpRequest r) => true;\npublic static bool IsNullable(this System.Type t) => true;\n} }\n",
        "test/T.cs": cs("", "Store.Save();", "x.Services.AddApp();", "Math.Max(1);", "x?.Functions?.Max(1);", "Request.IsLocal();", "ClrType.IsNullable();"),
      }),
    ).toEqual(["3 src/Repo.cs Repo.Save", "4 src/Ext.cs Ext.AddApp", "6 src/Ext.cs Ext.Max", "7 src/Ext.cs Ext.IsLocal", "8 src/Ext.cs Ext.IsNullable"]);
  });

  it("C#: what a member or a cast gives is read as a variable is, whatever its capitals", () => {
    const src = {
      "src/Handler.cs": "namespace App { public class Handler { public void Handle() {} } }\n",
      "src/Repo.cs": "namespace App { public class Repo { public void Save() {} } }\n",
      "src/Disk.cs": "namespace App { public class Disk { public void Save() {} } }\n",
    };
    const uses = cs("", "h.Handle();", "x.Value.Handle();", "x.Current?.Handle();", "((IHandler)x).Handle();", "(x as IHandler).Handle();", "Sync.Result.Handle();", "Outside.Handle();", "repo.Save();", "x.Repo.Save();", "((Repo)x).Save();");
    const bound = [
      "10 src/Repo.cs Repo.Save",
      "11 src/Repo.cs Repo.Save",
      "12 src/Repo.cs Repo.Save",
      ...[3, 4, 5, 6, 7, 8].map((line) => `${line} src/Handler.cs Handler.Handle`),
    ].sort();
    expect(calls({ ...src, "test/T.cs": uses })).toEqual(bound);
    // Whatever else the repo declares under the member's name.
    expect(calls({ ...src, "src/Box.cs": "namespace App { public class Box { public int Value { get; } public int Result; } }\n", "test/T.cs": uses })).toEqual(bound);
    expect(calls({ ...src, "src/Value.cs": "namespace App { public class Value { public void Clear() {} } }\n", "test/T.cs": uses })).toEqual(bound);
  });

  // The same two readings again: what narrows one narrows the other.
  it("C#: a name of the core library's needs the class named, by the receiver or in the file", () => {
    const src = {
      "src/Args.cs": "namespace App { public class DbArgs { public void Add(int n) {} public override string ToString() => null; } }\n",
      "src/Ext.cs": "namespace App { public static class Ext { public static bool Contains(this DbFunctions f, int n) => true; } }\n",
    };
    const at = (...body: string[]): string[] => calls({ ...src, "test/T.cs": cs("", ...body) });
    const others = ["rows.Add(1);", "x.Rows.Add(1);", "((IList)x).Add(1);", "x.Rows.ToString();", "rows.Contains(1);"];
    expect(at(...others)).toEqual([]);
    expect(at("dbArgs.Add(1);", "x.DbArgs.Add(1);", "((DbArgs)x).Add(1);", "dbArgs.ToString();", "x.Functions.Contains(1);")).toEqual([
      "3 src/Args.cs DbArgs.Add",
      "4 src/Args.cs DbArgs.Add",
      "5 src/Args.cs DbArgs.Add",
      "6 src/Args.cs DbArgs.ToString",
      "7 src/Ext.cs Ext.Contains",
    ]);
    // A file that writes the class may hold one under any name.
    expect(at(...others, "DbArgs rows;")).toEqual([3, 4, 5].map((line) => `${line} src/Args.cs DbArgs.Add`));
  });

  it("C#: a value named after a type reaches what the type inherits", () => {
    const src = {
      "src/Base.cs": "namespace App { public class TypeBase { public void Find() {} } }\n",
      "src/EntityType.cs": "namespace App { public class EntityType : TypeBase { } }\n",
      "test/Fake.cs": "namespace App.Tests { public class Fake { public void Find() {} } }\n",
    };
    expect(calls({ ...src, "test/T.cs": cs("", "entityType.Find();", "x.EntityType.Find();", "((EntityType)x).Find();", "_entityType.Find();") })).toEqual(
      [3, 4, 5, 6].map((line) => `${line} src/Base.cs TypeBase.Find`),
    );
  });

  it("C#: an alias names the class of its own namespace, not a homonym nearer to the call", () => {
    const logger = (ns: string, base = ""): string => `namespace ${ns} { public class Logger${base} { public static void WriteLog() {} } }\n`;
    const use = cs("using Log = A.Logger;", "Log.WriteLog();", "new Log().WriteLog();");
    const src = { "src/A.cs": logger("A"), "test/B.cs": logger("B") };
    expect(calls({ ...src, "test/T.cs": use })).toEqual(["3 src/A.cs Logger.WriteLog", "4 src/A.cs .Logger", "4 src/A.cs Logger.WriteLog"]);
    // A member its base declares is still reached, wherever that is.
    const base = { "src/Root.cs": "namespace C { public class Root { public static void Close() {} } }\n", "src/A.cs": logger("A", " : C.Root"), "test/B.cs": logger("B") };
    expect(calls({ ...base, "test/T.cs": cs("using Log = A.Logger;", "Log.Close();") })).toEqual(["3 src/Root.cs Root.Close"]);
  });

  it("C#: an alias is read from every namespace around it, the innermost first", () => {
    const deep = Array.from({ length: 40 }, (_, i) => `N${i}`).join(".");
    const src = {
      "src/Near.cs": `namespace ${deep}.Logs { public class Log { public static void Write() {} } public class Box { public class Lid { public static void Shut() {} } } }\n`,
      "src/Mid.cs": "namespace N0.N1.Logs { public class Log { public static void Write() {} } }\n",
      "src/Root.cs": "namespace Tools.Logs { public class Log { public static void Write() {} } }\n",
      "src/Far.cs": "namespace N0.N1.Tools2 { public class Log { public static void Write() {} } }\n",
    };
    const use = (target: string, call: string): string => `namespace ${deep} {\nusing X = ${target};\nclass T { void Run() { ${call} } } }\n`;
    const at = (target: string, call = "X.Write();"): string[] => calls({ ...src, "test/T.cs": use(target, call) });
    expect(at("Logs.Log")).toEqual(["3 src/Near.cs Log.Write"]);
    expect(at("Tools2.Log")).toEqual(["3 src/Far.cs Log.Write"]);
    expect(at("Tools.Logs.Log")).toEqual(["3 src/Root.cs Log.Write"]);
    expect(at("N0.N1.Logs.Log")).toEqual(["3 src/Mid.cs Log.Write"]);
    expect(at("Logs.Box.Lid", "X.Shut();")).toEqual(["3 src/Near.cs Lid.Shut"]);
    expect(at("Vendor.Logs.Log")).toEqual([]);
  });

  // 8 aliases, each looked up from 2,000 namespaces: the names built for it
  // were 64 million characters, for a file of 4,000.
  it("C#: aliases under a long namespace cost what the file is long", () => {
    const using = Array.from({ length: 8 }, (_, i) => `using X${i} = B.C;`).join("\n");
    const src = `${using}\nnamespace ${"A.".repeat(2000)}Z { class K { void M() { X0.Go(); } } }\n`;
    withRepo({ "a.cs": src, "b.cs": "namespace Q { public class C { public static void Go() {} } }\n" }, (dir) => {
      const local = scanRepo(dir);
      const pairs = importPairsFor(local);
      const ctx = resolveContextFor(local);
      let read = 0;
      ctx.csharpNamespaces = new (class extends Map<string, string[]> {
        override get(ns: string): string[] | undefined {
          read += ns.length;
          return super.get(ns);
        }
      })(ctx.csharpNamespaces);
      expect(buildCallerIndex(local, pairs).size).toBe(0);
      expect(read).toBeLessThan(10 * src.length);
    });
  });

  // The alias was cut into its 100,000 segments again at each of the calls.
  it("C#: a very long alias is not read again at each call", () => {
    const uses = Array.from({ length: 6000 }, (_, i) => `X.T${i}.Go();`).join("\n");
    const src = `using X = ${"A.".repeat(100_000)}Z;\nclass K { void M() {\n${uses}\n} }\n`;
    withRepo({ "a.cs": src, "b.cs": "namespace Q { public class C { public static void Go() {} } }\n" }, (dir) => {
      const local = scanRepo(dir);
      const pairs = importPairsFor(local);
      const started = performance.now();
      buildCallerIndex(local, pairs);
      expect(performance.now() - started).toBeLessThan(2_500);
    });
  });

  describe("C#: two classes of one name", () => {
    const logger = (ns: string, more = ""): string => `namespace ${ns} { public class Logger { public static void WriteLog() {} ${more} } }\n`;
    const src = { "src/A.cs": logger("A"), "test/B.cs": logger("B") };
    const body = (head: string, base: string, ...lines: string[]): string => `${head}\nnamespace App.Tests { class Sub${base} { void Run(dynamic x) {\n${lines.join("\n")}\n} } }\n`;

    it("a name written after its namespace is that one's", () => {
      const lines = ["A.Logger.WriteLog();", "new A.Logger().WriteLog();", "((A.Logger)x).WriteLog();", "global::A.Logger.WriteLog();", "N.Logger.WriteLog();", "N::Logger.WriteLog();"];
      const want = ["3 src/A.cs Logger.WriteLog", "4 src/A.cs .Logger", ...[4, 5, 6, 7, 8].map((n) => `${n} src/A.cs Logger.WriteLog`)];
      expect(calls({ ...src, "test/T.cs": body("using N = A;", "", ...lines) })).toEqual(want);
      expect(calls({ ...src, "test/T.cs": body("using A; using N = A;", "", ...lines) })).toEqual(want);
      // Relative to a namespace around the file, and beside a B.Logger of its own.
      expect(calls({ "src/A.cs": logger("App.Logs"), "test/B.cs": logger("B"), "test/T.cs": body("", "", "Logs.Logger.WriteLog();") })).toEqual(["3 src/A.cs Logger.WriteLog"]);
      expect(calls({ "src/A.cs": logger("A"), "test/T.cs": `namespace B { class T { void Run() {\nA.Logger.WriteLog();\n} } }\n${logger("B").replace("namespace B", "").replace(/^ \{ |\} *\n$/g, "")}` })).toEqual([
        "2 src/A.cs Logger.WriteLog",
      ]);
    });

    it("one of a namespace outside the repo, or that the repo does not show there, is neither", () => {
      const lines = ["Vendor.Logger.WriteLog();", "new Vendor.Logger().WriteLog();", "((Vendor.Logger)x).WriteLog();", "A.Missing.Logger.WriteLog();"];
      expect(calls({ ...src, "test/T.cs": body("using Vendor;\nusing A;", "", ...lines) })).toEqual([]);
      expect(calls({ ...src, "test/T.cs": body("", "", "new Vendor.Logger();", "System.Logger.WriteLog();") })).toEqual([]);
    });

    it("a property that shares a namespace's name is still a value", () => {
      const host = { "src/Host.cs": "namespace App { public class Host { public object A { get; } public object Services { get; } } }\n" };
      // As before: nothing says which Logger the value is, the nearest is inferred.
      expect(calls({ ...src, ...host, "test/T.cs": body("", "", "A.Logger.WriteLog();", "Services.Logger.WriteLog();", "x.A.Logger.WriteLog();", "App.Host.Logger.WriteLog();") })).toEqual([3, 4, 5, 6].map((n) => `${n} test/B.cs Logger.WriteLog`));
    });

    it.each([
      ["an alias", "using Log = A.Logger;", " : Log"],
      ["a qualified name", "", " : A.Logger"],
      ["a qualified name and arguments", "", "(int n) : A.Logger(n)"],
    ])("a class deriving from %s inherits from that one", (_, head, base) => {
      const lines = ["base.WriteLog();", "WriteLog();", "this.WriteLog();", "new Sub().WriteLog();", "Sub.WriteLog();", "sub.WriteLog();"];
      expect(calls({ ...src, "test/T.cs": body(head, base, ...lines) })).toEqual(["6 test/T.cs .Sub", ...[3, 4, 5, 6, 7, 8].map((n) => `${n} src/A.cs Logger.WriteLog`)].sort());
      // From another file, through a class deriving from it.
      const sub = { "src/Sub.cs": body(head, base).replace("class Sub", "public class Sub") };
      expect(calls({ ...src, ...sub, "test/T.cs": "namespace App.Tests { class T : Sub { void Run() {\nWriteLog();\nbase.WriteLog();\n} } }\n" })).toEqual([2, 3].map((n) => `${n} src/A.cs Logger.WriteLog`));
    });

    it("a class deriving from a type outside the repo inherits from neither", () => {
      const lines = ["base.WriteLog();", "WriteLog();", "this.WriteLog();", "Sub.WriteLog();"];
      for (const [head, base] of [["using Log = Vendor.Logger;", " : Log"], ["", " : Vendor.Logger"]] as const)
        expect(calls({ ...src, "test/T.cs": body(head, base, ...lines) })).toEqual([]);
    });

    it("the hierarchy agrees", () => {
      withRepo({ ...src, "test/T.cs": "namespace App.Tests { class S1 : A.Logger {} class S2 : B.Logger {} class S3 : Vendor.Logger {} }\n" }, (dir) => {
        const local = scanRepo(dir);
        const to = Object.fromEntries([...buildTypeHierarchy(local, importPairsFor(local)).values()].map((e) => [e.name, e.extends.map((b) => b.file ?? "?")]));
        expect(to).toMatchObject({ S1: ["src/A.cs"], S2: ["test/B.cs"] });
        expect(to.S3 ?? []).not.toContain("src/A.cs");
        expect(to.S3 ?? []).not.toContain("test/B.cs");
      });
    });

    it("regex tier: a name written after its namespace is that one's", () => {
      const lines = ["A.Logger.WriteLog();", "global::A.Logger.WriteLog();", "new A.Logger();", "x.A.Logger.WriteLog();", "Vendor.Logger.WriteLog();", "Make().A.Logger.WriteLog();"];
      const block = (ns: string): string => `namespace ${ns}\n{\n    public class Logger\n    {\n        public static void WriteLog() { }\n    }\n}\n`;
      const at = regexCalls({ "src/A.cs": block("A"), "test/B.cs": block("B"), "test/T.cs": body("using Vendor;", "", ...lines) });
      expect(at).toEqual(["3 src/A.cs WriteLog", "4 src/A.cs WriteLog", "5 src/A.cs Logger", "6 test/B.cs WriteLog", "8 test/B.cs WriteLog"]);
    });
  });

  it("C#: a type written after its namespace is that type", () => {
    const src = {
      "src/Ext.cs": "namespace App { public static class Ext { public static bool Exists(this Repo r, string s) => true; } }\n",
      "src/Helper.cs": "namespace App.Lib { public static class Helper { public static void Run() {} } }\n",
      "src/Other.cs": "namespace App { public class Other { public void Run() {} } }\n",
    };
    expect(
      calls({
        ...src,
        "test/T.cs": cs("using Vendor.Tools;", 'File.Exists("y");', 'System.IO.File.Exists("x");', "global::Any.Disk.Exists(1);", "Vendor.Disk.Exists(1);", "App.Lib.Helper.Run();", "System.Tools.Outside.Run();"),
      }),
    ).toEqual(["7 src/Helper.cs Helper.Run"]);
  });

  it("C#: base.X() reaches a protected member of a base in another file", () => {
    const src = {
      "src/Page.cs": "namespace App { public class Page { protected virtual void OnInit() {} protected internal virtual void OnLoad() {} private void OnExit() {} } }\n",
      "src/Form.cs": "namespace App { public class Form { protected virtual void OnInit() {} protected virtual void OnExit() {} } }\n",
    };
    const body = "public void Run(dynamic x) {\nbase.OnInit();\nbase.OnLoad();\nbase.OnExit();\nx.OnInit();\n} } }\n";
    expect(calls({ ...src, "test/T.cs": `namespace App.Tests { class T : Page { ${body}` })).toEqual(["2 src/Page.cs Page.OnInit", "3 src/Page.cs Page.OnLoad"]);
    expect(calls({ ...src, "test/T.cs": `namespace App.Tests { class T : Outside { ${body}` })).toEqual([]);
  });

  // No class is recorded for a method there: a name is all there is to go by.
  it("C#, regex tier: a call on a type is inferred by name, as one on a variable", () => {
    expect(
      regexCalls({
        "src/Helper.cs": "namespace App;\npublic static class Helper\n{\n    public static void Run() { }\n    public static void Close(this Repo r) { }\n}\n",
        "src/Repo.cs": "namespace App;\npublic class Repo\n{\n    public void Save() { }\n    private void Hide() { }\n    public class Row { }\n}\n",
        "src/Color.cs": "namespace App;\npublic enum Color { Red }\n",
        "test/T.cs": cs("", "Helper.Run();", "App.Helper.Run();", "x.Repo.Save();", "Repo.Close();", "repo.Save();", "x.Hide();", "Paint.Color();", "Outside.Nothing();", "new App.Repo.Row();").replace("void Run", "void Test"),
      }),
    ).toEqual(["3 src/Helper.cs Run", "4 src/Helper.cs Run", "11 src/Repo.cs Row", "5 src/Repo.cs Save", "6 src/Helper.cs Close", "7 src/Repo.cs Save"].sort());
  });

  it("C#: a type's member is found past its homonym in the same file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-homonym-"));
    try {
      writeFileSync(join(dir, "Asserts.cs"), "namespace App {\npublic class CheckA { public static void Eq() {} }\npublic class CheckB { public static void Eq() {} public static void Eq(int n) {} }\n}\n");
      writeFileSync(join(dir, "T.cs"), cs("", "CheckB.Eq();"));
      const local = scanRepo(dir);
      const calls = buildSymbolGraph(local, importPairsFor(local)).edges.filter((e) => e.kind === "calls");
      expect(calls.map((e) => e.to)).toEqual(["Asserts.cs#CheckB/Eq"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("C#: a using alias is the type it names, here or outside", () => {
    const src = {
      "src/Check.cs": "namespace App.Testing { public class XCheck { public static void Equal() {} } }\n",
      "src/Json.cs": "namespace App { public class Json { public static void Parse() {} public class Node { public static void Read() {} } } }\n",
    };
    expect(calls({ ...src, "test/T.cs": cs("#if XUNIT\nusing Assert = App.Testing.XCheck;\n#endif\nusing N = App.Json.Node;", "Assert.Equal();", "N.Read();") })).toEqual([
      "6 src/Check.cs XCheck.Equal",
      "7 src/Json.cs Node.Read",
    ]);
    expect(calls({ ...src, "test/T.cs": cs("using Json = System.Text.Json.Document;", "Json.Parse();", "new Json();") })).toEqual([]);
    expect(calls({ ...src, "test/T.cs": cs("", "Json.Parse();") })).toEqual(["3 src/Json.cs Json.Parse"]);
  });

  it("Java, Kotlin: List.of is not a method of the repo's one interface with an of", () => {
    expect(
      calls({
        "src/Named.java": "package app;\npublic interface Named { static Named of() { return null; } }\n",
        "test/T.java": "package app;\nclass T {\n  void run() {\n    List.of(1);\n    Named.of();\n  }\n}\n",
      }),
    ).toEqual(["5 src/Named.java Named.of"]);
    expect(
      calls({
        "src/Task.kt": "package app\ninterface Task {\n  fun start()\n}\n",
        "test/T.kt": "package app\nfun run() {\n  Thread { }.start()\n  Thread(1).start()\n}\n",
      }),
    ).toEqual([]);
  });
});

// A callee computed from a key or held by a variable names no declaration:
// each case declares a function that shares the key's or the variable's name.
describe("a computed callee calls nothing the source names", () => {
  const REPOS: Record<string, string> = {
    "a.ts": "export function kind() {}\nexport class C {\n  run(x: any, h: any, kind: string) {\n    this[kind](x);\n    h[kind](x);\n    h?.[kind](x);\n  }\n}\n",
    "a.js": "export function kind() {}\nexport function run(h) {\n  h[kind](1);\n}\n",
    "a.py": "def kind():\n    pass\n\ndef run(h):\n    h[kind](1)\n",
    "A.cs": "class C {\n  void kind() {}\n  void Run(dynamic h) {\n    h[kind]();\n    h?[kind]();\n  }\n}\n",
    "a.php": "<?php\nfunction kind() {}\nclass C {\n  function run($kind) {\n    $kind(1);\n    $this->$kind(1);\n  }\n}\n",
    "a.sh": "kind() {\n  :\n}\nrun() {\n  $kind all\n}\n",
  };
  for (const [rel, src] of Object.entries(REPOS)) {
    it(`records no call and binds no edge in ${rel}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-computed-"));
      try {
        writeFileSync(join(dir, rel), src);
        const local = scanRepo(dir);
        expect(local.files[0]!.symbols.map((s) => s.name)).toContain("kind");
        expect((local.files[0]!.calls ?? []).filter((c) => c.name === "kind")).toEqual([]);
        expect(buildSymbolGraph(local, importPairsFor(local)).edges.filter((e) => e.kind === "calls")).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

// `namespace { … }` gives internal linkage: a homonym in another file is what
// a call from outside means, and with none there is nothing to bind.
describe("a C++ declaration in an unnamed namespace", () => {
  it("is called from its own file, and from one that includes it, only", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-anon-"));
    const files: Record<string, string> = {
      "dump.cc": "namespace {\nclass Reporter {\n public:\n  void Corruption() {}\n};\nvoid helper() {}\n}\nvoid dump() { helper(); }\n",
      "detail.h": "namespace {\nvoid inlined() {}\n}\n",
      "user.cc": '#include "detail.h"\nvoid use(Status s) {\n  s.Corruption();\n  helper();\n  inlined();\n}\n',
    };
    try {
      for (const [rel, src] of Object.entries(files)) writeFileSync(join(dir, rel), src);
      const local = scanRepo(dir);
      const edges = buildSymbolGraph(local, importPairsFor(local))
        .edges.filter((e) => e.kind === "calls")
        .map((e) => `${e.from} -> ${e.to}`)
        .sort();
      expect(edges).toEqual(["dump.cc#dump -> dump.cc#helper", "user.cc#use -> detail.h#inlined"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// PHP writes a method call with its object or its class, so `abort()` is the
// function even inside a class that has a method `abort`.
describe("a bare PHP call reaches functions only", () => {
  const FILES: Record<string, string> = {
    "helpers.php": "<?php\nif (! function_exists('abort')) {\n  function abort($code) {}\n}\n",
    "App.php": "<?php\nclass App {\n  public function abort($c) {}\n  public function lone() {}\n  public function run() { abort(1); }\n  public function own() { $this->abort(1); }\n}\n",
    "Gate.php": "<?php\nclass Gate {\n  public function check() { abort(403); }\n  public function none() { lone(); }\n  public function make() { new App(); }\n}\n",
  };
  it("binds each call to the function, the method or nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-php-bare-"));
    try {
      for (const [rel, src] of Object.entries(FILES)) writeFileSync(join(dir, rel), src);
      const local = scanRepo(dir);
      const edges = buildSymbolGraph(local, importPairsFor(local))
        .edges.filter((e) => e.kind === "calls")
        .map((e) => `${e.from} -> ${e.to}`)
        .sort();
      expect(edges).toEqual([
        "App.php#App/own -> App.php#App/abort",
        "App.php#App/run -> helpers.php#abort",
        "Gate.php#Gate/check -> helpers.php#abort",
        "Gate.php#Gate/make -> App.php#App",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The call edges of a small repo of its own.
function callEdges(files: Record<string, string>): string[] {
  const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-edges-"));
  try {
    for (const [rel, src] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), src);
    }
    const local = scanRepo(dir);
    return buildSymbolGraph(local, importPairsFor(local)).edges.filter((e) => e.kind === "calls").map((e) => `${e.from} -> ${e.to}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a JS/TS call of a name imported as it is", () => {
  const send = "export function send() {}\n";

  it("goes to the file the import names, not to a nearer one that exports the name too", () => {
    expect(
      callEdges({
        "api.ts": send,
        "src/util.ts": send,
        "src/c.ts": 'import { send } from "../api";\nimport * as util from "./util";\nfunction go() { send(); }\nfunction other() { util.send(); }\n',
      }),
    ).toEqual(["src/c.ts#go -> api.ts#send", "src/c.ts#other -> src/util.ts#send"]);
  });

  it("goes nowhere when it comes from a package", () => {
    expect(
      callEdges({
        "util.ts": "export interface Options { resolve(): void }\nexport const x = 1;\n",
        "a.ts": 'import { resolve } from "node:path";\nimport { x } from "./util";\nfunction go() { resolve(x); }\n',
      }),
    ).toEqual([]);
  });

  it("is still found behind a barrel, and where the module named is a stub", () => {
    expect(
      callEdges({
        "lib/send.ts": send,
        "lib/index.ts": 'export * from "./send";\n',
        "a.ts": 'import { send } from "./lib";\nfunction go() { send(); }\n',
        "pkg/index.js": 'module.exports = require("./dist/x.js");\n',
        "pkg/impl.js": "export function run() {}\n",
        "b.js": 'import { run } from "./pkg/index.js";\nimport "./pkg/impl.js";\nfunction go() { run(); }\n',
      }),
    ).toEqual(["a.ts#go -> lib/send.ts#send", "b.js#go -> pkg/impl.js#run"]);
  });
});

describe("a declaration nested in a function", () => {

  it("is called from inside that function only", () => {
    expect(
      callEdges({
        "a.ts": "export function foo() {}\n",
        "b.ts": "import { foo } from './a';\nfunction first() {\n  function foo() {}\n  foo();\n}\nfunction second() {\n  foo();\n}\n",
      }),
    ).toEqual(["b.ts#first -> b.ts#first/foo", "b.ts#second -> a.ts#foo"]);
    expect(
      callEdges({
        "a.py": "def foo():\n    pass\n",
        "b.py": "from a import foo\n\ndef first():\n    def foo():\n        pass\n    foo()\n\ndef second():\n    foo()\n",
      }),
    ).toEqual(["b.py#first -> b.py#first/foo", "b.py#second -> a.py#foo"]);
  });

  it("hides the file's own declaration of that name inside that function", () => {
    expect(callEdges({ "a.ts": "function foo() {}\nfunction first() {\n  const foo = () => {};\n  foo();\n}\nfunction second() {\n  foo();\n}\n" })).toEqual([
      "a.ts#first -> a.ts#first/foo",
      "a.ts#second -> a.ts#foo",
    ]);
  });
});

// A callee was recorded only when it was an ASCII word, so a declaration named
// any other way had no callers at all.
describe("a call keeps any name a declaration may have", () => {
  const REPOS: Record<string, [string, string[]]> = {
    "a.rb": [
      "class A\n  def valid?; end\n  def save!; end\n  def go\n    self.valid?\n    save!(1)\n  end\nend\n",
      ["a.rb#A/go -> a.rb#A/save!", "a.rb#A/go -> a.rb#A/valid?"],
    ],
    "a.ts": [
      "export function $fetch() {}\nexport function get$() {}\nexport function wörld() {}\nclass P {\n  #own() {}\n  go() { this.#own(); $fetch(); get$(); wörld(); }\n}\n",
      ["a.ts#P/go -> a.ts#$fetch", "a.ts#P/go -> a.ts#P/#own", "a.ts#P/go -> a.ts#get$", "a.ts#P/go -> a.ts#wörld"],
    ],
    "a.py": ["def café(): pass\ndef go():\n    café()\n", ["a.py#go -> a.py#café"]],
    "a.rs": ["fn r#type() {}\nfn go() { r#type(); }\n", ["a.rs#go -> a.rs#r#type"]],
    "a.sh": ["my-fn() { :; }\ngo() {\n  my-fn 1\n}\n", ["a.sh#go -> a.sh#my-fn"]],
  };
  for (const [rel, [src, expected]] of Object.entries(REPOS)) {
    it(`binds the calls in ${rel}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-names-"));
      try {
        writeFileSync(join(dir, rel), src);
        const local = scanRepo(dir);
        const edges = buildSymbolGraph(local, importPairsFor(local))
          .edges.filter((e) => e.kind === "calls")
          .map((e) => `${e.from} -> ${e.to}`)
          .sort();
        expect(edges).toEqual(expected);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("leaves out what names no declaration: jQuery's $, a shell path", () => {
    const names = (rel: string, src: string) => extractCode(rel, rel.slice(rel.lastIndexOf(".")), src).calls?.map((c) => c.name) ?? [];
    expect(names("a.js", "$('a'); _('b'); f();\n")).toEqual(["f"]);
    expect(names("a.sh", "./run.sh 1\n[ -f x ]\n/bin/ls\nf\n")).toEqual(["f"]);
  });
});

// A class local to a method is not reached from another file: not by its name,
// and its methods not by theirs.
it("a Java class local to a method has callers in its file only", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-local-"));
  try {
    const local = "package p;\nclass A {\n  int f() {\n    class L {\n      int solo() { return 1; }\n    }\n    return new L().solo();\n  }\n}\n";
    writeFileSync(join(dir, "A.java"), local);
    writeFileSync(join(dir, "B.java"), "package p;\nclass B {\n  int g(Object x) {\n    return x.solo();\n  }\n}\n");
    const scan = scanRepo(dir);
    const callers = buildCallerIndex(scan, importPairsFor(scan));
    expect(callers.get("L")?.callers).toEqual([{ file: "A.java", line: 7 }]);
    expect(callers.get("solo")?.callers).toEqual([{ file: "A.java", line: 7 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `normalize` alone is a method call unless a variable has that name, and the
// grammar reads an identifier: a helper called that way had no caller at all.
describe("a bare Ruby name is a call when no variable has it", () => {
  const sites = (src: string) => extractCode("a.rb", ".rb", src).calls?.filter((c) => c.name === "hit").map((c) => [c.line, c.receiver]) ?? [];
  const lines = (body: string) => sites(`class A\n  attr_reader :other\n  def hit; end\n${body}\nend\n`).map(([line]) => line);

  it("binds it to the method", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-bare-"));
    try {
      writeFileSync(join(dir, "a.rb"), "class A\n  def normalize; end\n  def go\n    normalize\n    save if normalize\n  end\nend\n");
      const local = scanRepo(dir);
      expect(buildCallerIndex(local, importPairsFor(local)).get("normalize")?.callers).toEqual([
        { file: "a.rb", line: 4 },
        { file: "a.rb", line: 5 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wherever an expression is", () => {
    expect(lines("def a\nhit\nx = hit\nhit.b\n[1].each { |i| hit }\n\"#{hit}\"\nf(k: hit)\nreturn hit if x\nend")).toEqual([5, 6, 7, 8, 9, 10, 11]);
    expect(lines("def a(x = hit)\nend\ndef b = hit")).toEqual([4, 6]);
  });

  it("not where a variable has the name", () => {
    for (const body of [
      "def a(hit)\nhit\nend",
      "def a(hit = 1, *b)\nhit\nend",
      "def a(hit:)\nhit\nend",
      "def a(*hit)\nhit\nend",
      "def a(&hit)\nhit\nend",
      "def a\nhit = 1\nhit\nend",
      "def a\nhit ||= 1\nhit\nend",
      "def a\nb, (hit, *c) = 1\nhit\nend",
      "def a\nb.each { |hit| hit }\nend",
      "def a\nb.each { |(c, hit)| hit }\nend",
      "def a\n->(hit) { hit }\nend",
      "def a\nfor hit in b do hit end\nend",
      "def a\nb\nrescue E => hit\nhit\nend",
      "def a\ncase b\nin {hit:} then hit\nend\nend",
      "def a\ncase b\nin [hit, *] then hit\nend\nend",
      "def a\nb => hit\nhit\nend",
      "def a\n/(?<hit>x)/ =~ b\nhit\nend",
      "alias other hit",
      "undef hit",
    ])
      expect(lines(body), body).toEqual([]);
  });

  it("a variable of one method is none of the next", () => {
    expect(lines("def a\nhit = 1\nhit\nend\ndef b\nhit\nend")).toEqual([9]);
  });

  it("on the class around it, and what that takes from the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-bare-class-"));
    try {
      const src = [
        "module M", "  def shared; end", "end", // 1-3
        "class A", "  def hit; end", "  def valid?; end", "end", // 4-7
        "class B", "  include M", "  def hit; end", "  def valid?; end", // 8-11
        "  def go", "    hit", "    valid?", "    shared", "  end", "end", // 12-17
        "class C", "  def go", "    hit", "    shared", "  end", "end", "", // 18-23
      ];
      writeFileSync(join(dir, "a.rb"), src.join("\n"));
      const local = scanRepo(dir);
      const edges = buildSymbolGraph(local, importPairsFor(local))
        .edges.filter((e) => e.kind === "calls")
        .map((e) => `${e.from} -> ${e.to}`)
        .sort();
      expect(edges).toEqual(["a.rb#B/go -> a.rb#B/hit", "a.rb#B/go -> a.rb#B/valid?", "a.rb#B/go -> a.rb#M/shared"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a name the file does not declare may be anyone's: left out", () => {
    expect(extractCode("a.rb", ".rb", "describe A do\n  let(:user) { 1 }\n  it { user }\nend\n").calls?.map((c) => c.name)).not.toContain("user");
  });
});

// `list.include?(x)` is Array's. Ruby's own names reach a method of the repo
// only through a receiver that names its class.
describe("a Ruby call to a name the core classes answer to", () => {
  it("binds where the receiver says whose it is, and nowhere else", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-call-binding-ruby-core-"));
    const files: Record<string, string> = {
      "magic_comment.rb": "class MagicComment\n  def any?; end\n  def self.exist?(x); end\n  def valid?; end\n  def go; self.any?; end\nend\n",
      "sub.rb": "class Sub < MagicComment\n  def sub_go; self.any?; end\nend\n",
      "main.rb": [
        "def lists(list, x) = list.any?",
        "def bare(x) = any?(x)",
        "def named(magic_comment) = magic_comment.any?",
        "def ivar = @magic_comment.any?",
        "def built = MagicComment.new.any?",
        "def type(x) = MagicComment.exist?(x)",
        "def core(x) = File.exist?(x)",
        "def own(x) = x.valid?",
        "",
      ].join("\n"),
    };
    try {
      for (const [rel, src] of Object.entries(files)) writeFileSync(join(dir, rel), src);
      const local = scanRepo(dir);
      const edges = buildSymbolGraph(local, importPairsFor(local))
        .edges.filter((e) => e.kind === "calls" && /[?!]$/.test(e.to))
        .map((e) => `${e.from} -> ${e.to.slice(e.to.indexOf("#") + 1)}`)
        .sort();
      expect(edges).toEqual([
        "magic_comment.rb#MagicComment/go -> MagicComment/any?",
        "main.rb#built -> MagicComment/any?",
        "main.rb#ivar -> MagicComment/any?",
        "main.rb#named -> MagicComment/any?",
        "main.rb#own -> MagicComment/valid?",
        "main.rb#type -> MagicComment/exist?",
        "sub.rb#Sub/sub_go -> MagicComment/any?",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
