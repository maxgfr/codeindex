import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { scanRepo } from "../src/scan.js";
import {
  buildResolveContext,
  resolveDocLink,
  resolveImport,
  type ResolveContext,
} from "../src/resolve.js";

const REPO = fileURLToPath(new URL("./fixtures/mini-repo", import.meta.url));

function ctx(): ResolveContext {
  return buildResolveContext(scanRepo(REPO));
}

// Write {relpath: content} into a fresh temp repo and build its resolve context
// — for cases the pinned mini-repo fixture must not grow (compat.test.ts pins
// its output bytes).
function scratchCtx(files: Record<string, string>): ResolveContext {
  const root = mkdtempSync(join(tmpdir(), "ci-resolve-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return buildResolveContext(scanRepo(root));
}

describe("resolveDocLink", () => {
  const c = ctx();
  it("resolves a relative markdown link to a real file", () => {
    expect(resolveDocLink("README.md", "docs/guide.md", c)).toEqual({
      kind: "resolved",
      target: "docs/guide.md",
    });
  });
  it("resolves a parent-relative link", () => {
    expect(resolveDocLink("docs/guide.md", "../README.md", c)).toEqual({
      kind: "resolved",
      target: "README.md",
    });
  });
  it("flags a broken link as dangling, without throwing", () => {
    expect(resolveDocLink("docs/guide.md", "./missing.md", c)).toEqual({
      kind: "dangling",
      reason: "missing-target",
    });
  });
  it("treats URLs and pure anchors as external (no edge)", () => {
    expect(resolveDocLink("README.md", "https://example.com", c).kind).toBe("external");
    expect(resolveDocLink("README.md", "#section", c).kind).toBe("external");
  });
});

describe("resolveImport — JS/TS", () => {
  const c = ctx();
  it("resolves a relative .js specifier to its .ts source", () => {
    expect(resolveImport("src/client.ts", ".ts", "./util.js", c)).toEqual({
      kind: "resolved",
      target: "src/util.ts",
    });
  });
  it("resolves a tsconfig path alias", () => {
    expect(resolveImport("src/client.ts", ".ts", "@/helpers", c)).toEqual({
      kind: "resolved",
      target: "src/helpers.ts",
    });
  });
  it("treats a bare third-party specifier as external", () => {
    expect(resolveImport("src/client.ts", ".ts", "react", c).kind).toBe("external");
  });
  it("flags a missing relative import as dangling", () => {
    expect(resolveImport("src/client.ts", ".ts", "./nope.js", c)).toEqual({
      kind: "dangling",
      reason: "missing-module",
    });
  });
  it("treats an asset import (.svg) as external, never dangling", () => {
    expect(resolveImport("src/client.ts", ".ts", "../logo.svg", c).kind).toBe("external");
    expect(resolveImport("src/client.ts", ".ts", "./icon.png", c).kind).toBe("external");
  });
});

describe("resolveDocLink — directories", () => {
  const c = ctx();
  it("treats a link to a real directory (no README) as external, not dangling", () => {
    expect(resolveDocLink("README.md", "gopkg", c).kind).toBe("external");
    expect(resolveDocLink("README.md", "./gopkg/sub", c).kind).toBe("external");
  });
});

describe("resolveImport — Python", () => {
  const c = ctx();
  it("resolves a relative import", () => {
    expect(resolveImport("pkg/core.py", ".py", ".util", c)).toEqual({
      kind: "resolved",
      target: "pkg/util.py",
    });
  });
  it("resolves a same-package absolute import", () => {
    expect(resolveImport("pkg/core.py", ".py", "pkg.util", c)).toEqual({
      kind: "resolved",
      target: "pkg/util.py",
    });
  });
  it("treats an unknown absolute import as external (likely third-party)", () => {
    expect(resolveImport("pkg/core.py", ".py", "requests", c).kind).toBe("external");
  });
});

describe("resolveImport — SFC/HTML candidates", () => {
  it("resolves an extensionless relative import to a .vue file", () => {
    const c = scratchCtx({
      "src/main.ts": 'import Widget from "./Widget";',
      "src/Widget.vue": "<template><div /></template>",
    });
    expect(resolveImport("src/main.ts", ".ts", "./Widget", c)).toEqual({
      kind: "resolved",
      target: "src/Widget.vue",
    });
  });
  it("resolves a tsconfig path alias to a .svelte target", () => {
    const c = scratchCtx({
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
      "src/main.ts": 'import App from "@/App";',
      "src/App.svelte": "<h1>hi</h1>",
    });
    expect(resolveImport("src/main.ts", ".ts", "@/App", c)).toEqual({
      kind: "resolved",
      target: "src/App.svelte",
    });
  });
  it("keeps JS-family candidates ahead of SFC ones (.ts wins over .vue)", () => {
    const c = scratchCtx({
      "src/main.ts": 'import x from "./x";',
      "src/x.ts": "export default 1;",
      "src/x.vue": "<template />",
    });
    expect(resolveImport("src/main.ts", ".ts", "./x", c)).toEqual({
      kind: "resolved",
      target: "src/x.ts",
    });
  });
  it("keeps the deliberate .ts-before-.tsx order", () => {
    const c = scratchCtx({
      "src/main.ts": 'import y from "./y";',
      "src/y.ts": "export default 1;",
      "src/y.tsx": "export default 2;",
    });
    expect(resolveImport("src/main.ts", ".ts", "./y", c)).toEqual({
      kind: "resolved",
      target: "src/y.ts",
    });
  });
});

describe("resolveImport — SFC/HTML importers", () => {
  it("a .vue importer resolves a relative .ts import through the JS path", () => {
    const c = scratchCtx({
      "src/App.vue": '<script>import { u } from "./util";</script>',
      "src/util.ts": "export const u = 1;",
    });
    expect(resolveImport("src/App.vue", ".vue", "./util", c)).toEqual({
      kind: "resolved",
      target: "src/util.ts",
    });
  });
  it("a .svelte importer resolves a tsconfig alias", () => {
    const c = scratchCtx({
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
      "src/Page.svelte": '<script>import { h } from "@/helpers";</script>',
      "src/helpers.ts": "export const h = 1;",
    });
    expect(resolveImport("src/Page.svelte", ".svelte", "@/helpers", c)).toEqual({
      kind: "resolved",
      target: "src/helpers.ts",
    });
  });
  it("an .html importer resolves a relative script import, and dangles a missing one", () => {
    const c = scratchCtx({
      "index.html": '<script type="module" src="./app.js"></script>',
      "app.ts": "export {};",
    });
    expect(resolveImport("index.html", ".html", "./app.js", c)).toEqual({
      kind: "resolved",
      target: "app.ts",
    });
    expect(resolveImport("index.html", ".html", "./nope.js", c)).toEqual({
      kind: "dangling",
      reason: "missing-module",
    });
  });
  it("a .vue importer keeps bare third-party specifiers external", () => {
    const c = scratchCtx({ "src/App.vue": '<script>import { ref } from "vue";</script>' });
    expect(resolveImport("src/App.vue", ".vue", "vue", c).kind).toBe("external");
  });
});

describe("tsconfig extends — bare in-repo target", () => {
  it("resolves extends \"base.json\" (no ./ prefix) against the config's dir, aliases included", () => {
    const c = scratchCtx({
      "web/base.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@w/*": ["src/*"] } } }',
      "web/tsconfig.json": '{ "extends": "base.json" }',
      "web/src/lib.ts": "export const l = 1;",
      "web/main.ts": 'import { l } from "@w/lib";',
    });
    expect(resolveImport("web/main.ts", ".ts", "@w/lib", c)).toEqual({
      kind: "resolved",
      target: "web/src/lib.ts",
    });
    expect(c.warnings).toEqual([]);
  });
  it("still treats a package extends (@tsconfig/node18) as external — no warning, own paths kept", () => {
    const c = scratchCtx({
      "tsconfig.json":
        '{ "extends": "@tsconfig/node18/tsconfig.json", "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
      "src/thing.ts": "export const t = 1;",
      "src/main.ts": 'import { t } from "@/thing";',
    });
    expect(resolveImport("src/main.ts", ".ts", "@/thing", c)).toEqual({
      kind: "resolved",
      target: "src/thing.ts",
    });
    expect(c.warnings).toEqual([]);
  });
});

describe("resolveImport — Go", () => {
  const c = ctx();
  it("resolves an intra-module import to a representative file", () => {
    expect(resolveImport("gopkg/main.go", ".go", "example.com/mini/gopkg/sub", c)).toEqual({
      kind: "resolved",
      target: "gopkg/sub/sub.go",
    });
  });
  it("treats a stdlib import as external", () => {
    expect(resolveImport("gopkg/main.go", ".go", "fmt", c).kind).toBe("external");
  });
});

describe("resolveImport — Python import roots", () => {
  // src layout, a module named like a stdlib one inside the package, and a
  // 4-line test fixture that happens to be called flask.py (flask's own tree).
  const c = scratchCtx({
    "pyproject.toml": "[project]\nname = \"flask\"\n",
    "src/flask/__init__.py": "from .app import Flask\n",
    "src/flask/app.py": "import typing as t\nfrom .typing import RouteCallable\n",
    "src/flask/typing.py": "RouteCallable = object\n",
    "src/flask/json/__init__.py": "import json\n",
    "tests/test_basic.py": "import flask\nimport cliapp\n",
    "tests/test_apps/cliapp/__init__.py": "",
    "tests/test_apps/cliapp/inner1/__init__.py": "",
    "tests/test_apps/cliapp/inner1/inner2/__init__.py": "",
    "tests/test_apps/cliapp/inner1/inner2/flask.py": "app = None\n",
  });
  it("uses the dirs holding top-level packages as roots, never a package dir itself", () => {
    expect(c.pyRoots).toEqual(["", "src", "tests/test_apps"]);
  });
  it("resolves `import flask` to the src-layout package, not a same-named test fixture", () => {
    expect(resolveImport("tests/test_basic.py", ".py", "flask", c)).toEqual({
      kind: "resolved",
      target: "src/flask/__init__.py",
    });
    expect(resolveImport("src/flask/app.py", ".py", "flask.json", c)).toEqual({
      kind: "resolved",
      target: "src/flask/json/__init__.py",
    });
  });
  it("keeps stdlib imports external even when the package has a same-named module", () => {
    expect(resolveImport("src/flask/app.py", ".py", "typing", c).kind).toBe("external");
    expect(resolveImport("src/flask/json/__init__.py", ".py", "json", c).kind).toBe("external");
    // …while the explicit relative import still binds the package module.
    expect(resolveImport("src/flask/app.py", ".py", ".typing", c)).toEqual({
      kind: "resolved",
      target: "src/flask/typing.py",
    });
  });
  it("reaches a top-level fixture package through its parent root", () => {
    expect(resolveImport("tests/test_basic.py", ".py", "cliapp", c)).toEqual({
      kind: "resolved",
      target: "tests/test_apps/cliapp/__init__.py",
    });
  });
  it("prefers the importer's own project when two projects share a top-level name", () => {
    const m = scratchCtx({
      "a/pyproject.toml": "",
      "a/src/utils/__init__.py": "",
      "a/src/app.py": "import utils\n",
      "b/pyproject.toml": "",
      "b/src/utils/__init__.py": "",
      "b/src/app.py": "import utils\n",
    });
    for (const p of ["a", "b"]) {
      expect(resolveImport(`${p}/src/app.py`, ".py", "utils", m)).toEqual({
        kind: "resolved",
        target: `${p}/src/utils/__init__.py`,
      });
    }
  });
  it("adds no root inside a regular package, even across a namespace gap", () => {
    const m = scratchCtx({
      "pkg/__init__.py": "",
      "pkg/data/sub/__init__.py": "",
      "pkg/data/sub/json/__init__.py": "",
      "pkg/core.py": "import json\n",
    });
    expect(m.pyRoots).toEqual([""]);
    expect(resolveImport("pkg/core.py", ".py", "json", m).kind).toBe("external");
    expect(resolveImport("pkg/core.py", ".py", "pkg.data.sub", m)).toEqual({
      kind: "resolved",
      target: "pkg/data/sub/__init__.py",
    });
  });
});

describe("resolveImport — asset extensions are a JS-family rule only", () => {
  const c = scratchCtx({
    "src/mypkg/__init__.py": "",
    "src/mypkg/map.py": "def mapit(): pass\n",
    "src/mypkg/pdf/__init__.py": "",
    "src/mypkg/core.py": "from .map import mapit\nfrom .pdf import render\n",
    "java/com/acme/core/Map.java": "package com.acme.core;\npublic class Map {}\n",
    "java/com/acme/core/App.java": "package com.acme.core;\nimport com.acme.core.Map;\npublic class App {}\n",
    "cs/Models/Svg.cs": "namespace Acme.Models.Svg;\npublic class Icon {}\n",
    "cs/Program.cs": "using Acme.Models.Svg;\nnamespace Acme;\n",
    "web/main.ts": 'import logo from "./logo.svg";\n',
  });
  it("resolves Python modules named map/pdf", () => {
    expect(resolveImport("src/mypkg/core.py", ".py", ".map", c)).toEqual({
      kind: "resolved",
      target: "src/mypkg/map.py",
    });
    expect(resolveImport("src/mypkg/core.py", ".py", ".pdf", c)).toEqual({
      kind: "resolved",
      target: "src/mypkg/pdf/__init__.py",
    });
  });
  it("resolves a Java class Map and a C# namespace ending in .Svg", () => {
    expect(resolveImport("java/com/acme/core/App.java", ".java", "com.acme.core.Map", c)).toEqual({
      kind: "resolved",
      target: "java/com/acme/core/Map.java",
    });
    expect(resolveImport("cs/Program.cs", ".cs", "Acme.Models.Svg", c)).toEqual({
      kind: "resolved",
      target: "cs/Models/Svg.cs",
    });
  });
  it("still treats a JS asset import as external", () => {
    expect(resolveImport("web/main.ts", ".ts", "./logo.svg", c).kind).toBe("external");
  });
});

describe("resolveImport — tsconfig baseUrl and paths precedence", () => {
  it("resolves a bare name against a baseUrl declared without paths", () => {
    const c = scratchCtx({
      "web/tsconfig.json": '{ "compilerOptions": { "baseUrl": "src" } }',
      "web/src/page.ts": 'import { Card } from "components/Card";',
      "web/src/components/Card.ts": "export const Card = 1;",
    });
    expect(resolveImport("web/src/page.ts", ".ts", "components/Card", c)).toEqual({
      kind: "resolved",
      target: "web/src/components/Card.ts",
    });
    // Only a hit counts: a third-party name stays external, never dangling.
    expect(resolveImport("web/src/page.ts", ".ts", "react", c).kind).toBe("external");
  });
  it("tries baseUrl after a paths pattern that matched and missed", () => {
    const c = scratchCtx({
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "lib/*": ["vendor/lib/*"] } } }',
      "src/main.ts": 'import "src/lib/helpers";',
      "src/lib/helpers.ts": "export {};",
      "lib/only-here.ts": "export {};",
    });
    expect(resolveImport("src/main.ts", ".ts", "src/lib/helpers", c)).toEqual({
      kind: "resolved",
      target: "src/lib/helpers.ts",
    });
    expect(resolveImport("src/main.ts", ".ts", "lib/only-here", c)).toEqual({
      kind: "resolved",
      target: "lib/only-here.ts",
    });
  });
  it("gives bare names no base when only paths is declared", () => {
    const c = scratchCtx({
      "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
      "src/main.ts": 'import "components/Card";',
      "components/Card.ts": "export {};",
    });
    expect(resolveImport("src/main.ts", ".ts", "components/Card", c).kind).toBe("external");
  });
  it("picks the longest matching prefix, and an exact alias before any pattern", () => {
    const c = scratchCtx({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@/*": ["src/*"],
            "@/components/*": ["src/ui/components/*"],
            "@/components/Button": ["src/exact/Button"],
          },
        },
      }),
      "src/components/Button.ts": "export {};",
      "src/components/Input.ts": "export {};",
      "src/ui/components/Button.ts": "export {};",
      "src/ui/components/Input.ts": "export {};",
      "src/exact/Button.ts": "export {};",
      "src/main.ts": "export {};",
    });
    expect(resolveImport("src/main.ts", ".ts", "@/components/Input", c)).toEqual({
      kind: "resolved",
      target: "src/ui/components/Input.ts",
    });
    expect(resolveImport("src/main.ts", ".ts", "@/components/Button", c)).toEqual({
      kind: "resolved",
      target: "src/exact/Button.ts",
    });
  });
});

describe("tsconfig extends — workspace packages and ${configDir}", () => {
  it("follows extends into an in-repo workspace package (Turborepo layout)", () => {
    const c = scratchCtx({
      "packages/tsconfig/package.json": '{ "name": "@repo/tsconfig" }',
      "packages/tsconfig/base.json": '{ "compilerOptions": { "paths": { "@shared/*": ["src/lib/*"] } } }',
      "packages/tsconfig/src/lib/helpers.ts": "export const x = 1;",
      "packages/ui/package.json": '{ "name": "@repo/ui", "tsconfig": "./tsconfig.lib.json" }',
      "packages/ui/tsconfig.lib.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@ui/*": ["src/*"] } } }',
      "packages/ui/src/button.ts": "export {};",
      "app/tsconfig.json": '{ "extends": "@repo/tsconfig/base.json" }',
      "app/main.ts": 'import { x } from "@shared/helpers";',
      "site/tsconfig.json": '{ "extends": "@repo/ui" }',
      "site/main.ts": 'import "@ui/button";',
    });
    expect(resolveImport("app/main.ts", ".ts", "@shared/helpers", c)).toEqual({
      kind: "resolved",
      target: "packages/tsconfig/src/lib/helpers.ts",
    });
    expect(resolveImport("site/main.ts", ".ts", "@ui/button", c)).toEqual({
      kind: "resolved",
      target: "packages/ui/src/button.ts",
    });
    expect(c.warnings).toEqual([]);
  });
  it("substitutes ${configDir} with the extending config's dir", () => {
    const c = scratchCtx({
      "config/tsconfig.shared.json": '{ "compilerOptions": { "paths": { "~/*": ["${configDir}/src/*"] } } }',
      "apps/web/tsconfig.json": '{ "extends": "../../config/tsconfig.shared.json" }',
      "apps/web/src/lib/a.ts": "export {};",
      "apps/web/src/b.ts": 'import "~/lib/a";',
      "apps/api/tsconfig.json":
        '{ "extends": "../../config/tsconfig.shared.json", "compilerOptions": { "baseUrl": "${configDir}/src" } }',
      "apps/api/src/lib/a.ts": "export {};",
      "apps/api/src/b.ts": 'import "lib/a";',
    });
    expect(resolveImport("apps/web/src/b.ts", ".ts", "~/lib/a", c)).toEqual({
      kind: "resolved",
      target: "apps/web/src/lib/a.ts",
    });
    expect(resolveImport("apps/api/src/b.ts", ".ts", "~/lib/a", c)).toEqual({
      kind: "resolved",
      target: "apps/api/src/lib/a.ts",
    });
    expect(resolveImport("apps/api/src/b.ts", ".ts", "lib/a", c)).toEqual({
      kind: "resolved",
      target: "apps/api/src/lib/a.ts",
    });
  });
});

describe("resolveImport — package.json imports and resource queries", () => {
  const c = scratchCtx({
    "package.json": JSON.stringify({
      name: "app",
      imports: {
        "#internal/*": "./src/lib/*.ts",
        "#config": { node: "./src/lib/config.ts" },
        "#dist": "./dist/entry.js",
      },
    }),
    "src/lib/helpers.ts": "export {};",
    "src/lib/config.ts": "export {};",
    "src/entry.ts": "export {};",
    "src/main.ts": "export {};",
    "src/workers/heavy.ts": "export {};",
    "src/styles/app.css": "a {}",
    "nested/package.json": '{ "name": "nested" }',
    "nested/index.ts": 'import "#config";',
  });
  it("resolves #subpath imports through the nearest package.json", () => {
    expect(resolveImport("src/main.ts", ".ts", "#internal/helpers", c)).toEqual({
      kind: "resolved",
      target: "src/lib/helpers.ts",
    });
    expect(resolveImport("src/main.ts", ".ts", "#config", c)).toEqual({
      kind: "resolved",
      target: "src/lib/config.ts",
    });
    expect(resolveImport("src/main.ts", ".ts", "#dist", c)).toEqual({ kind: "resolved", target: "src/entry.ts" });
    expect(resolveImport("src/main.ts", ".ts", "#nope", c).kind).toBe("external");
    // Node never looks past the nearest package.json, which declares no imports.
    expect(resolveImport("nested/index.ts", ".ts", "#config", c).kind).toBe("external");
  });
  it("strips a bundler resource query before probing, keeping missing files dangling", () => {
    expect(resolveImport("src/main.ts", ".ts", "./workers/heavy.ts?worker", c)).toEqual({
      kind: "resolved",
      target: "src/workers/heavy.ts",
    });
    expect(resolveImport("src/main.ts", ".ts", "./styles/app.css?inline", c)).toEqual({
      kind: "resolved",
      target: "src/styles/app.css",
    });
    expect(resolveImport("src/main.ts", ".ts", "./workers/gone.ts?worker", c)).toEqual({
      kind: "dangling",
      reason: "missing-module",
    });
  });
});

describe("resolveImport — Go package representative", () => {
  const c = scratchCtx({
    "go.mod": "module example.com/svc\n",
    "pkg/x/api_test.go": "package x\n",
    "pkg/x/handler.go": "package x\n",
    "pkg/x/x.go": "package x\n",
    "pkg/onlytests/a_test.go": "package onlytests\n",
    "main.go": "package main\n",
  });
  it("never picks a _test.go file when the package has other files", () => {
    expect(resolveImport("main.go", ".go", "example.com/svc/pkg/x", c)).toEqual({
      kind: "resolved",
      target: "pkg/x/handler.go",
    });
  });
  it("falls back to a test file for a test-only directory", () => {
    expect(resolveImport("main.go", ".go", "example.com/svc/pkg/onlytests", c)).toEqual({
      kind: "resolved",
      target: "pkg/onlytests/a_test.go",
    });
  });
});

describe("resolveDocLink — repo-root-relative links", () => {
  const c = scratchCtx({
    "README.md": "[bench](/BENCHMARKS.md)\n",
    "BENCHMARKS.md": "# bench\n",
    "docs/doc.md": "[home](/README.md) [gone](/NOPE.md) [root](/)\n",
  });
  it("resolves a leading-slash link against the repo root", () => {
    expect(resolveDocLink("README.md", "/BENCHMARKS.md", c)).toEqual({ kind: "resolved", target: "BENCHMARKS.md" });
    expect(resolveDocLink("docs/doc.md", "/README.md", c)).toEqual({ kind: "resolved", target: "README.md" });
    expect(resolveDocLink("docs/doc.md", "/", c)).toEqual({ kind: "resolved", target: "README.md" });
  });
  it("still flags a missing root-relative target as dangling", () => {
    expect(resolveDocLink("docs/doc.md", "/NOPE.md", c)).toEqual({ kind: "dangling", reason: "missing-target" });
  });
});

describe("real-world campaign findings (2026-10)", () => {
  it("S-101: a quoted include of a C system header with no local copy is external", () => {
    const c = scratchCtx({ "src/a.c": '#include "stdio.h"\n#include "sys/types.h"\n#include "own.h"\n', "src/local.h": "", "src/b.c": "" });
    expect(resolveImport("src/a.c", ".c", "stdio.h", c)).toEqual({ kind: "external" });
    expect(resolveImport("src/a.c", ".c", "sys/types.h", c)).toEqual({ kind: "external" });
    expect(resolveImport("src/a.c", ".c", "own.h", c)).toEqual({ kind: "dangling", reason: "missing-include" });
    expect(resolveImport("src/a.c", ".c", "local.h", c)).toEqual({ kind: "resolved", target: "src/local.h" });
  });

  it("a C include probes the includer's own directory before the include roots, whatever was resolved before", () => {
    // The include-root probe is memoized per spec: one including directory's
    // answer must never be served to another.
    const c = scratchCtx({
      "a/util.h": "",
      "a/x.c": '#include "util.h"\n',
      "b/y.c": '#include "util.h"\n',
      "c/z.c": '#include "util.h"\n#include "nowhere.h"\n',
      "include/util.h": "",
    });
    for (let round = 0; round < 2; round++) {
      expect(resolveImport("b/y.c", ".c", "util.h", c)).toEqual({ kind: "resolved", target: "include/util.h" });
      expect(resolveImport("a/x.c", ".c", "util.h", c)).toEqual({ kind: "resolved", target: "a/util.h" });
      expect(resolveImport("c/z.c", ".c", "util.h", c)).toEqual({ kind: "resolved", target: "include/util.h" });
      expect(resolveImport("c/z.c", ".c", "nowhere.h", c)).toEqual({ kind: "dangling", reason: "missing-include" });
      expect(resolveImport("a/x.c", ".c", "nowhere.h", c)).toEqual({ kind: "dangling", reason: "missing-include" });
    }
  });

  it("S-104: a doc link to a file that exists but is not indexed is no broken link", () => {
    const c = scratchCtx({ "docs/features/e.md": "# e\n", "docs/assets/images/events@2x.png": "\x89PNG", "README.md": "# r\n" });
    expect(resolveDocLink("docs/features/e.md", "../assets/images/events@2x.png", c)).toEqual({ kind: "external" });
    expect(resolveDocLink("README.md", "docs/assets/images/events@2x.png", c)).toEqual({ kind: "external" });
    expect(resolveDocLink("README.md", "docs/assets/images/gone.png", c)).toEqual({ kind: "dangling", reason: "missing-target" });
  });

  it("S-102: SvelteKit's $lib is src/lib, and ./$types is generated", () => {
    const c = scratchCtx({
      "svelte.config.js": "export default {};\n",
      "src/lib/api.js": "export const get = () => 1;\n",
      "src/lib/constants.js": "export const page_size = 10;\n",
      "src/routes/+page.server.js": 'import * as api from "$lib/api.js";\n',
      "other/a.js": "export {};\n",
    });
    expect(resolveImport("src/routes/+page.server.js", ".js", "$lib/api.js", c)).toEqual({ kind: "resolved", target: "src/lib/api.js" });
    expect(resolveImport("src/routes/+page.server.js", ".js", "$lib/constants", c)).toEqual({ kind: "resolved", target: "src/lib/constants.js" });
    expect(resolveImport("src/routes/+page.server.js", ".js", "$lib/missing", c)).toEqual({ kind: "dangling", reason: "alias-unresolved" });
    expect(resolveImport("src/routes/+page.server.js", ".js", "./$types", c)).toEqual({ kind: "external" });
    expect(resolveImport("src/routes/+page.server.js", ".js", "$app/navigation", c)).toEqual({ kind: "external" });
    // Without a svelte.config, neither is SvelteKit's.
    const plain = scratchCtx({ "src/lib/api.js": "export {};\n", "src/a.js": "export {};\n" });
    expect(resolveImport("src/a.js", ".js", "$lib/api.js", plain)).toEqual({ kind: "external" });
    expect(resolveImport("src/a.js", ".js", "./$types", plain)).toEqual({ kind: "dangling", reason: "missing-module" });
  });
});

describe("resolution review fixes (2026-10)", () => {
  it("Go: the module with the longest path prefix owns the import", () => {
    const c = scratchCtx({
      "go.mod": "module github.com/org/repo\n\ngo 1.22\n",
      "main.go": "package main\n",
      "api/go.mod": "module github.com/org/repo/api/v2\n\ngo 1.22\n",
      "api/types/types.go": "package types\n",
    });
    expect(resolveImport("main.go", ".go", "github.com/org/repo/api/v2/types", c)).toEqual({ kind: "resolved", target: "api/types/types.go" });
    // The path go would reject: types live in the nested module, not under the root one.
    expect(resolveImport("main.go", ".go", "github.com/org/repo/api/types", c)).toMatchObject({ kind: "dangling" });
  });

  it("tsconfig.json wins over the root tsconfig.base.json it extends", () => {
    const c = scratchCtx({
      "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@app/*": ["libs/app/*"] } } }),
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: { paths: { "@app/*": ["src/app/*"] } } }),
      "libs/app/x.ts": "export const lib = 1;\n",
      "src/app/x.ts": "export const own = 1;\n",
      "src/main.ts": "export {};\n",
    });
    expect(resolveImport("src/main.ts", ".ts", "@app/x", c)).toEqual({ kind: "resolved", target: "src/app/x.ts" });
  });

  it("tsconfig extends: a diamond reads the shared base on both sides, the later one winning", () => {
    const c = scratchCtx({
      "base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@base/*": ["base/*"] } } }),
      "a.json": JSON.stringify({ extends: "./base.json", compilerOptions: { paths: { "@a/*": ["a/*"] } } }),
      "b.json": JSON.stringify({ extends: "./base.json" }),
      "tsconfig.json": JSON.stringify({ extends: ["./a.json", "./b.json"] }),
      "base/x.ts": "export const x = 1;\n",
      "a/y.ts": "export const y = 1;\n",
      "main.ts": "export {};\n",
    });
    // tsc: b (last) wins, and b inherits base's paths — so @base/* resolves.
    expect(resolveImport("main.ts", ".ts", "@base/x", c)).toEqual({ kind: "resolved", target: "base/x.ts" });
  });

  it("a directory import reaches its index.d.ts, unless a module that runs is beside it", () => {
    const c = scratchCtx({
      "types/index.d.ts": "export declare const x: number;\n",
      "types/x.test-d.ts": "export {};\n",
      "lib/index.d.ts": "export declare const y: number;\n",
      "lib/index.js": "export const y = 1;\n",
      "main.ts": "export {};\n",
    });
    expect(resolveImport("types/x.test-d.ts", ".ts", "./", c)).toEqual({ kind: "resolved", target: "types/index.d.ts" });
    expect(resolveImport("main.ts", ".ts", "./types", c)).toEqual({ kind: "resolved", target: "types/index.d.ts" });
    expect(resolveImport("main.ts", ".ts", "./lib", c)).toEqual({ kind: "resolved", target: "lib/index.js" });
  });

  it("a path alias substitutes the specifier literally, '$' included", () => {
    const c = scratchCtx({
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "~/*": ["src/*"] } } }),
      "src/$&.ts": "export const odd = 1;\n",
      "main.ts": "export {};\n",
    });
    expect(resolveImport("main.ts", ".ts", "~/$&", c)).toEqual({ kind: "resolved", target: "src/$&.ts" });
  });

  it("Python: a relative import climbing past the root dangles; a namespace package is no broken import", () => {
    const c = scratchCtx({ "util.py": "x = 1\n", "pkg/mod.py": "from ... import util\n", "ns/sub/mod.py": "from . import y\n" });
    expect(resolveImport("pkg/mod.py", ".py", "...", c)).toEqual({ kind: "dangling", reason: "escapes-repo-root" });
    expect(resolveImport("pkg/mod.py", ".py", "...util", c)).toEqual({ kind: "dangling", reason: "escapes-repo-root" });
    expect(resolveImport("ns/sub/mod.py", ".py", ".", c)).toEqual({ kind: "external" });
    expect(resolveImport("pkg/mod.py", ".py", "..util", c)).toEqual({ kind: "resolved", target: "util.py" });
  });

  it("markdown: a percent-encoded link target and one holding parentheses resolve", () => {
    const c = scratchCtx({ "my file.md": "# a\n", "docs/a(1).md": "# b\n", "README.md": "# r\n" });
    expect(resolveDocLink("README.md", "my%20file.md", c)).toEqual({ kind: "resolved", target: "my file.md" });
    expect(resolveDocLink("README.md", "docs/a(1).md", c)).toEqual({ kind: "resolved", target: "docs/a(1).md" });
    expect(resolveDocLink("README.md", "100%.md", c)).toEqual({ kind: "dangling", reason: "missing-target" });
    // An encoded `..` leaves the repo as surely as a plain one.
    expect(resolveDocLink("README.md", "%2e%2e/outside.md", c)).toEqual({ kind: "dangling", reason: "escapes-repo-root" });
    expect(resolveDocLink("docs/a(1).md", "..%2f..%2foutside.md", c)).toEqual({ kind: "dangling", reason: "escapes-repo-root" });
  });
});

describe("manifests that parse to something else than their shape", () => {
  const values = ["null", "[]", "[null]", '"x"', "5", '{"name":null}'];
  const fields = ["extends", "compilerOptions", "imports", "exports", "main", "name", "autoload", "workspaces", "dependencies", "scripts", "bin"];
  const nested = fields.flatMap((f) => ["null", "5", '"x"', "[null]", '{"a":null}', '{"paths":{"a":null},"psr-4":{"A":null},"baseUrl":null}'].map((v) => `{"${f}":${v}}`));

  it("costs that manifest and no more", () => {
    for (const manifest of ["package.json", "tsconfig.json", "jsconfig.json", "tsconfig.base.json", "composer.json"]) {
      for (const text of [...values, ...nested]) {
        const c = scratchCtx({ [manifest]: text, "a.ts": "export const x = 1;\n", "b.ts": 'import { x } from "./a";\n' });
        expect(resolveImport("b.ts", ".ts", "./a", c), `${manifest}: ${text}`).toEqual({ kind: "resolved", target: "a.ts" });
      }
    }
    const c = scratchCtx({ "package.json": "null", "tsconfig.json": "null", "composer.json": "[]", "a.ts": "" });
    expect(c.warnings).toHaveLength(3);
  });
});

describe("tsconfig inheritance read once", () => {
  it("reads each shared base once and warns once, however many ways lead to it", () => {
    const files: Record<string, string> = { "tsconfig.json": '{ "extends": "./c0.json" }', "a.ts": "" };
    for (let i = 0; i < 22; i++) files[`c${i}.json`] = `{ "extends": ["./c${i + 1}.json", "./c${i + 1}.json"] }`;
    files["c22.json"] = '{ "extends": "./gone.json", "compilerOptions": { "paths": { "@x": ["./a.ts"] } } }';
    const start = performance.now();
    const c = scratchCtx(files);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(c.warnings).toEqual(['c22.json extends "./gone.json" which is missing — its path aliases were ignored']);
    expect(resolveImport("a.ts", ".ts", "@x", c)).toEqual({ kind: "resolved", target: "a.ts" });
  });

  it("keeps what a config in a cycle inherits, whichever config is asked first", () => {
    const c = scratchCtx({
      "a/tsconfig.json": '{ "extends": "../b/tsconfig.json" }',
      "b/tsconfig.json": '{ "extends": ["../a/tsconfig.json", "../base.json"] }',
      "base.json": '{ "compilerOptions": { "paths": { "@x": ["./x.ts"] } } }',
      "x.ts": "",
    });
    for (const from of ["a/m.ts", "b/m.ts"]) expect(resolveImport(from, ".ts", "@x", c)).toEqual({ kind: "resolved", target: "x.ts" });
  });
});

describe("package.json wildcard precedence", () => {
  it("takes the pattern with the longest part before the `*`, as Node does", () => {
    const c = scratchCtx({
      "package.json": '{ "name": "p", "imports": { "#*/longsuffix": "./bad.js", "#a/*": "./ok.js", "#a/*/z": "./z.js" }, "exports": { "./*/longsuffix": "./bad.js", "./a/*": "./ok.js" } }',
      "bad.js": "", "ok.js": "", "z.js": "", "m.js": "",
    });
    expect(resolveImport("m.js", ".js", "#a/longsuffix", c)).toEqual({ kind: "resolved", target: "ok.js" });
    expect(resolveImport("m.js", ".js", "#a/b/z", c)).toEqual({ kind: "resolved", target: "z.js" });
    expect(resolveImport("m.js", ".js", "p/a/longsuffix", c)).toEqual({ kind: "resolved", target: "ok.js" });
  });
});
