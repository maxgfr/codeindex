// What the disk answered about the files a document links to and the index does
// not hold: an image, a PDF, a file the walk skips. Such a link is "external"
// while its target exists and dangling once it is gone, so graph.json depends
// on files that no record describes. The scan keeps every answer it was given
// (RepoScan.linkTargets), `index` persists them, and whoever wants to reuse
// what was built from them asks the disk again: the artifacts stand only while
// every answer does.
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { join, parse, sep } from "node:path";
import { byStr } from "./sort.js";

const SEPARATOR = sep === "\\" ? /[\\/]/ : "/";
const MAX_PATH = 32_767; // the longest any system opens
const MAX_LINKS = 40; // as many as Linux follows: more is a loop

// Repo-relative path → whether something is there.
export type LinkTargets = Map<string, boolean>;

// As cache.json and freshness.json store them. Arrays, not an object: a link
// can be to a file named `__proto__`.
export interface PersistedLinkTargets {
  present: string[];
  absent: string[];
}

// Asked once per path, so everything derived from one scan sees one answer.
// `outputs` are there whatever the disk says: see indexOutputs.
export function linkTargetExists(root: string, path: string, answers: LinkTargets | undefined, outputs?: ReadonlySet<string>): boolean {
  let exists = answers?.get(path);
  if (exists === undefined) {
    const abs = join(root, path);
    exists = existsSync(abs) || (outputs !== undefined && outputs.has(realPath(abs)));
    answers?.set(path, exists);
  }
  return exists;
}

// The real path of what may not exist yet: a repo and its index can be spelled
// through different links to one folder (`/tmp` and `/private/tmp`), a
// document's link through a third.
//
// Read from the root down, links followed, as far as something is there: what
// comes after is kept as it is. A document may link to a path of any length, so
// neither the stack nor the disk is asked once per segment of it.
export function realPath(abs: string): string {
  try {
    return realpathSync(abs);
  } catch {
    // Not there, or a link to what is not there yet.
  }
  if (abs.length > MAX_PATH) return abs;
  let at = parse(abs).root;
  const segments = (path: string): string[] => path.split(SEPARATOR).reverse();
  const todo = segments(abs.slice(at.length));
  for (let links = 0; todo.length > 0; ) {
    const next = join(at, todo.pop()!);
    let link: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch {
      return join(next, todo.reverse().join(sep));
    }
    if (link === undefined) at = next;
    else if (++links > MAX_LINKS) return abs;
    else {
      const { root } = parse(link);
      if (root) at = root;
      todo.push(...segments(link.slice(root.length)));
    }
  }
  return at;
}

// The files an `index` into `out` is about to write, by their real paths. A
// README that links to `.codeindex/graph.json` was answered "absent" by the
// very run that then created it: the index was stale as soon as it was written,
// until a second run. Only what this run writes: embeddings.bin needs a model.
export function indexOutputs(out: string, embeddings: boolean): ReadonlySet<string> {
  const names = ["graph.json", "symbols.json", "cache.json", "freshness.json", ...(embeddings ? ["embeddings.bin"] : [])];
  return new Set(names.map((name) => realPath(join(out, name))));
}

export function linkTargetsHold(root: string, answers: ReadonlyMap<string, boolean> | undefined): boolean {
  for (const [path, exists] of answers ?? []) if (existsSync(join(root, path)) !== exists) return false;
  return true;
}

export function renderLinkTargets(answers: ReadonlyMap<string, boolean> | undefined): PersistedLinkTargets | undefined {
  if (!answers) return undefined;
  const paths = [...answers.keys()].sort(byStr);
  return { present: paths.filter((p) => answers.get(p)), absent: paths.filter((p) => !answers.get(p)) };
}

// undefined for an index written before they were recorded, and for anything
// malformed: nothing is known then, and the artifacts are rebuilt. A path is
// one the resolver would ask about, never one that leaves the repository.
export function parseLinkTargets(value: unknown): LinkTargets | undefined {
  const { present, absent } = (value ?? {}) as Record<string, unknown>;
  const isPaths = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((p) => typeof p === "string" && p !== "" && !p.startsWith("/") && !p.split("/").includes(".."));
  if (!isPaths(present) || !isPaths(absent)) return undefined;
  return new Map([...present.map((p) => [p, true] as const), ...absent.map((p) => [p, false] as const)]);
}
