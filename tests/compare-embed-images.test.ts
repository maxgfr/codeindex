// scripts/compare-embed-images.mjs decides whether an update of the embedding
// image may ship. Docker is a stub here: it names two images and points both at
// a local server.
import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/compare-embed-images.mjs", import.meta.url));

async function compare(vectors: (texts: string[]) => unknown): Promise<{ status: number; output: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      res.end(req.url === "/embed" ? JSON.stringify({ vectors: vectors((JSON.parse(body) as { texts: string[] }).texts) }) : "{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const bin = mkdtempSync(join(tmpdir(), "ci-compare-images-"));
  const port = (server.address() as AddressInfo).port;
  writeFileSync(join(bin, "docker"), `#!/bin/sh\ncase "$1" in\n  image) echo "id-of-$3" ;;\n  run) echo container ;;\n  port) echo "127.0.0.1:${port}" ;;\nesac\n`);
  chmodSync(join(bin, "docker"), 0o755);
  try {
    return await new Promise((resolve) => {
      const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
      execFile(process.execPath, [SCRIPT, "old", "new"], { encoding: "utf8", env }, (err, stdout, stderr) =>
        resolve({ status: err ? Number(err.code) : 0, output: stdout + stderr }),
      );
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(bin, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("compare-embed-images", () => {
  it("passes two images that give every text the same vector", async () => {
    const { status, output } = await compare((texts) => texts.map((t) => [t.length + 1, 1]));
    expect(output).toMatch(/: 34 vectors, 34 identical, lowest cosine /);
    expect(status).toBe(0);
  });

  it("fails when one text has a vector without a direction, whatever comes after it", async () => {
    let asked = 0;
    // The candidate answers after the reference: its first vector is all zeros.
    const { status, output } = await compare((texts) => texts.map(() => (asked++ === 34 ? [0, 0] : [1, 1])));
    expect(output).toContain("MOVED NaN");
    expect(status).toBe(1);
  });

  it.each([
    ["none", () => []],
    ["one missing", (texts: string[]) => texts.slice(1).map(() => [1])],
    ["an empty one", (texts: string[]) => texts.map(() => [])],
    ["no list", () => undefined],
    ["one that holds no number", (texts: string[]) => texts.map(() => [null])],
  ])("fails when an image answers %s", async (_what, vectors) => {
    const { status, output } = await compare(vectors);
    expect(output).toContain("old: /embed did not answer one vector per text");
    expect(status).toBe(1);
  });
});
