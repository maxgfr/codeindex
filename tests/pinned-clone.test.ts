import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CACHE, clonePinned } from "./real-repos.js";

// The pinned corpus is cached by directory, so a clone that failed must leave
// nothing a later call would take for the repository: when an upstream went
// private, the empty `.git` it left made the next assertions index nothing and
// report "no typescript symbols extracted" in place of the fetch error.
// Offline: git is told to read https://github.com/ from a local directory.
type Clone = (repo: { slug: string; sha: string }) => string;
const bench = (await import(/* @vite-ignore */ new URL("../scripts/bench/repos.mjs", import.meta.url).href)) as unknown as { clonePinned: Clone };

describe.each<[string, Clone]>([
  ["tests/real-repos.ts", clonePinned],
  ["scripts/bench/repos.mjs", bench.clonePinned],
])("clonePinned in %s", (label, clone) => {
  const owner = `pinned-clone-test-${label.endsWith(".ts") ? "e2e" : "bench"}`;
  const env = { ...process.env };
  let hub: string;
  let sha: string;
  beforeAll(() => {
    hub = mkdtempSync(join(tmpdir(), "ci-pinned-clone-"));
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${pathToFileURL(hub).href}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" });
    const repo = join(hub, owner, "there");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    // commit-tree, not commit: it never signs, whatever the user's config says.
    sha = git("commit-tree", "-m", "one", git("write-tree").trim()).trim();
    git("update-ref", "HEAD", sha);
  });
  const cached = (name: string) => join(CACHE, `${owner}__${name}@${sha.slice(0, 12)}`);
  afterEach(() => {
    for (const name of ["there", "gone"]) for (const suffix of ["", ".partial"]) rmSync(cached(name) + suffix, { recursive: true, force: true });
  });
  afterAll(() => {
    for (const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    rmSync(hub, { recursive: true, force: true });
  });

  it("clones once, into the cache", () => {
    const dir = clone({ slug: `${owner}/there`, sha });
    expect(dir).toBe(cached("there"));
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(existsSync(`${dir}.partial`)).toBe(false);
    expect(clone({ slug: `${owner}/there`, sha })).toBe(dir);
  });

  it("throws again on a second call for a repository that cannot be fetched", () => {
    expect(() => clone({ slug: `${owner}/gone`, sha })).toThrow(/fetch/);
    expect(existsSync(cached("gone"))).toBe(false);
    expect(() => clone({ slug: `${owner}/gone`, sha })).toThrow(/fetch/);
  });
});
