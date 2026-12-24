import { randomUUID } from "node:crypto";
import { lstatSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Writing the files of an index. They sit in a folder of the repository, and a
// repository can come with anything there: `.codeindex/graph.json` as a link to
// a file of the user's. Nothing here writes through a link.

/** What a file is to hold: all of it, or its text in pieces, for one longer than a string can be. */
export type FileData = string | Uint8Array | (() => Iterable<string>);

function writeData(path: string, data: FileData, flag: "w" | "wx"): void {
  if (typeof data !== "function") return writeFileSync(path, data, { flag });
  writeFileSync(path, "", { flag });
  for (const piece of data()) writeFileSync(path, piece, { flag: "a" });
}

// Replace `path` in one step: a temporary file beside it, renamed over it
// (atomic on POSIX), so a reader polling it sees the old bytes or the new ones.
// The temporary file is created, never opened: its name cannot be known, and
// what already has it is refused. A rename replaces a link, it does not follow
// it.
export function replaceFile(path: string, data: FileData): void {
  // The self-index guard skips `<artifact>.tmp-*` (scan.ts), so even an --out
  // at the repo root never indexes a leftover.
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeData(temp, data, "wx");
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// No room left: a file written in place would be cut short like the temporary one.
const FULL = new Set(["ENOSPC", "EDQUOT", "EFBIG"]);

/** The same, or in place where the folder refuses the temporary file or the rename (a Windows reader holding the target open). */
export function replaceOrRewrite(path: string, data: FileData): void {
  try {
    replaceFile(path, data);
  } catch (error) {
    if (isLink(path) || FULL.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    writeData(path, data, "w");
  }
}

/** Whether `path` itself is a symbolic link, dangling or not. */
export function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/** Throws when an index file of `dir` is a link: said before the work, not after. */
export function refuseLinks(dir: string, names: readonly string[]): void {
  for (const name of names) {
    const path = join(dir, name);
    if (isLink(path)) throw new Error(`${path} is a symbolic link, to ${readlinkSync(path)}: index files are not written through a link — remove it and retry`);
  }
}
