import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceOrRewrite } from "../src/replace-file.js";

const failing = vi.hoisted(() => ({ code: "" }));

// A write that stops halfway: some bytes are in the file, then the error.
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: (path: fs.PathOrFileDescriptor, data: string, options?: fs.WriteFileOptions) => {
      if (!failing.code || (failing.code === "EACCES" && !String(path).includes(".tmp-"))) return real.writeFileSync(path, data, options);
      if (failing.code !== "EACCES") real.writeFileSync(path, data.slice(0, 5), options);
      throw Object.assign(new Error(failing.code), { code: failing.code });
    },
  };
});

describe("replaceOrRewrite", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "ci-replace-"));
  const path = join(dir, "graph.json");
  afterEach(() => {
    failing.code = "";
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  });

  it("leaves the previous file whole when the disk is full", () => {
    fs.writeFileSync(path, "previous content");
    failing.code = "ENOSPC";
    expect(() => replaceOrRewrite(path, "the new content")).toThrow("ENOSPC");
    expect(fs.readFileSync(path, "utf8")).toBe("previous content");
    expect(fs.readdirSync(dir)).toEqual(["graph.json"]);
  });

  it("writes in place where the folder takes no other file", () => {
    fs.writeFileSync(path, "previous content");
    failing.code = "EACCES";
    replaceOrRewrite(path, "the new content");
    expect(fs.readFileSync(path, "utf8")).toBe("the new content");
  });
});
