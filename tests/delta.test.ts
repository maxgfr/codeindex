// `delta` against real temporary git repositories: what a removal breaks, what
// the diff side must ignore, and the CI gate.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { brokenImports, computeDelta, deltaFor, deltaOfDiff, emptyDelta, formatDeltaPanel, readDeltaDiff, RISK_WEIGHTS } from "../src/delta.js";
import type { DeltaResult } from "../src/delta.js";
import { buildIndexArtifacts } from "../src/pipeline.js";

const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));
const clientModule = new URL("../scripts/bench/mcp-client.mjs", import.meta.url).href;

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

// A committed repo on `main`, so delta has a base to diff against.
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ci-delta-"));
  git(root, ["init", "-q", "-b", "main"]);
  write(root, files);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "init"]);
  return root;
}

function delta(root: string, opts: { staged?: boolean } = {}): DeltaResult {
  const { scan, graph, symbols } = buildIndexArtifacts(root);
  const res = deltaFor(root, graph, symbols, { ...opts, scan });
  if ("error" in res) throw new Error(res.error);
  return res;
}

// lib/hub.ts is imported by five files in three directories.
const HUB_REPO = {
  "lib/hub.ts": "export function hub(): number {\n  return 1;\n}\n",
  "lib/other.ts": "export const other = 2;\n",
  "app/a.ts": 'import { hub } from "../lib/hub";\nexport const a = hub();\n',
  "app/b.ts": 'import { hub } from "../lib/hub";\nexport const b = hub();\n',
  "app/c.ts": 'import { hub } from "../lib/hub";\nexport const c = hub();\n',
  "web/d.ts": 'import { hub } from "../lib/hub";\nexport const d = hub();\n',
  "web/e.ts": 'import { a } from "../app/a";\nexport const e = a;\n',
  "cli/f.ts": 'import { hub } from "../lib/hub";\nexport const f = hub();\n',
};

describe("delta: importers of a removed file", () => {
  it("scores the module a still-imported file was deleted from, naming its importers", () => {
    const root = repo(HUB_REPO);
    try {
      rmSync(join(root, "lib/hub.ts"));
      const res = delta(root);
      expect(res.deleted).toEqual(["lib/hub.ts"]);
      expect(res.broken.map((b) => b.from)).toEqual(["app/a.ts", "app/b.ts", "app/c.ts", "cli/f.ts", "web/d.ts"]);
      expect(res.broken.every((b) => b.target === "lib/hub.ts" && b.kind === "import" && b.renamedTo === undefined)).toBe(true);
      const lib = res.modules.find((m) => m.slug === "lib")!;
      expect(lib.reasons[0]).toBe("removed lib/hub.ts is still imported by 5 files (app/a.ts, app/b.ts, app/c.ts, …)");
      expect(lib.score).toBeGreaterThanOrEqual(RISK_WEIGHTS.brokenImport);
      expect(lib.changedFiles).toEqual(["lib/hub.ts"]);
      // The importers are the blast radius, and the ones to open.
      expect(lib.impact.directFiles).toBe(5);
      expect(lib.impact.transitiveFiles).toBe(6); // + web/e.ts through app/a.ts
      expect(lib.impact.modules).toEqual(["app", "cli", "web"]);
      expect(lib.open).toEqual(["app/a.ts", "app/b.ts", "app/c.ts"]);
      // Explained by the removal, so not repeated as an unexplained dangling import.
      expect(res.dangling).toEqual([]);
      expect(formatDeltaPanel(res)).toContain("broken:    lib/hub.ts still imported by app/a.ts, app/b.ts, app/c.ts, cli/f.ts, web/d.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says where a renamed file went, even when an importer changed too", () => {
    const root = repo(HUB_REPO);
    try {
      git(root, ["mv", "lib/hub.ts", "lib/core.ts"]);
      write(root, { "app/a.ts": 'import { hub } from "../lib/hub";\nexport const a = hub() + 1;\n' });
      const res = delta(root);
      expect(res.broken.filter((b) => b.from === "app/a.ts")).toEqual([
        { from: "app/a.ts", spec: "../lib/hub", kind: "import", target: "lib/hub.ts", renamedTo: "lib/core.ts" },
      ]);
      expect(res.dangling).toEqual([]);
      expect(res.modules.find((m) => m.slug === "lib")!.reasons[0]).toMatch(/^renamed lib\/hub\.ts \(now lib\/core\.ts\) is still imported by 5 files/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scores a directory that is gone entirely under the slug it would have had", () => {
    const root = repo(HUB_REPO);
    try {
      rmSync(join(root, "lib"), { recursive: true });
      const res = delta(root);
      const lib = res.modules.find((m) => m.slug === "lib")!;
      expect(lib.path).toBe("lib");
      expect(lib.tests.status).toBe("n/a");
      expect(lib.reasons[0]).toMatch(/^removed lib\/hub\.ts is still imported by 5 files/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds nothing broken when nobody imported the removed file", () => {
    const root = repo(HUB_REPO);
    try {
      rmSync(join(root, "lib/other.ts"));
      const res = delta(root);
      expect(res.broken).toEqual([]);
      expect(res.modules).toEqual([]);
      expect(res.deleted).toEqual(["lib/other.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // An absolute Python import that finds no file reads as a third-party one, and
  // `from pkg import name` may name an attribute: neither leaves a dangling edge.
  it("names the importers of a removed Python module, whichever way they import it", () => {
    const root = repo({
      "pkg/__init__.py": "from .kept import moved\n",
      "pkg/kept.py": "moved = 1\n",
      "pkg/victim.py": "x = 1\n",
      "pkg/moved.py": "x = 1\n",
      "pkg/main.py": "from . import victim\nfrom . import moved\n",
      "app/a.py": "import pkg.victim\n",
      "app/b.py": "from pkg.victim import x\n",
      "app/c.py": "from pkg import victim, kept\nimport requests\n",
    });
    try {
      rmSync(join(root, "pkg/victim.py"));
      rmSync(join(root, "pkg/moved.py"));
      const res = delta(root);
      expect(res.broken.map((b) => `${b.from} ${b.spec} -> ${b.target}`)).toEqual([
        "app/a.py pkg.victim -> pkg/victim.py",
        "app/b.py pkg.victim -> pkg/victim.py",
        "app/c.py pkg.victim -> pkg/victim.py",
        "pkg/main.py .victim -> pkg/victim.py",
      ]);
      expect(res.modules.find((m) => m.slug === "pkg")!.reasons[0]).toMatch(/^removed pkg\/victim\.py is still imported by 4 files/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-resolves against the live scan: a removed path re-created in place breaks nothing", () => {
    const root = repo(HUB_REPO);
    try {
      const { scan, graph } = buildIndexArtifacts(root);
      expect(brokenImports(scan, graph, [{ path: "lib/hub.ts" }])).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("notes when no scan was supplied instead of silently skipping the trace", () => {
    const root = repo(HUB_REPO);
    try {
      rmSync(join(root, "lib/hub.ts"));
      const { graph, symbols } = buildIndexArtifacts(root);
      const res = deltaFor(root, graph, symbols) as DeltaResult;
      expect(res.broken).toEqual([]);
      expect(res.notes).toContain("no scan supplied — importers of removed files were not traced");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps computeDelta pure: broken imports arrive as input", () => {
    const root = repo(HUB_REPO);
    try {
      rmSync(join(root, "lib/hub.ts"));
      const { graph, symbols } = buildIndexArtifacts(root);
      const base = { ref: "main", mergeBase: "0000000", staged: false };
      const files = [{ path: "lib/hub.ts", status: "deleted" as const }];
      expect(computeDelta(graph, symbols, { files, hunks: new Map(), base }).modules).toEqual([]);
      const broken = [{ from: "cli/f.ts", spec: "../lib/hub", kind: "import" as const, target: "lib/hub.ts" }];
      const res = computeDelta(graph, symbols, { files, hunks: new Map(), base, broken });
      expect(res.modules.map((m) => m.slug)).toEqual(["lib"]);
      expect(res.modules[0]!.impact).toEqual({ directFiles: 1, transitiveFiles: 1, modules: ["cli"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("delta: a hunk that only deletes lines", () => {
  const keep = "export function keep(): number {\n  const a = 1;\n  return a;\n}\n";
  const names = (res: DeltaResult) => res.changes.flatMap((c) => c.symbols.map((s) => s.name + (s.approx ? "?" : "")));
  const edit = (path: string, before: string, after: string): DeltaResult => {
    const root = repo({ [path]: before });
    try {
      write(root, { [path]: after });
      return delta(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("does not name the untouched declaration above or below the deleted lines", () => {
    for (const [before, after] of [
      ["// A note.\n" + keep, keep],
      [keep + "function gone(): void {}\n", keep],
      ["// A note.\nexport const one = 1;\n", "export const one = 1;\n"],
      ["export const one = 1;\nconst two = 2;\n", "export const one = 1;\n"],
    ] as const) {
      const res = edit("a.ts", before, after);
      expect(names(res)).toEqual([]);
      expect(res.modules[0]!.reasons.filter((r) => r.startsWith("exported"))).toEqual([]);
    }
  });

  it("names the declaration the lines were deleted from", () => {
    expect(names(edit("a.ts", keep, keep.replace("  const a = 1;\n", "")))).toEqual(["keep"]);
    // Indentation ends a Python function: its last line may be the deleted one.
    const py = "def keep():\n    a = 1\n    print(a)\n";
    expect(names(edit("a.py", py, py.replace("    print(a)\n", "")))).toEqual(["keep?"]);
  });
});

// Each git read of the diff failing alone, through a `git` that refuses one
// subcommand and runs the real one for the rest.
describe.skipIf(process.platform === "win32")("delta: a git command that fails", () => {
  it.each([
    ["ls-files", "--others", undefined],
    ["diff", "--name-status", undefined],
    ["diff", "--numstat", undefined],
    ["diff", "--unified=0", undefined],
    ["diff", "--name-status", { staged: true }],
    ["config", "--get-regexp", undefined],
  ])("is an error, not an empty answer (git %s %s)", (command, flag, opts) => {
    const root = repo(HUB_REPO);
    const bin = mkdtempSync(join(tmpdir(), "ci-delta-git-"));
    const path = process.env.PATH;
    try {
      write(root, { "lib/hub.ts": "export const hub = () => 2;\n", "app/new.ts": "export const n = 1;\n" });
      git(root, ["add", "lib/hub.ts"]);
      expect(readDeltaDiff(root, opts)).not.toHaveProperty("error");
      const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a; do\n  [ "$a" = "${flag}" ] && { echo "fatal: no such luck" >&2; exit 128; }\ndone\nexec "${real}" "$@"\n`);
      chmodSync(join(bin, "git"), 0o755);
      process.env.PATH = `${bin}${delimiter}${path}`;
      expect(readDeltaDiff(root, opts)).toEqual({ error: `git ${command} failed: no such luck` });
      const res = spawnSync(process.execPath, [CLI, "delta", "--repo", root, ...(opts ? ["--staged"] : [])], { encoding: "utf8" });
      expect([res.status, res.stdout]).toEqual([2, ""]);
      expect(res.stderr).toContain(`git ${command} failed: no such luck`);
    } finally {
      process.env.PATH = path;
      rmSync(root, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("delta: what the diff side ignores", () => {
  it("drops the engine's own index and untracked paths the walker never indexes", () => {
    const root = repo(HUB_REPO);
    try {
      write(root, {
        ".codeindex/graph.json": "{}\n",
        ".codeindex/memories/onboarding.md": "# brief\n",
        "node_modules/pkg/index.js": "module.exports = 1;\n",
        ".codeindex-edit-x1/hub.ts": "export const x = 1;\n",
      });
      const diff = readDeltaDiff(root);
      if ("error" in diff) throw new Error(diff.error);
      expect(diff.files).toEqual([]);
      expect(formatDeltaPanel(emptyDelta(diff))).toMatch(/^codeindex: no changes vs main/);
      // A real untracked source file is still part of the review.
      write(root, { "app/new.ts": "export const n = 1;\n" });
      const res = delta(root);
      expect(res.changes.map((c) => c.path)).toEqual(["app/new.ts"]);
      expect(res.unindexed).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops a custom --index directory, tracked or not, and keeps other tracked paths", () => {
    const root = repo({ ...HUB_REPO, "vendor/dep.js": "module.exports = 1;\n", "idx/old.json": "{}\n" });
    try {
      write(root, {
        "idx/graph.json": "{}\n",
        "idx/old.json": "{\"x\":1}\n",
        "vendor/dep.js": "module.exports = 2;\n",
      });
      const withDefault = readDeltaDiff(root);
      if ("error" in withDefault) throw new Error(withDefault.error);
      expect(withDefault.files.map((f) => f.path).sort()).toEqual(["idx/graph.json", "idx/old.json", "vendor/dep.js"]);
      const diff = readDeltaDiff(root, { indexDir: "idx" });
      if ("error" in diff) throw new Error(diff.error);
      // A tracked change under an ignored directory is still the diff's: the
      // panel lists it as unindexed rather than hiding it.
      expect(diff.files.map((f) => f.path)).toEqual(["vendor/dep.js"]);
      expect(deltaOfDiff(diff, buildIndexArtifacts(root).graph, undefined).unindexed).toEqual(["vendor/dep.js"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("delta: symbol attribution reads only the changed files' defs", () => {
  it("attributes hunks exactly as before when the repo holds many other defs", () => {
    const root = repo(HUB_REPO);
    try {
      write(root, { "app/b.ts": 'import { hub } from "../lib/hub";\nexport const b = hub() * 2;\n' });
      const res = delta(root);
      expect(res.changes).toEqual([
        {
          path: "app/b.ts",
          status: "modified",
          linesAdded: 1,
          linesDeleted: 1,
          module: "app",
          hunks: [{ start: 2, end: 2 }],
          symbols: [{ name: "b", kind: "const", exported: true, line: 2, endLine: 2 }],
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("delta: the CI gate", () => {
  it("--fail-on exits 1 once a module reaches the bucket, and writes the panel either way", () => {
    const root = repo(HUB_REPO);
    try {
      rmSync(join(root, "lib/hub.ts")); // lib scores >= brokenImport (40): MEDIUM at least
      const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "delta", "--repo", root, ...args], { encoding: "utf8" });
      const plain = run();
      expect(plain.status).toBe(0);
      const lib = (JSON.parse(run("--json").stdout) as DeltaResult).modules.find((m) => m.slug === "lib")!;
      expect(lib.bucket).not.toBe("LOW");
      const gated = run("--fail-on", "medium");
      expect(gated.status).toBe(1);
      expect(gated.stdout).toBe(plain.stdout);
      expect(run("--fail-on", "HIGH").status).toBe(lib.bucket === "HIGH" ? 1 : 0);
      expect(run("--fail-on", "urgent").stderr).toMatch(/--fail-on expects HIGH, MEDIUM or LOW/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("delta over MCP", () => {
  it("returns the review as JSON, concise, capped or as the panel", async () => {
    const root = repo(HUB_REPO);
    const { startMcpClient } = await import(/* @vite-ignore */ clientModule);
    const client = startMcpClient(process.execPath, [CLI, "mcp", "--repo", root, "--tools", "risk"], { timeoutMs: 30_000 });
    try {
      expect((await client.handshake()).ok).toBe(true);
      const listed = await client.request("tools/list", {});
      expect(listed.result.tools.map((t: { name: string }) => t.name)).toContain("delta");
      const call = async (args: Record<string, unknown>): Promise<string> => {
        const r = await client.request("tools/call", { name: "delta", arguments: args });
        expect(r.result.isError, JSON.stringify(r.result)).not.toBe(true);
        return r.result.content[0].text as string;
      };
      expect(JSON.parse(await call({}))).toMatchObject({ changes: [], modules: [] });

      rmSync(join(root, "lib/hub.ts"));
      write(root, { "app/b.ts": 'import { hub } from "../lib/hub";\nexport const b = hub() * 2;\n' });
      const full = JSON.parse(await call({})) as DeltaResult;
      expect(full).toEqual(delta(root));
      expect(full.modules.map((m) => m.slug)).toEqual(["lib", "app"]);

      const concise = JSON.parse(await call({ concise: true }));
      expect(concise).toEqual({
        ...full,
        changes: [
          { path: "app/b.ts", status: "modified", module: "app", symbols: [{ name: "b", kind: "const", line: 2 }] },
          { path: "lib/hub.ts", status: "deleted", symbols: [] },
        ],
      });
      expect(JSON.parse(await call({ limit: 1 }))).toEqual({ ...full, modules: full.modules.slice(0, 1), totalModules: 2, truncated: true });
      expect(await call({ format: "text" })).toBe(formatDeltaPanel(full));
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("delta: before the first commit, and the staged panel", () => {
  it("reviews an unborn repository against the empty tree, staged or not", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-delta-unborn-"));
    try {
      git(root, ["init", "-q", "-b", "main"]);
      write(root, { "a.ts": "export const a = 1;\n", "b.ts": 'import { a } from "./a";\nexport const b = a;\n' });
      git(root, ["add", "a.ts"]);
      const all = delta(root);
      expect(all.base.ref).toBe("(no commits)");
      expect(all.changes.map((c) => [c.path, c.status])).toEqual([
        ["a.ts", "added"],
        ["b.ts", "added"],
      ]);
      expect(all.changes[0]!.symbols.map((s) => s.name)).toEqual(["a"]);
      expect(formatDeltaPanel(all)).toMatch(/^codeindex: delta vs the empty tree \(no commits yet\) — 2 changed file\(s\)/);
      const staged = delta(root, { staged: true });
      expect(staged.changes.map((c) => c.path)).toEqual(["a.ts"]);
      expect(staged.notes).toContain("no commits yet — every staged file is reviewed as added");
      expect(formatDeltaPanel(staged)).toMatch(/^codeindex: delta of staged changes vs the empty tree \(no commits yet\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names no symbol from the lines of a staged file that also has unstaged changes", () => {
    const root = repo({ "a.ts": "export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 2;\n}\n", "b.ts": "export const b = 1;\n" });
    try {
      const beta = "export function alpha(): number {\n  return 1;\n}\n\nexport function beta(): number {\n  return 3;\n}\n";
      write(root, { "a.ts": beta, "b.ts": "export const b = 2;\n" });
      git(root, ["add", "-A"]);
      const named = (r: DeltaResult) => r.changes.map((c) => [c.path, c.symbols.map((s) => s.name)]);
      expect(named(delta(root, { staged: true }))).toEqual([["a.ts", ["beta"]], ["b.ts", ["b"]]]);
      // The unstaged part puts gamma on the lines where the staged file holds beta.
      write(root, { "a.ts": `export function gamma(): number {\n  let n = 0;\n  n += 1;\n  n += 2;\n  return n;\n}\n${beta}` });
      const res = delta(root, { staged: true });
      expect(named(res)).toEqual([["a.ts", []], ["b.ts", ["b"]]]);
      expect(res.notes.join()).toMatch(/1 staged file\(s\) also have unstaged changes \(a\.ts\)/);
      expect(delta(root).notes.join()).not.toMatch(/unstaged/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says 'staged changes vs HEAD', not 'staged vs HEAD (merge-base …)'", () => {
    const root = repo(HUB_REPO);
    try {
      const head = git(root, ["rev-parse", "HEAD"]).trim();
      expect(formatDeltaPanel(delta(root, { staged: true }))).toBe(`codeindex: no staged changes vs HEAD (${head.slice(0, 7)})\n`);
      write(root, { "lib/other.ts": "export const other = 3;\n" });
      git(root, ["add", "lib/other.ts"]);
      expect(formatDeltaPanel(delta(root, { staged: true }))).toMatch(
        new RegExp(`^codeindex: delta of staged changes vs HEAD \\(${head.slice(0, 7)}\\) — 1 changed file\\(s\\)`),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
