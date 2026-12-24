// A name imported from outside the repo is that one, whatever declaration of
// the repo has the same name. A RENAMED import was already read so; the plain
// form bound every `impl std::fmt::Write` of tokio to its own io/uring/write.rs.
import { beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIndexArtifacts } from "../src/pipeline.js";
import { allGrammarKeys, ensureGrammars } from "../src/ast/loader.js";

beforeAll(() => ensureGrammars(allGrammarKeys()));

// Edges between code files other than imports, whose resolution is not at stake.
function edges(files: Record<string, string>): string[] {
  const root = mkdtempSync(join(tmpdir(), "ci-outside-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return buildIndexArtifacts(root).graph.fileEdges.filter((e) => e.kind !== "import").map((e) => `${e.from} -${e.kind}-> ${e.to}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const cargo = '[package]\nname = "k"\nedition = "2021"\n';
const rustB = "pub struct FileStore;\nimpl FileStore { pub fn open(x: i32) {} }\npub trait Shown { fn shown_as(&self); }\npub fn leak_it() {}\n";
const pyB = "class PathLike:\n    def cwd(self): pass\n\ndef go_there(): pass\n";
const javaB = "package q;\npublic class BaseType { public static void make() {} }\n";
const phpB = "<?php\nnamespace App\\X;\nclass CommandBus { static function make() {} }\n";

describe("a name imported from outside the repo", () => {
  it.each<[string, Record<string, string>]>([
    ["Rust", {
      "Cargo.toml": cargo,
      "src/lib.rs": "mod a;\nmod b;\n",
      "src/a.rs": "use std::fs::FileStore;\nuse std::mem::{leak_it, Shown};\npub struct A;\nimpl Shown for A {}\npub fn f() { FileStore::open(1); leak_it(); }\n",
      "src/b.rs": rustB,
    }],
    ["Python", {
      "a.py": "from pathlib import PathLike\nfrom os import go_there\n\nclass A(PathLike):\n    pass\n\ndef f(p: PathLike):\n    PathLike.cwd(1)\n    PathLike(1)\n    go_there()\n    p.cwd()\n",
      "lib/b.py": pyB,
    }],
    ["Java", {
      "src/p/A.java": "package p;\nimport org.x.BaseType;\npublic class A extends BaseType { void f() { BaseType.make(); new BaseType(); } }\n",
      "src/q/BaseType.java": javaB,
    }],
    ["Scala", {
      "src/A.scala": "package p\nimport org.x.BaseType\nclass A extends BaseType { def f() = { BaseType.make() } }\n",
      "src/B.scala": "package q\nobject BaseType { def make() = 1 }\n",
    }],
    ["PHP", {
      "composer.json": '{"autoload":{"psr-4":{"App\\\\":"src/"}}}',
      "src/A.php": "<?php\nnamespace App;\nuse Symfony\\Console\\CommandBus;\nclass A extends CommandBus { function f() { CommandBus::make(); new CommandBus(); } }\n",
      "src/X/CommandBus.php": phpB,
    }],
    ["TypeScript", {
      "src/a.tsx": 'import { ComponentBase } from "react";\nexport class A extends ComponentBase {}\n',
      "src/b.ts": "export class ComponentBase {}\n",
    }],
  ])("%s: binds nothing of the repo", (_lang, files) => {
    expect(edges(files)).toEqual([]);
  });
});

describe("a Python name from the standard library", () => {
  const files = {
    "pkg/__init__.py": "",
    "pkg/filters.py": "def date(v): pass\n",
    "pkg/fields/__init__.py": "",
    "pkg/fields/datetime.py": "x = 1\n",
    "tests/test_it.py": "from datetime import date\nfrom pkg.filters import other\n\ndef run():\n    date(1)\n",
  };
  it("is not the repo's because a module of the repo has the library's name", () => {
    expect(edges(files)).toEqual([]);
  });
  it("is the repo's where that module is beside the script", () => {
    expect(edges({ ...files, "tests/datetime.py": "from pkg.filters import date\n" })).toContain("tests/test_it.py -call-> pkg/filters.py");
  });
});

describe("a name that may still be the repo's", () => {
  it("Rust: imported from the crate too, or from a module of the file", () => {
    expect(
      edges({
        "Cargo.toml": cargo,
        "src/lib.rs": "mod a;\nmod b;\nmod c;\n",
        "src/a.rs": "#[cfg(not(loom))]\nuse std::fs::FileStore;\n#[cfg(loom)]\nuse crate::b::FileStore;\npub fn f() { FileStore::open(1); }\n",
        "src/b.rs": rustB,
        "src/c.rs": "mod inner { pub use crate::b::*; }\nuse inner::FileStore;\npub fn g() { FileStore::open(1); }\n",
      }),
    ).toEqual(["src/a.rs -call-> src/b.rs", "src/c.rs -call-> src/b.rs"]);
  });

  it("Python: imported from a script's sibling, or with a fallback in the repo", () => {
    expect(
      edges({
        "tools/run.py": "from helper import go_there\n\ngo_there()\n",
        "tools/helper.py": pyB,
        "pkg/__init__.py": "",
        "pkg/compat.py": "class SpeedyJson:\n    def load_it(self): pass\n",
        "pkg/m.py": "try:\n    from speedups import SpeedyJson\nexcept ImportError:\n    from .compat import SpeedyJson\n\nclass M(SpeedyJson):\n    pass\n",
      }),
    ).toEqual(["pkg/m.py -extends-> pkg/compat.py", "tools/run.py -call-> tools/helper.py"]);
  });

  it("TypeScript: from a workspace package whose entry the resolver could not map", () => {
    expect(
      edges({
        "package.json": '{"private":true,"workspaces":["packages/*"]}',
        "packages/run/package.json": '{"name":"run","exports":{"./deep":"./dist/node/deep.js"}}',
        "packages/run/src/deep/entry.ts": "export class RunnerBase {}\n",
        "packages/app/package.json": '{"name":"app"}',
        "packages/app/a.ts": 'import { RunnerBase } from "run/deep";\nexport class A extends RunnerBase {}\n',
      }),
    ).toEqual(["packages/app/a.ts -extends-> packages/run/src/deep/entry.ts"]);
  });

  it("Java: from a package of the repo the resolver could not place", () => {
    expect(
      edges({
        "src/p/A.java": "package p;\nimport q.gen.BaseType;\npublic class A extends BaseType {}\n",
        "src/q/BaseType.java": javaB,
      }),
    ).toContain("src/p/A.java -extends-> src/q/BaseType.java");
  });
});
