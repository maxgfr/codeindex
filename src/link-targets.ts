// What the disk answered about the files a document links to and the index does
// not hold: an image, a PDF, a file the walk skips. Such a link is "external"
// while its target exists and dangling once it is gone, so graph.json depends
// on files that no record describes. The scan keeps every answer it was given
// (RepoScan.linkTargets), `index` persists them, and whoever wants to reuse
// what was built from them asks the disk again: the artifacts stand only while
// every answer does.
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { byStr } from "./sort.js";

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
    exists = outputs?.has(path) || existsSync(join(root, path));
    answers?.set(path, exists);
  }
  return exists;
}

// What an `index` into `out` is about to write, and the directories down to it,
// repo-relative. A README that links to `.codeindex/graph.json` was answered
// "absent" by the very run that then created it: the index was stale as soon as
// it was written, until a second run. Only the files every run writes:
// embeddings.bin needs a model.
export function indexOutputs(root: string, out: string): ReadonlySet<string> {
  const down = relative(root, out);
  const paths = new Set<string>();
  if (down === ".." || down.startsWith(`..${sep}`) || isAbsolute(down)) return paths; // outside the repo
  const segments = down === "" ? [] : down.split(sep);
  for (let i = 1; i <= segments.length; i++) paths.add(segments.slice(0, i).join("/"));
  for (const name of ["graph.json", "symbols.json", "cache.json", "freshness.json"]) paths.add([...segments, name].join("/"));
  return paths;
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
