import { beforeAll, describe, expect, it } from "vitest";
import { allGrammarKeys, ensureGrammars, grammarReady } from "../src/ast/loader.js";
import { extractAst } from "../src/ast/extract.js";

// The walk descends only through node types a spec lists as containers, so a
// declaration under an unlisted statement did not exist. Each source declares
// `hit` below one such statement.
const HIT: Record<string, string[]> = {
  ".php": [
    "<?php\nif (! function_exists('hit')) {\n  function hit() {}\n}\n",
    "<?php\nif ($a) {} elseif ($b) { function hit() {} }\n",
    "<?php\nif ($a) {} else { function hit() {} }\n",
    "<?php\nif ($a): function hit() {} endif;\n",
    "<?php\nforeach ($a as $b) { function hit() {} }\n",
    "<?php\ntry { function hit() {} } catch (E $e) {}\n",
    "<?php\nswitch ($a) { case 1: function hit() {} }\n",
    "<?php\nnamespace Foo { function hit() {} }\n",
    "<?php\nnamespace { function hit() {} }\n",
    "<?php\nfunction outer() { function hit() {} }\n",
  ],
  ".rb": [
    "if x\n  def hit; end\nend\n",
    "class A\n  unless x\n    def hit; end\n  end\nend\n",
    "if x\nelsif y\n  def hit; end\nend\n",
    "begin\n  require 'x'\nrescue LoadError\n  def hit; end\nend\n",
    "case x\nwhen 1\n  def hit; end\nend\n",
    "module M\n  included do\n    def hit; end\n  end\nend\n",
  ],
  ".lua": [
    "if x then function hit() end end\n",
    "if x then elseif y then function hit() end end\n",
    "if x then else function hit() end end\n",
    "for i = 1, 2 do local function hit() end end\n",
    "while x do local function hit() end end\n",
    "do local function hit() end end\n",
    "local function outer() local function hit() end end\n",
  ],
  ".sh": [
    "if a; then :; elif b; then hit() { :; }; fi\n",
    "if a; then :; else\n  hit() { :; }\nfi\n",
    "case $x in a) hit() { :; } ;; esac\n",
    "have x || hit() { :; }\n",
  ],
  ".c": ["#ifdef X\n#else\nvoid hit(void) {}\n#endif\n", "#if X\n#elif Y\nvoid hit(void) {}\n#endif\n"],
  ".cpp": ["namespace { void hit() {} }\n", "namespace n { namespace { void hit() {} } }\n", "#ifdef X\n#else\nvoid hit() {}\n#endif\n"],
  ".py": ["for i in x:\n    def hit(): pass\n", "while x:\n    def hit(): pass\n"],
  ".java": [
    "class A { int f() { class hit {} return 1; } }\n",
    "class A { int f() { record hit(int x) {} return 1; } }\n",
    "class A { A() { enum hit { ONE } } }\n",
    "class A { int f() { { interface hit { int z(); } } return 1; } }\n",
    "class A { int f() { class L { int hit() { return 1; } } return 1; } }\n",
  ],
  // C# has no local types, but it has local functions.
  ".cs": ["class A { int F() { int hit(int a) { return a; } return hit(1); } }\n", "int hit(int a) { return a; }\nhit(1);\n"],
  ".scala": [
    "object C {\n  def f() = {\n    class hit\n    1\n  }\n}\n",
    "object C {\n  def f() = {\n    case class hit(x: Int)\n    1\n  }\n}\n",
    "object C {\n  def f() = {\n    object hit { def z = 1 }\n    1\n  }\n}\n",
    "object C {\n  def f() = {\n    trait L { def hit = 1 }\n    1\n  }\n}\n",
    "object C:\n  def f() =\n    class hit\n    1\n",
  ],
};

const extract = (ext: string, src: string) => extractAst("x" + ext, ext, src)!;

// The C# grammar can give up on a class for one line it does not know: what it
// did read is listed under an ERROR node.
describe("a C# file the grammar cannot fully parse", () => {
  it("keeps the methods it did read", async () => {
    await ensureGrammars([...allGrammarKeys()]);
    const src =
      "namespace App;\n\npublic class Svc(int n)\n{\n    public void One() { }\n\n    public void Two()\n    {\n" +
      "        var q = from a in xs select new { a, b = @@ };\n        if (x) {\n    }\n\n    public void Three() { }\n}\n";
    expect(extractAst("a.cs", ".cs", src)?.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(["One", "Two"]));
  });
});

describe("a declaration inside a statement is indexed", () => {
  beforeAll(() => ensureGrammars(allGrammarKeys()));

  for (const [ext, sources] of Object.entries(HIT)) {
    for (const src of sources) {
      it(`${ext}: ${JSON.stringify(src)}`, () => {
        expect(extract(ext, src).symbols.filter((s) => s.name === "hit")).toHaveLength(1);
      });
    }
  }

  // Pull-only grammar: absent from a plain checkout.
  it("Elixir: the else branch", (t) => {
    if (!grammarReady("elixir")) return t.skip();
    const src = "defmodule M do\n  if x do\n    def z, do: 1\n  else\n    def hit, do: 1\n  end\nend\n";
    expect(extract(".ex", src).symbols.map((s) => s.name)).toContain("hit");
  });

  it("a loop's working variable is no constant", () => {
    expect(extract(".py", "for i in x:\n    tmp = i\nwhile y:\n    last = 1\nKEPT = 2\n").symbols.map((s) => s.name)).toEqual(["KEPT"]);
    expect(extract(".py", "class A:\n    for i in x:\n        tmp = i\n    kept = 2\n").symbols.map((s) => s.name)).toEqual(["A", "kept"]);
    expect(extract(".sh", "for i in 1 2; do export LAST=$i; done\n").symbols).toEqual([]);
  });

  it("a local stays a local", () => {
    expect(extract(".cpp", "void f() {\n#ifdef X\n#else\n  int hit = 1;\n#endif\n}\n").symbols.map((s) => s.name)).toEqual(["f"]);
    expect(extract(".rb", "def f\n  if x\n    HIT = 1\n  end\nend\n").symbols.map((s) => s.name)).toEqual(["f"]);
    expect(extract(".java", "class A { int f() { int hit = 1; class L { int g() { int hit = 2; return hit; } } return 1; } }\n").symbols.map((s) => s.name)).toEqual(["A", "f", "L", "g"]);
    expect(extract(".cs", "class A { int F() { int hit = 1; const int b = 2; return hit; } }\n").symbols.map((s) => s.name)).toEqual(["A", "F"]);
    expect(extract(".scala", "object C {\n  val x = {\n    val hit = 1\n    hit\n  }\n  def f() = {\n    val hit = 2\n    hit\n  }\n}\n").symbols.map((s) => s.name)).toEqual(["C", "x", "f"]);
  });

  const shown = (ext: string, src: string) =>
    extract(ext, src).symbols.map((s) => `${s.parent ? `${s.parent}.` : ""}${s.name}${s.exported ? "" : " (private)"}`);

  it("a type or a function local to a method is not public, and names its owner", () => {
    expect(shown(".java", "public class A { public int f() { class L { public int g() { return 1; } } return 1; } }\n")).toEqual([
      "A",
      "A.f",
      "f.L (private)",
      "L.g (private)",
    ]);
    expect(shown(".cs", "public class A { public int F() { int g() { return 1; } return g(); } }\n")).toEqual(["A", "A.F", "F.g (private)"]);
    expect(shown(".scala", "object C {\n  def f() = {\n    class L { def g = 1 }\n    1\n  }\n}\n")).toEqual([
      "C",
      "C.f",
      "f.L (private)",
      "L.g (private)",
    ]);
  });

  it("a Ruby class factory keeps the methods beside a call in its block", () => {
    for (const open of ["Struct.new(:x) do", "Class.new(Base) do"])
      expect(shown(".rb", `Point = ${open}\n  include Comparable\n  attr_reader :y\n  def norm; end\n  if x\n    def alt; end\n  end\nend\n`)).toEqual([
        "Point",
        "Point.y",
        "Point.norm",
        "Point.alt",
      ]);
  });

  it("nothing in an unnamed C++ namespace is visible to another file, at any depth", () => {
    expect(shown(".cpp", "namespace {\nvoid f() {}\nclass K {\n public:\n  void g();\n};\nnamespace n { void h() {} }\n}\nnamespace m { void i() {} }\n")).toEqual([
      "f (private)",
      "K (private)",
      "K.g (private)",
      "n (private)",
      "n.h (private)",
      "m",
      "m.i",
    ]);
  });

  it("a Lua function defined in a block for an outer local is that local", () => {
    expect(shown(".lua", "local decode\ndo\n  function decode() end\n  function M.decode() end\n  function other() end\nend\n")).toEqual([
      "decode (private)",
      "M.decode",
      "other",
    ]);
    expect(shown(".lua", "local a, b\nif x then\n  b = function() end\nend\n")).toEqual(["b (private)"]);
    // Beside its `local`, it stays what the module most often returns.
    expect(shown(".lua", "local sort = function() end\nreturn sort\n")).toEqual(["sort"]);
  });

  it("PHP's two namespace forms name their declarations alike", () => {
    const seen = (src: string) => extract(".php", src).symbols.map((s) => [s.name, s.parent, s.exported]);
    const body = "function f() {}\nclass C { function m() {} }\n";
    expect(seen(`<?php\nnamespace A\\B {\n${body}}\n`)).toEqual(seen(`<?php\nnamespace A\\B;\n${body}`));
  });

  it("a Ruby block opens its own visibility section, a branch does not", () => {
    const src = "module M\n  private\n  class_methods do\n    def open; end\n  end\n  if x\n    def shut; end\n  end\nend\n";
    const seen = Object.fromEntries(extract(".rb", src).symbols.map((s) => [s.name, s.exported]));
    expect(seen).toMatchObject({ open: true, shut: false });
  });

  it("a Ruby include belongs to the type around it, never to a method", () => {
    const rels = (src: string) => extract(".rb", src).relations.map((r) => `${r.from} ${r.kind} ${r.to}`);
    expect(rels("class A\n  if x\n    include Foo\n  end\nend\n")).toEqual(["A implements Foo"]);
    expect(rels("module M\n  def self.register(ext)\n    include Foo\n    list.each { |e| include e }\n  end\nend\n")).toEqual([]);
  });

  it("a Ruby class extends no call's result", () => {
    const rels = (src: string) => extract(".rb", src).relations.map((r) => r.to);
    expect(rels("class P < Struct.new(:x)\nend\n")).toEqual([]);
    expect(rels("class P < Net::Base\nend\n")).toEqual(["Base"]);
  });
});
