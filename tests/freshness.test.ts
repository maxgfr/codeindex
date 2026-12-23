// freshness.json: the stamps a freshness proof needs, without cache.json's
// records. `graph`, `symbols`, the graph-only commands, `status` and an `index`
// with nothing to write used to JSON.parse the whole cache.json (142MB on
// typescript-go) first. The proof must reach exactly the verdict the
// cache.json path reaches: these pin both that it is used and that it never
// vouches for a stale artifact.
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha1 } from "../src/hash.js";
import { freshArtifacts, readFreshness } from "../src/freshness.js";
import { getArtifacts } from "../src/mcp/session.js";
import { parseLinkTargets, realPath, renderLinkTargets, type LinkTargets } from "../src/link-targets.js";
import { buildResolveContext, resolveDocLink } from "../src/resolve.js";
import { scanRepo } from "../src/scan.js";
import type { Graph } from "../src/types.js";
import { readPersistedIndex } from "../src/preload.js";
import { writeEmbeddingsFileAtomic } from "../src/embed/persist.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mini-repo", import.meta.url));
const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));
const ENV = { ...process.env, CODEINDEX_EMBED_DIR: "" };

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function freshRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ci-freshness-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  return repo;
}
function cli(args: string[], env: NodeJS.ProcessEnv = ENV): { stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
  if (res.status !== 0) throw new Error(`cli ${args.join(" ")} exited ${res.status}: ${res.stderr}`);
  return { stdout: res.stdout, stderr: res.stderr };
}
const idx = (repo: string, name = ""): string => join(repo, ".codeindex", name);
const index = (repo: string, ...flags: string[]): string => cli(["index", "--repo", repo, "--out", idx(repo), ...flags]).stderr;
const read = (repo: string, ...args: string[]): string => cli([...args, "--repo", repo]).stdout;

// Replace cache.json with garbage of the same size, and record its new stat in
// freshness.json as if the two had been written together: a reader that trusts
// freshness.json never notices, while any reader that parses cache.json falls
// back to a cold build. (utimes cannot restore a sub-millisecond mtime, so the
// stamp is moved to the file rather than the file to the stamp.)
function poisonCache(repo: string): void {
  const path = idx(repo, "cache.json");
  writeFileSync(path, "x".repeat(statSync(path).size));
  const fresh = JSON.parse(readFileSync(idx(repo, "freshness.json"), "utf8")) as Record<string, unknown>;
  const st = statSync(path);
  fresh.cache = { size: st.size, mtimeMs: st.mtimeMs };
  writeFileSync(idx(repo, "freshness.json"), JSON.stringify(fresh) + "\n");
}
// Rewrite graph.json and record its sha in freshness.json only.
function doctorGraph(repo: string, bytes: string): void {
  writeFileSync(idx(repo, "graph.json"), bytes);
  const fresh = JSON.parse(readFileSync(idx(repo, "freshness.json"), "utf8")) as Record<string, unknown>;
  fresh.graphSha1 = sha1(bytes);
  writeFileSync(idx(repo, "freshness.json"), JSON.stringify(fresh) + "\n");
}

describe("the index's own files", { timeout: 60_000 }, () => {
  it.each([".", "a"])("take no place under --max-files (--out %s)", (out) => {
    const repo = mkdtempSync(join(tmpdir(), "ci-freshness-quota-"));
    dirs.push(repo);
    mkdirSync(join(repo, "b"));
    writeFileSync(join(repo, "b", "z.md"), "# Z\n");
    const again = (): string => cli(["index", "--repo", repo, "--out", join(repo, out), "--max-files", "1"]).stderr;
    expect(again()).toMatch(/^codeindex: 1 files → [^(]*$/);
    expect(again()).toMatch(/^codeindex: 1 files → .*\(unchanged — artifacts reused\)$/m);
    const flags = ["--index", out, "--max-files", "1"];
    read(repo, "status", "--check", ...flags);
    expect(JSON.parse(read(repo, "scan", ...flags))).toMatchObject({ fileCount: 1, capped: false, skipped: { "index-output": 4 } });
  });
});

describe("a link in place of an index file", { timeout: 60_000 }, () => {
  const run = (args: string[], env: NodeJS.ProcessEnv = ENV): { status: number | null; stderr: string } => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
  const emptyIndex = (repo: string): void => {
    rmSync(idx(repo), { recursive: true, force: true });
    mkdirSync(idx(repo));
  };
  const model = fileURLToPath(new URL("./fixtures/embed-model", import.meta.url));

  it("is not written through, whether it leaves the repository or not", () => {
    const repo = freshRepo();
    const outside = join(repo, "..", "outside.txt");
    const inside = join(repo, "mine.md");
    emptyIndex(repo);
    const cases = [
      ["graph.json", outside, outside],
      ["freshness.json", outside, outside],
      ["symbols.json", join("..", "mine.md"), inside],
      ["cache.json", join(repo, "..", "new.txt"), undefined],
      ["embeddings.bin", join("..", "mine.md"), inside],
    ] as const;
    for (const [name, target, file] of cases) {
      if (file) writeFileSync(file, "mine\n");
      symlinkSync(target, idx(repo, name));
      const commands = [["index", "--repo", repo, "--out", idx(repo)]];
      if (name === "graph.json") commands.push(["graph", "--repo", repo, "--out", idx(repo, name)]);
      if (name === "embeddings.bin") commands.push(["embed", "build", "--repo", repo, "--out", idx(repo)]);
      for (const command of commands) {
        const res = run(command, { ...ENV, CODEINDEX_EMBED_DIR: model });
        expect(res.status).toBe(2);
        expect(res.stderr).toContain(`${idx(repo, name)} is a symbolic link, to ${target}`);
        if (file) expect(readFileSync(file, "utf8")).toBe("mine\n");
        expect(existsSync(join(repo, "..", "new.txt"))).toBe(false);
        expect(readdirSync(idx(repo))).toEqual([name]);
      }
      rmSync(idx(repo, name));
    }
  });

  it("is refused in an --out outside the repository too", () => {
    const repo = freshRepo();
    const out = join(repo, "..", "out");
    mkdirSync(join(out, "data"), { recursive: true });
    symlinkSync(join("data", "graph.json"), join(out, "graph.json"));
    expect(run(["index", "--repo", repo, "--out", out]).status).toBe(2);
    expect(readdirSync(join(out, "data"))).toEqual([]);
  });

  it("does not matter for the index folder itself, which may be one", () => {
    const repo = freshRepo();
    const elsewhere = join(repo, "..", "elsewhere");
    rmSync(idx(repo), { recursive: true, force: true });
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, idx(repo), "dir");
    index(repo);
    expect(lstatSync(idx(repo)).isSymbolicLink()).toBe(true);
    expect(readdirSync(elsewhere)).toEqual(expect.arrayContaining(["cache.json", "graph.json", "symbols.json"]));
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
  });

  // The temporary name was `<file>.tmp-<pid>`: a repository could hold a link
  // for each likely pid, and it was opened, followed and renamed over the file.
  it("is no way in under a temporary file's name", () => {
    const repo = freshRepo();
    emptyIndex(repo);
    const outside = join(repo, "..", "outside.txt");
    writeFileSync(outside, "mine\n");
    // Loaded before the CLI, in the same process: it knows the pid.
    const plant = join(repo, "..", "plant.mjs");
    writeFileSync(
      plant,
      `import { symlinkSync } from "node:fs";\nfor (const name of ["graph.json", "symbols.json", "cache.json", "freshness.json"]) symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(idx(repo))} + "/" + name + ".tmp-" + process.pid);\n`,
    );
    const res = spawnSync(process.execPath, ["--import", pathToFileURL(plant).href, CLI, "index", "--repo", repo, "--out", idx(repo)], { encoding: "utf8", env: ENV });
    expect(res.status).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("mine\n");
    for (const name of ["graph.json", "symbols.json", "cache.json", "freshness.json"]) expect(lstatSync(idx(repo, name)).isFile()).toBe(true);
    const bin = join(idx(repo), "embed-cache", "endpoint-1.bin");
    mkdirSync(idx(repo, "embed-cache"));
    symlinkSync(outside, `${bin}.${process.pid}.tmp`);
    expect(writeEmbeddingsFileAtomic(bin, new Uint8Array([1]))).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("mine\n");
    expect(lstatSync(bin).isFile()).toBe(true);
  });

  it("leaves a cache folder that is a link alone", () => {
    const repo = freshRepo();
    emptyIndex(repo);
    const cache = join(repo, "..", "cache");
    mkdirSync(cache);
    symlinkSync(cache, idx(repo, "embed-cache"), "dir");
    expect(writeEmbeddingsFileAtomic(join(idx(repo), "embed-cache", "endpoint-1.bin"), new Uint8Array([1]))).toBe(false);
    expect(readdirSync(cache)).toEqual([]);
  });
});

describe("a deleted file", { timeout: 60_000 }, () => {
  it("leaves the index when it was the last one of its language", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-freshness-deleted-"));
    dirs.push(repo);
    writeFileSync(join(repo, "README.md"), "# Demo\n");
    writeFileSync(join(repo, "gone.ts"), "export function gone(): void {}\n");
    index(repo);
    expect(read(repo, "symbols")).toContain("gone");
    rmSync(join(repo, "gone.ts"));
    expect(index(repo)).not.toContain("unchanged");
    read(repo, "status", "--check");
    expect(read(repo, "symbols")).toBe(read(repo, "symbols", "--no-index-cache"));
    expect(readFileSync(idx(repo, "symbols.json"), "utf8")).not.toContain("gone");
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
  });
});

describe("freshness.json", { timeout: 60_000 }, () => {
  it("is written by index with cache.json's stamps and cache.json's own stat", () => {
    const repo = freshRepo();
    index(repo);
    const fresh = readFreshness(repo)!;
    const persisted = readPersistedIndex(repo)!;
    expect(fresh.meta).toEqual({ ...persisted.meta, embed: undefined });
    expect([...fresh.files.keys()]).toEqual([...persisted.cacheMap.keys()]);
    for (const [rel, e] of persisted.cacheMap) expect(fresh.files.get(rel)).toEqual({ hash: e.hash, size: e.size, mtimeMs: e.mtimeMs });
    const st = statSync(idx(repo, "cache.json"));
    expect(fresh.cache).toEqual({ size: st.size, mtimeMs: st.mtimeMs });
    // An index that predates it gains it on the next clean `index`, and that
    // run still leaves cache.json alone.
    const written = readFileSync(idx(repo, "freshness.json"), "utf8");
    rmSync(idx(repo, "freshness.json"));
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
    expect(readFileSync(idx(repo, "freshness.json"), "utf8")).toBe(written);
    expect(statSync(idx(repo, "cache.json")).mtimeMs).toBe(st.mtimeMs);
    // A cache.json rewritten without it (an older engine's `index`) disowns it.
    appendFileSync(idx(repo, "cache.json"), " ");
    expect(readFreshness(repo)).toBeUndefined();
  });

  it("is refused whole when a key is not a repo-relative path, as cache.json is", () => {
    const repo = freshRepo();
    index(repo);
    expect(readFreshness(repo)).toBeDefined();
    const path = idx(repo, "freshness.json");
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { files: Record<string, unknown> };
    const [first] = Object.keys(parsed.files);
    parsed.files["../outside.ts"] = parsed.files[first!];
    writeFileSync(path, JSON.stringify(parsed));
    expect(readFreshness(repo)).toBeUndefined();
  });

  it("lets graph/symbols and graph-only commands answer without parsing cache.json", () => {
    const repo = freshRepo();
    index(repo);
    const symbols = readFileSync(idx(repo, "symbols.json"), "utf8");
    poisonCache(repo);
    const compact = JSON.stringify(JSON.parse(readFileSync(idx(repo, "graph.json"), "utf8"))) + "\n";
    doctorGraph(repo, compact);
    expect(read(repo, "graph")).toBe(compact);
    expect(read(repo, "symbols")).toBe(symbols);
    expect(JSON.parse(read(repo, "impact", "src/util.ts"))).toBeDefined();
    const status = JSON.parse(read(repo, "status")) as { usable: boolean; artifactsFresh: boolean };
    expect([status.usable, status.artifactsFresh]).toEqual([true, true]);
  });

  it("never vouches for stale artifacts", () => {
    const repo = freshRepo();
    index(repo);
    const at = (...args: string[]): unknown => freshArtifacts(repo, { out: idx(repo), ...Object.fromEntries(args.map((a) => [a, true])) });
    expect(at()).toBeDefined();
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(repo, "src", "util.ts"), later, later);
    expect(at()).toBeDefined(); // touched: re-hashed, same content
    expect(freshArtifacts(repo, { scope: "src" })).toBeUndefined(); // another file set
    expect(freshArtifacts(repo, { ast: false })).toBeUndefined(); // records built at the AST tier
    expect(freshArtifacts(repo, { maxCallsPerFile: 3 })).toBeUndefined();
    appendFileSync(join(repo, "src", "util.ts"), "\nexport const drifted = 1;\n");
    expect(at()).toBeUndefined();
    expect(read(repo, "symbols")).toBe(read(repo, "symbols", "--no-index-cache"));
    expect(read(repo, "symbols")).toContain("drifted");
    // A corrupt freshness.json only costs the fast path.
    index(repo);
    writeFileSync(idx(repo, "freshness.json"), "{");
    expect(readFreshness(repo)).toBeUndefined();
    expect(read(repo, "graph")).toBe(readFileSync(idx(repo, "graph.json"), "utf8"));
  });
});

// A value one side writes and the other refuses costs a rebuild on every run,
// in silence: whatever a repository holds, its index must read back.
describe("an index of unusual files", { timeout: 60_000 }, () => {
  it("is read back whole from cache.json and freshness.json, and is fresh", () => {
    const repo = freshRepo();
    const odd: Record<string, string> = {
      ["__proto__"]: "x", "constructor.md": "# c\n", "a b/é ü.ts": "export const x = 1;\n", "back\\slash.md": "# b\n", "new\nline.ts": "export function f() {}\n",
      "...md": "# dots\n", "..hidden.md": "# hidden\n", "%2Fa.md": "# percent\n", "0": "zero", "10.json": "{}\n", "empty.ts": "", "empty.md": "",
      "crlf.md": "# t\r\n\r\n[a](b)\r\n", "cr.ts": "export const a = 1;\rexport const b = 2;\r", "nul.ts": "export const n = '\0';\n",
      "cut.md": `# ${"\u{1F600}".repeat(400)}\n\n${"\u{1F600}".repeat(4000)}\n`, "Makefile": "all:\n\techo\n", "x.c": "#define A 1\n#define B(x) x\n",
    };
    for (const [rel, text] of Object.entries(odd)) {
      mkdirSync(join(repo, rel, ".."), { recursive: true });
      writeFileSync(join(repo, rel), text);
    }
    utimesSync(join(repo, "empty.md"), -86_400.5, -86_400.5); // before 1970
    utimesSync(join(repo, "empty.ts"), 0, 0);
    for (const flags of [[], ["--no-ast"], ["--max-calls", "1"], ["--max-calls", "9007199254740993"]]) {
      index(repo, ...flags);
      const persisted = readPersistedIndex(repo);
      const fresh = readFreshness(repo);
      expect(persisted?.cacheMap.has("__proto__"), String(flags)).toBe(true);
      expect(fresh?.files.size).toBe(persisted!.cacheMap.size);
      expect(fresh?.meta).toEqual({ ...persisted!.meta, embed: undefined });
      expect(persisted!.meta.extraction).toBeDefined();
      expect(JSON.parse(read(repo, "status", ...flags)), String(flags)).toMatchObject({ artifactsFresh: true, stale: [] });
      expect(index(repo, ...flags)).toContain("(unchanged — artifacts reused)");
    }
  });
});

describe("index with nothing to write", { timeout: 60_000 }, () => {
  it("is decided from freshness.json, without parsing cache.json", () => {
    const repo = freshRepo();
    index(repo);
    poisonCache(repo);
    const poisoned = readFileSync(idx(repo, "cache.json"), "utf8");
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
    expect(readFileSync(idx(repo, "cache.json"), "utf8")).toBe(poisoned); // nothing written
    // --full-hash, the escape hatch, still reads everything and repairs it.
    expect(index(repo, "--full-hash")).not.toContain("unchanged");
    expect(readPersistedIndex(repo)).toBeDefined();
  });

  it("takes the full path for anything the fastpath would write", () => {
    const repo = freshRepo();
    index(repo);
    const cacheBytes = (): string => readFileSync(idx(repo, "cache.json"), "utf8");
    const before = cacheBytes();
    // Another time, in the past: a stamp at or after the index's own write is
    // never trusted (racily clean), so a future one would be re-hashed for good.
    const touchedAt = new Date(Date.now() - 60_000);
    utimesSync(join(repo, "src", "util.ts"), touchedAt, touchedAt);
    // A touch rewrites cache.json's (size, mtime) keys, and freshness.json with it.
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
    expect(cacheBytes()).not.toBe(before);
    expect(readFreshness(repo)?.files.get("src/util.ts")?.mtimeMs).toBe(statSync(join(repo, "src", "util.ts")).mtimeMs);
    const settled = cacheBytes();
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
    expect(cacheBytes()).toBe(settled);
    // Another --max-calls: the profile changes, so the records are rebuilt.
    expect(index(repo, "--max-calls", "3")).not.toContain("unchanged");
  });
});

// A link to a file the index does not hold is dangling or not according to the
// disk alone: no record changes when an image goes, and every proof of
// freshness used to miss it.
describe("a file outside the index that a document links to", { timeout: 60_000 }, () => {
  function linkedRepo(): string {
    const repo = freshRepo();
    mkdirSync(join(repo, "assets"));
    writeFileSync(join(repo, "assets", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
    writeFileSync(join(repo, "LINKS.md"), "# Links\n\n![logo](assets/logo.png)\n\n![chart](assets/my%20chart.png)\n");
    return repo;
  }
  const dangling = (graph: Graph): string[] => graph.fileEdges.filter((e) => e.from === "LINKS.md" && e.dangling).map((e) => e.to).sort();
  const graphOf = (repo: string): Graph => JSON.parse(read(repo, "graph")) as Graph;
  const stale = (repo: string): string[] => (JSON.parse(read(repo, "status")) as { stale: string[] }).stale;
  // cache.json and freshness.json edited together, as one run would write them.
  function editIndex(repo: string, edit: (meta: Record<string, unknown>) => void): void {
    for (const name of ["cache.json", "freshness.json"]) {
      const value = JSON.parse(readFileSync(idx(repo, name), "utf8")) as Record<string, unknown>;
      edit(value);
      if (name === "freshness.json") {
        const { size, mtimeMs } = statSync(idx(repo, "cache.json"));
        value.cache = { size, mtimeMs };
      }
      writeFileSync(idx(repo, name), JSON.stringify(value) + "\n");
    }
  }

  it.each(["with freshness.json", "from cache.json alone"])("deleted or created, makes the index stale (%s)", (how) => {
    const repo = linkedRepo();
    const settle = (): void => {
      if (how === "from cache.json alone") rmSync(idx(repo, "freshness.json"));
    };
    index(repo);
    settle();
    expect(stale(repo)).toEqual([]);
    const [chart] = dangling(graphOf(repo));
    expect(dangling(graphOf(repo))).toEqual([chart]);

    rmSync(join(repo, "assets", "logo.png"));
    expect(stale(repo)).toEqual(["linked-files"]);
    expect(dangling(graphOf(repo))).toHaveLength(2);
    expect(index(repo)).not.toContain("unchanged");
    settle();
    expect(stale(repo)).toEqual([]);
    expect(dangling(JSON.parse(readFileSync(idx(repo, "graph.json"), "utf8")) as Graph)).toHaveLength(2);

    writeFileSync(join(repo, "assets", "my chart.png"), Buffer.from([0]));
    expect(stale(repo)).toEqual(["linked-files"]);
    expect(dangling(graphOf(repo))).toHaveLength(1);
    index(repo);
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
    expect(stale(repo)).toEqual([]);
  });

  it("is not vouched for by an index that never recorded it, or recorded it badly", () => {
    const repo = linkedRepo();
    const broken: unknown[] = [undefined, null, [], { present: ["assets/logo.png"] }, { present: ["../outside"], absent: [] }, { present: [1], absent: [] }];
    for (const linkTargets of broken) {
      index(repo);
      expect(stale(repo)).toEqual([]);
      editIndex(repo, (meta) => (meta.linkTargets = linkTargets));
      expect(stale(repo)).toEqual(["linked-files"]);
      expect(freshArtifacts(repo, { out: idx(repo) })).toBeUndefined();
      expect(dangling(graphOf(repo))).toHaveLength(1);
      expect(index(repo)).not.toContain("unchanged");
    }
  });

  // Links whose recorded path is not simply the one written.
  const ODD_LINKS = [
    "%2F", "%2Fa", "%2F%2Fa", "%2Fassets/logo.png", "%2e", "%2e/a", "%2e%2e/a", "a%00b", "%", "100%/a", "a%2F..%2F..%2Fb",
    "a%2F..%2Fb", "missing/", "assets/", "%2Fmissing%2F", "a\\b", "\\a", "a%5Cb", "%5Ca", "é/ü.png", "%C3%A9.png", "%FF", "/", "/a", "...", "%2e%2e%2e/a",
  ];

  it("is recorded as a path its own reader accepts, however the link spells it", () => {
    const repo = linkedRepo();
    const scan = scanRepo(repo);
    for (const from of ["LINKS.md", "docs/deep/x.md"])
      for (const link of ODD_LINKS) {
        const answers: LinkTargets = new Map();
        resolveDocLink(from, link, { ...buildResolveContext(scan), linkTargets: answers });
        expect(parseLinkTargets(JSON.parse(JSON.stringify(renderLinkTargets(answers)))), `${link} from ${from}`).toEqual(answers);
      }
  });

  it("is read from the repository root when the slash is percent-encoded, as when it is written", () => {
    const repo = linkedRepo();
    const ask = (link: string): { kind: string; asked: string[] } => {
      const linkTargets: LinkTargets = new Map();
      const { kind } = resolveDocLink("docs/deep/x.md", link, { ...buildResolveContext(scanRepo(repo)), linkTargets });
      return { kind, asked: [...linkTargets].filter(([, exists]) => exists).map(([path]) => path) };
    };
    expect(ask("%2Fassets/logo.png")).toEqual({ kind: "external", asked: ["assets/logo.png"] });
    expect(ask("%2F%2Fassets/logo.png")).toEqual({ kind: "external", asked: ["assets/logo.png"] });
    expect(ask("%2FLINKS.md")).toEqual({ kind: "resolved", asked: [] });
    // The root itself is no file to ask about.
    rmSync(join(repo, "README.md"), { force: true });
    expect(ask("%2F")).toEqual({ ...ask("/"), asked: [] });
  });

  it.each(ODD_LINKS)("leaves the index fresh when a document links to %j", (link) => {
    const repo = linkedRepo();
    writeFileSync(join(repo, "LINKS.md"), `# Links\n\n![l](${link})\n\n[l](${link})\n`);
    index(repo);
    expect(stale(repo)).toEqual([]);
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
  });

  it.each([
    [".codeindex", ".codeindex", ".codeindex/", ".codeindex/graph.json", ".codeindex/cache.json", ".codeindex/freshness.json", ".codeindex/embeddings.bin"],
    ["docs/idx", "docs", "docs/idx/symbols.json", "docs/idx/embeddings.bin"],
    [".", "graph.json", "freshness.json", "embeddings.bin"],
  ])("leaves the index fresh when it is the index itself (--out %s)", (out, ...links) => {
    const repo = linkedRepo();
    writeFileSync(join(repo, "LINKS.md"), `# Links\n\n${links.map((l) => `[l](${l})`).join("\n\n")}\n`);
    const again = (): string => cli(["index", "--repo", repo, "--out", join(repo, out)]).stderr;
    const status = (): { stale: string[] } => JSON.parse(read(repo, "status", "--index", out)) as { stale: string[] };
    again();
    expect(status().stale).toEqual([]);
    expect(dangling(JSON.parse(readFileSync(join(repo, out, "graph.json"), "utf8")) as Graph)).toEqual(links.filter((l) => l.endsWith("embeddings.bin")));
    expect(again()).toContain("(unchanged — artifacts reused)");
  });

  it("leaves the index fresh when it is the index itself, reached through another folder name", () => {
    const repo = linkedRepo();
    const alias = join(repo, "..", "alias");
    symlinkSync(repo, alias, "dir");
    symlinkSync(join(repo, "docs"), join(repo, "manual"), "dir");
    writeFileSync(join(repo, "LINKS.md"), "# Links\n\n[g](docs/idx/graph.json)\n\n[g](manual/idx/symbols.json)\n\n[none](docs/idx/none.json)\n");
    for (const [from, to] of [[repo, alias], [alias, repo]] as const) {
      const again = (): string => cli(["index", "--repo", from, "--out", join(to, "docs", "idx")]).stderr;
      rmSync(join(repo, "docs", "idx"), { recursive: true, force: true });
      again();
      expect(dangling(JSON.parse(readFileSync(join(repo, "docs", "idx", "graph.json"), "utf8")) as Graph)).toEqual(["docs/idx/none.json"]);
      expect(again()).toContain("(unchanged — artifacts reused)");
    }
  });

  it("leaves the index fresh when it is a link to the index itself", () => {
    const repo = linkedRepo();
    symlinkSync(join(".codeindex", "graph.json"), join(repo, "graph.json"));
    symlinkSync("nowhere", join(repo, "lost.json"));
    symlinkSync("loop.json", join(repo, "loop.json"));
    writeFileSync(join(repo, "LINKS.md"), "# Links\n\n[g](graph.json)\n\n[l](lost.json)\n\n[o](loop.json)\n");
    index(repo);
    expect(dangling(graphOf(repo))).toEqual(["loop.json", "lost.json"]);
    read(repo, "status", "--check");
    expect(index(repo)).toContain("(unchanged — artifacts reused)");
  });

  it("is reported missing however long its path is", () => {
    const repo = linkedRepo();
    const path = `${"a/".repeat(15_000)}x.png`;
    writeFileSync(join(repo, "LINKS.md"), `# Links\n\n[missing](${path})\n`);
    index(repo);
    expect(dangling(graphOf(repo))).toEqual([path]);
    expect(realPath(join(repo, path))).toBe(join(realpathSync(repo), path));
  });

  it("leaves the index fresh when it is the embeddings.bin a run with a model writes", () => {
    const repo = linkedRepo();
    writeFileSync(join(repo, "LINKS.md"), "# Links\n\n[e](.codeindex/embeddings.bin)\n");
    const again = (): string => cli(["index", "--repo", repo, "--out", idx(repo)], { ...ENV, CODEINDEX_EMBED_DIR: fileURLToPath(new URL("./fixtures/embed-model", import.meta.url)) }).stderr;
    expect(again()).toContain("embeddings.bin");
    expect(dangling(JSON.parse(readFileSync(idx(repo, "graph.json"), "utf8")) as Graph)).toEqual([]);
    expect(again()).toContain("(unchanged — artifacts reused)");
  });

  it("is asked for again by a session, whether it built the graph or read it", () => {
    for (const indexed of [false, true]) {
      const repo = linkedRepo();
      if (indexed) index(repo);
      const first = getArtifacts(repo);
      expect(dangling(first.graph)).toHaveLength(1);
      expect(getArtifacts(repo).graph).toBe(first.graph); // nothing moved: the same objects
      rmSync(join(repo, "assets", "logo.png"));
      expect(dangling(getArtifacts(repo).graph)).toHaveLength(2);
      writeFileSync(join(repo, "assets", "logo.png"), Buffer.from([0]));
      expect(dangling(getArtifacts(repo).graph)).toHaveLength(1);
    }
  });
});
