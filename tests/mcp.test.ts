import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  capResponse,
  getArtifacts,
  getScan,
  memoizedEmbeddingIndex,
  memoizedEmbedModel,
  negotiateProtocol,
  scanFingerprint,
  toCacheMap,
  TOOL_PROFILES,
  TOOLS,
  profileNames,
  toolsInProfiles,
  validateArgs,
} from "../src/mcp.js";
import { parseMcpFlags } from "../src/engine-cli.js";
import { getScanParallel, sessionForgetFile, sessionInvalidate } from "../src/mcp/session.js";
import { walk } from "../src/walk.js";
import { buildIndexArtifacts } from "../src/pipeline.js";
import { headCommit } from "../src/git.js";
import { renderGraphJson } from "../src/render/graph-json.js";
import { renderSymbolsJson } from "../src/render/symbols-json.js";
import type { RepoScan } from "../src/scan.js";
import type { FileRecord, Graph, SymbolIndex } from "../src/types.js";

const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));
const ENGINE = fileURLToPath(new URL("../scripts/engine.mjs", import.meta.url));
const REPO = fileURLToPath(new URL("./fixtures/mini-repo", import.meta.url));
const MODEL_DIR = fileURLToPath(new URL("./fixtures/embed-model", import.meta.url));

interface RpcMsg {
  id?: number | string | null;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name: string; version?: string };
    tools?: { name: string }[];
    content?: { type: string; text: string }[];
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

// Drive the bundle as an MCP stdio server: send the handshake + requests,
// collect one JSON response per line, resolve when every id has answered.
// `env` overrides/extends the child's environment (e.g. CODEINDEX_EMBED_DIR
// to exercise the static embedding tier) on top of the parent's process.env.
// `argv` swaps the spawned entry point (default: the CLI's `mcp` command) —
// lets a test drive runMcpServer through a custom embedding launcher.
function mcpSession(
  requests: Record<string, unknown>[],
  env?: Record<string, string | undefined>,
  argv: string[] = [CLI, "mcp"],
): Promise<Map<number, RpcMsg>> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, argv, {
      stdio: ["pipe", "pipe", "inherit"],
      env: env ? { ...process.env, ...env } : process.env,
    });
    const expected = new Set(requests.filter((r) => r.id !== undefined).map((r) => r.id as number));
    const got = new Map<number, RpcMsg>();
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mcp timeout — got ids ${[...got.keys()].join(",")}`));
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as RpcMsg;
        if (typeof msg.id === "number") got.set(msg.id, msg);
        if (got.size === expected.size) {
          clearTimeout(timer);
          child.kill();
          resolvePromise(got);
        }
      }
    });
    child.on("error", reject);
    for (const r of requests) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n");
    child.stdin.end();
  });
}

// Every response line in the order the server wrote it, collected until the
// response with id `until` arrives. For tests about ORDER and about requests
// that must never be answered, which mcpSession (keyed by id, waiting for
// every id) cannot express.
function mcpLines(requests: Record<string, unknown>[], until: number, argv: string[] = [CLI, "mcp"]): Promise<RpcMsg[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, argv, { stdio: ["pipe", "pipe", "inherit"] });
    const lines: RpcMsg[] = [];
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mcp timeout — got ids ${lines.map((m) => m.id).join(",")}`));
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as RpcMsg;
        lines.push(msg);
        if (msg.id === until) {
          clearTimeout(timer);
          child.kill();
          resolvePromise(lines);
        }
      }
    });
    child.on("error", reject);
    child.stdin.write(requests.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n").join(""));
  });
}

// Same harness but the requests go out as ONE JSON-RPC batch array line.
function mcpBatch(requests: Record<string, unknown>[]): Promise<RpcMsg[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, "mcp"], { stdio: ["pipe", "pipe", "inherit"] });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("mcp batch timeout"));
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as RpcMsg[];
        clearTimeout(timer);
        child.kill();
        resolvePromise(msg);
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify(requests.map((r) => ({ jsonrpc: "2.0", ...r }))) + "\n");
    child.stdin.end();
  });
}

describe("MCP server", () => {
  it("does not let scan_summary cache a changed file at the regex tier", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ci-mcp-lazy-grammar-"));
    const repo = join(parent, "repo");
    cpSync(REPO, repo, { recursive: true });
    const source = join(repo, "src", "lazy.ts");
    writeFileSync(source, "export class LazyService {\n  initialMethod(): number {\n    return 1;\n  }\n}\n");
    execFileSync(process.execPath, [CLI, "index", "--repo", repo, "--out", join(repo, ".codeindex"), "--workers", "0"]);
    const child = spawn(process.execPath, [CLI, "mcp", "--repo", repo], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      const replies = await new Promise<Map<number, RpcMsg>>((resolvePromise, reject) => {
        const got = new Map<number, RpcMsg>();
        let buf = "";
        const timer = setTimeout(() => reject(new Error("lazy grammar MCP session timed out")), 15_000);
        const sendCall = (id: number, name: string, args: Record<string, unknown>): void => {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
        };
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          let newline;
          while ((newline = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, newline);
            buf = buf.slice(newline + 1);
            if (!line.trim()) continue;
            const reply = JSON.parse(line) as RpcMsg;
            if (typeof reply.id !== "number") continue;
            got.set(reply.id, reply);
            if (reply.id === 1) {
              writeFileSync(source, "export class LazyService {\n  laterMethod(): number {\n    return 2;\n  }\n}\n");
              sendCall(2, "scan_summary", {});
            } else if (reply.id === 2) {
              sendCall(3, "find_symbol", { namePath: "laterMethod" });
            } else if (reply.id === 3) {
              clearTimeout(timer);
              resolvePromise(got);
            }
          }
        });
        child.on("error", reject);
        sendCall(1, "find_symbol", { namePath: "initialMethod" });
      });
      const initial = JSON.parse(replies.get(1)!.result!.content![0]!.text) as { name: string }[];
      const later = JSON.parse(replies.get(3)!.result!.content![0]!.text) as { name: string }[];
      expect(initial.some((match) => match.name === "initialMethod")).toBe(true);
      expect(later.some((match) => match.name === "laterMethod")).toBe(true);
    } finally {
      child.kill();
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("invalidates a watched pinned session after a filesystem change", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ci-mcp-watch-"));
    const repo = join(parent, "repo");
    cpSync(REPO, repo, { recursive: true });
    const child = spawn(process.execPath, [CLI, "mcp", "--repo", repo, "--watch"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      const replies = await new Promise<Map<number, RpcMsg>>((resolvePromise, reject) => {
        const got = new Map<number, RpcMsg>();
        let buf = "";
        const timer = setTimeout(() => reject(new Error("watched MCP session timed out")), 15_000);
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          let newline;
          while ((newline = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, newline);
            buf = buf.slice(newline + 1);
            if (!line.trim()) continue;
            const reply = JSON.parse(line) as RpcMsg;
            if (typeof reply.id !== "number") continue;
            got.set(reply.id, reply);
            if (reply.id === 1) {
              writeFileSync(join(repo, "src", "watched.ts"), "export function watchedAdded(): number { return 1; }\n");
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "find_symbol", arguments: { namePath: "watchedAdded" } },
                }) + "\n",
              );
            } else if (reply.id === 2) {
              clearTimeout(timer);
              resolvePromise(got);
            }
          }
        });
        child.on("error", reject);
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "find_symbol", arguments: { namePath: "fetchData" } },
          }) + "\n",
        );
      });
      const matches = JSON.parse(replies.get(2)!.result!.content![0]!.text) as { name: string }[];
      expect(matches.some((match) => match.name === "watchedAdded")).toBe(true);
    } finally {
      child.kill();
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("refreshes git commit metadata in watch mode without a worktree change", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ci-mcp-watch-head-"));
    const repo = join(parent, "repo");
    cpSync(REPO, repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "codeindex@example.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "codeindex test"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: repo });
    const firstCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    // Prime the persisted artifacts so this covers both the in-memory graph and
    // preloadSessionLazy's memoized graph.json loader after HEAD moves.
    execFileSync(process.execPath, [CLI, "index", "--repo", repo, "--out", join(repo, ".codeindex")]);
    const child = spawn(process.execPath, [CLI, "mcp", "--repo", repo, "--watch"], { stdio: ["pipe", "pipe", "pipe"] });
    try {
      const replies = await new Promise<Map<number, RpcMsg>>((resolvePromise, reject) => {
        const got = new Map<number, RpcMsg>();
        let buf = "";
        const timer = setTimeout(() => reject(new Error("watched MCP HEAD test timed out")), 15_000);
        const requestGraph = (id: number): void => {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "graph", arguments: {} } }) + "\n");
        };
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          let newline;
          while ((newline = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, newline);
            buf = buf.slice(newline + 1);
            if (!line.trim()) continue;
            const reply = JSON.parse(line) as RpcMsg;
            if (typeof reply.id !== "number") continue;
            got.set(reply.id, reply);
            if (reply.id === 1) {
              execFileSync("git", ["commit", "--allow-empty", "-qm", "metadata only"], { cwd: repo });
              requestGraph(2);
            } else if (reply.id === 2) {
              clearTimeout(timer);
              resolvePromise(got);
            }
          }
        });
        child.on("error", reject);
        requestGraph(1);
      });
      const secondCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const firstGraph = JSON.parse(replies.get(1)!.result!.content![0]!.text) as { commit?: string };
      const secondGraph = JSON.parse(replies.get(2)!.result!.content![0]!.text) as { commit?: string };
      expect(firstGraph.commit).toBe(firstCommit);
      expect(secondGraph.commit).toBe(secondCommit);
      expect(secondGraph.commit).not.toBe(firstGraph.commit);
    } finally {
      child.kill();
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects a null JSON-RPC member without terminating the server", () => {
    const proc = spawnSync(process.execPath, [CLI, "mcp"], {
      input: 'null\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      encoding: "utf8",
    });
    expect(proc.status).toBe(0);
    const replies = proc.stdout.trim().split("\n").map((line) => JSON.parse(line) as RpcMsg);
    expect(replies[0]!.error).toMatchObject({ code: -32600 });
    expect(replies[1]!.id).toBe(1);
    expect(replies[1]!.result).toEqual({});
  });

  it("does not answer a JSON-RPC response message", () => {
    const proc = spawnSync(process.execPath, [CLI, "mcp"], {
      input: '{"jsonrpc":"2.0","id":99,"result":{}}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      encoding: "utf8",
    });
    expect(proc.status).toBe(0);
    const replies = proc.stdout.trim().split("\n").map((line) => JSON.parse(line) as RpcMsg);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.id).toBe(1);
  });

  // The read loop awaited each message before reading the next, so a ping
  // sent during a cold scan waited for the scan, and a cancellation was read
  // only after the call it cancelled had been answered.
  it("answers a ping while a tool call is still running", async () => {
    const lines = await mcpLines(
      [
        { id: 1, method: "tools/call", params: { name: "graph", arguments: { repo: REPO } } },
        { id: 2, method: "ping" },
      ],
      1,
    );
    expect(lines.map((m) => m.id)).toEqual([2, 1]);
    expect(lines[0]!.result).toEqual({});
    expect(lines[1]!.result!.isError).toBeUndefined();
  }, 20_000);

  it("never answers a cancelled call, queued or already running", async () => {
    const graph = (id: number) => ({ id, method: "tools/call", params: { name: "graph", arguments: { repo: REPO } } });
    const lines = await mcpLines(
      [
        graph(1), // running when its cancellation is read: finishes, answer dropped
        graph(2), // still queued behind 1: skipped
        { method: "notifications/cancelled", params: { requestId: 1, reason: "test" } },
        { method: "notifications/cancelled", params: { requestId: 2 } },
        // Unknown ids are ignored, and nothing is remembered for them.
        { method: "notifications/cancelled", params: { requestId: 99 } },
        { id: 3, method: "tools/call", params: { name: "scan_summary", arguments: { repo: REPO } } },
      ],
      3,
    );
    // Calls run in order, so 1 and 2 would have been answered before 3.
    expect(lines.map((m) => m.id)).toEqual([3]);
    expect(JSON.parse(lines[0]!.result!.content![0]!.text).fileCount).toBeGreaterThan(0);
  }, 20_000);

  it("keeps a batch holding a tool call in one reply array, and answers what follows first", async () => {
    const child = spawn(process.execPath, [CLI, "mcp"], { stdio: ["pipe", "pipe", "inherit"] });
    const replies: unknown[] = [];
    let buf = "";
    const done = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          replies.push(JSON.parse(buf.slice(0, nl)));
          buf = buf.slice(nl + 1);
        }
        if (replies.length === 2) resolve();
      });
    });
    child.stdin.write(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "scan_summary", arguments: { repo: REPO } } },
      ]) + "\n" + JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n",
    );
    await done;
    child.kill();
    expect(replies[0]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
    expect((replies[1] as RpcMsg[]).map((m) => m.id)).toEqual([1, 2]);
  }, 20_000);

  it("reports scan phases as progress when the call carries a progressToken", async () => {
    const call = (id: number, name: string, meta?: Record<string, unknown>) => ({
      id,
      method: "tools/call",
      params: { name, arguments: { repo: REPO }, ...(meta ? { _meta: meta } : {}) },
    });
    const lines = await mcpLines(
      [
        { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } },
        call(2, "graph", { progressToken: "p-graph" }),
        call(3, "graph"), // no token: no progress
        call(4, "churn", { progressToken: 7 }), // scan-less: nothing to report
      ],
      4,
    );
    const progress = lines.filter((m) => (m as { method?: string }).method === "notifications/progress");
    expect(progress.map((m) => (m as { params: unknown }).params)).toEqual([
      { progressToken: "p-graph", progress: 1, message: expect.stringMatching(/^walked \d+ files$/) },
      { progressToken: "p-graph", progress: 2, message: expect.stringMatching(/^scan ready: \d+ files$/) },
    ]);
    // Both arrive before the answer they belong to.
    const order = lines.map((m) => m.id ?? (m as { params: { progress: number } }).params.progress * -1);
    expect(order).toEqual([1, -1, -2, 2, 3, 4]);
  }, 20_000);

  it("withholds the progress message from a client that predates it", async () => {
    const lines = await mcpLines(
      [
        { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
        { id: 2, method: "tools/call", params: { name: "graph", arguments: { repo: REPO }, _meta: { progressToken: 1 } } },
      ],
      2,
    );
    const progress = lines.filter((m) => (m as { method?: string }).method === "notifications/progress");
    expect(progress.map((m) => (m as { params: unknown }).params)).toEqual([
      { progressToken: 1, progress: 1 },
      { progressToken: 1, progress: 2 },
    ]);
  }, 20_000);

  it("answers a request whose explicit id is null", () => {
    const proc = spawnSync(process.execPath, [CLI, "mcp"], {
      input: '{"jsonrpc":"2.0","id":null,"method":"ping"}\n',
      encoding: "utf8",
    });
    expect(proc.status).toBe(0);
    expect(JSON.parse(proc.stdout.trim())).toEqual({ jsonrpc: "2.0", id: null, result: {} });
  });

  it("rejects missing and non-directory repositories", async () => {
    const missing = join(tmpdir(), `codeindex-missing-${Date.now()}`);
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "scan_summary", arguments: { repo: missing } } },
      { id: 2, method: "tools/call", params: { name: "scan_summary", arguments: { repo: join(REPO, "README.md") } } },
    ]);
    expect(res.get(1)!.result!.isError).toBe(true);
    expect(res.get(2)!.result!.isError).toBe(true);
  });

  it("honours numeric strings accepted by the tool schema", async () => {
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "client", limit: "1" } } },
    ]);
    const hits = JSON.parse(res.get(1)!.result!.content![0]!.text) as unknown[];
    expect(hits).toHaveLength(1);
  });

  it("refuses a search limit that is not a whole number of results, instead of bending it", async () => {
    // limit 0 used to return [] in silence (the CLI rejects --limit 0), and 2.5
    // acted as 2. Neither is replaced by the default: both are refused.
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "client", limit: 0 } } },
      { id: 2, method: "tools/call", params: { name: "explain_search", arguments: { repo: REPO, query: "client", limit: 0 } } },
      { id: 3, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "client", limit: 2.5 } } },
      { id: 4, method: "tools/call", params: { name: "explain_search", arguments: { repo: REPO, query: "client", limit: "2.5" } } },
      { id: 5, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "client", limit: 2 } } },
    ]);
    for (const id of [1, 2]) {
      expect(res.get(id)!.result!.isError).toBe(true);
      expect(res.get(id)!.result!.content![0]!.text).toContain("`limit` must be at least 1");
    }
    for (const id of [3, 4]) {
      expect(res.get(id)!.result!.isError).toBe(true);
      expect(res.get(id)!.result!.content![0]!.text).toContain("`limit` must be a whole number");
    }
    expect(res.get(5)!.result!.isError).toBeUndefined();
    expect(JSON.parse(res.get(5)!.result!.content![0]!.text)).toHaveLength(2);
  });

  it("handshakes, lists tools, and executes tool calls", async () => {
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "scan_summary", arguments: { repo: REPO } } },
      { id: 4, method: "tools/call", params: { name: "grep", arguments: { repo: REPO, pattern: "func" } } },
      { id: 5, method: "tools/call", params: { name: "callers", arguments: { repo: REPO } } },
      { id: 6, method: "tools/call", params: { name: "nope", arguments: { repo: REPO } } },
      { id: 7, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "http client retry" } } },
      {
        id: 8,
        method: "tools/call",
        params: {
          name: "check_rules",
          arguments: { repo: REPO, rules: [{ name: "no-src-from-pkg", from: "pkg/**", to: "src/**" }] },
        },
      },
      { id: 9, method: "tools/call", params: { name: "embed_status", arguments: { repo: REPO } } },
      { id: 10, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "http client retry", semantic: true } } },
    ]);

    expect(res.get(1)!.result!.serverInfo!.name).toBe("codeindex");
    const toolNames = res.get(2)!.result!.tools!.map((t) => t.name);
    expect(toolNames).toEqual(["scan_summary", "graph", "symbols", "callers", "workspaces", "churn", "symbols_overview", "find_symbol", "find_references", "symbol_at", "lsp_status", "onboard", "repo_map", "hotspots", "coupling", "replace_symbol_body", "insert_after_symbol", "insert_before_symbol", "write_memory", "read_memory", "list_memories", "delete_memory", "dead_code", "duplicated_literals", "complexity", "mermaid", "grep", "search", "explain_search", "embed_status", "type_hierarchy", "implementations", "call_graph", "call_path", "impact", "neighbors", "check_rules", "resolution_report", "index_status", "delta"]);

    const summary = JSON.parse(res.get(3)!.result!.content![0]!.text) as { fileCount: number };
    expect(summary.fileCount).toBeGreaterThan(0);

    const hits = JSON.parse(res.get(4)!.result!.content![0]!.text) as { file: string }[];
    expect(hits.length).toBeGreaterThan(0);

    expect(res.get(5)!.result!.isError).toBeUndefined();
    expect(res.get(6)!.result!.isError).toBe(true);

    // semantic not requested → response is the bare ranked array, byte-compat
    // (no wrapping object, no `tier` field).
    const searchText = res.get(7)!.result!.content![0]!.text;
    expect(searchText).not.toContain('"tier"');
    const search = JSON.parse(searchText) as { file: string }[];
    expect(Array.isArray(search)).toBe(true);
    expect(search.length).toBeGreaterThan(0);
    expect(search[0]!.file).toBe("src/client.ts");

    // check_rules answers as the CLI does: the counts, then the violations.
    const report = JSON.parse(res.get(8)!.result!.content![0]!.text) as { errors: number; warnings: number; violations: unknown[] };
    expect(Array.isArray(report.violations)).toBe(true);
    expect(report.errors + report.warnings).toBe(report.violations.length);

    // embed_status: no model asset in the fixture repo → present:false, but the
    // tier reports its EMBED_VERSION regardless.
    const status = JSON.parse(res.get(9)!.result!.content![0]!.text) as { model: { present: boolean }; embedVersion: number };
    expect(status.model.present).toBe(false);
    expect(typeof status.embedVersion).toBe("number");

    // search with semantic:true and no endpoint/model configured → degrades to
    // lexical, but now REPORTS it via tier/degradedReason instead of silently.
    expect(res.get(10)!.result!.isError).toBeUndefined();
    const sem = JSON.parse(res.get(10)!.result!.content![0]!.text) as {
      results: { file: string }[];
      tier: string;
      degradedReason?: string;
    };
    expect(sem.tier).toBe("lexical");
    expect(sem.degradedReason).toMatch(/endpoint|model/i);
    expect(sem.results[0]!.file).toBe("src/client.ts");
  }, 20_000);

  it("search semantic:true with a static model fixture reports tier: static", async () => {
    const res = await mcpSession(
      [
        { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
        { method: "notifications/initialized" },
        {
          id: 2,
          method: "tools/call",
          params: { name: "search", arguments: { repo: REPO, query: "http client retry", semantic: true } },
        },
      ],
      { CODEINDEX_EMBED_DIR: MODEL_DIR, CODEINDEX_EMBED_ENDPOINT: undefined },
    );

    expect(res.get(2)!.result!.isError).toBeUndefined();
    const sem = JSON.parse(res.get(2)!.result!.content![0]!.text) as {
      results: { file: string; semanticSymbol?: string }[];
      tier: string;
      degradedReason?: string;
    };
    expect(sem.tier).toBe("static");
    expect(sem.degradedReason).toBeUndefined();
    expect(sem.results.length).toBeGreaterThan(0);
  }, 20_000);

  it("semantic:true honours exact and explain, degraded or fused, like plain search", async () => {
    const call = (id: number, args: Record<string, unknown>) => ({
      id,
      method: "tools/call",
      params: { name: "search", arguments: { repo: REPO, query: "htpclient", ...args } },
    });
    const init = [
      { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
      { method: "notifications/initialized" },
    ];
    const text = (r: Map<number, RpcMsg>, id: number) => JSON.parse(r.get(id)!.result!.content![0]!.text) as Record<string, unknown>;
    // Degraded: no model, no endpoint.
    const none = await mcpSession(
      [...init, call(2, { exact: true }), call(3, { semantic: true, exact: true }), call(4, { semantic: true }), call(5, { semantic: true, explain: true }), call(6, { explain: true })],
      { CODEINDEX_EMBED_DIR: undefined, CODEINDEX_EMBED_ENDPOINT: undefined },
    );
    expect(text(none, 2)).toEqual([]);
    expect(text(none, 3)).toMatchObject({ results: [], tier: "lexical" });
    expect((text(none, 4).results as { bridgedOnly?: true }[]).every((r) => r.bridgedOnly)).toBe(true);
    const explained = text(none, 5);
    expect(explained.tier).toBe("lexical");
    expect(explained.explain).toEqual(text(none, 6).explain);
    // Fused: the static fixture model.
    const fused = await mcpSession([...init, call(2, { semantic: true, exact: true, explain: true })], {
      CODEINDEX_EMBED_DIR: MODEL_DIR,
      CODEINDEX_EMBED_ENDPOINT: undefined,
    });
    const body = text(fused, 2) as { tier: string; results: { bridgedOnly?: true }[]; explain: { resultCount: number; semanticOnlyResults: number } };
    expect(body.tier).toBe("static");
    expect(body.results.some((r) => r.bridgedOnly)).toBe(false);
    expect(body.explain).toMatchObject({ resultCount: body.results.length, semanticOnlyResults: body.results.length });
  }, 20_000);

  it("a broken model.json degrades search to lexical with a reason, and embed_status reports the error", async () => {
    const badDir = mkdtempSync(join(tmpdir(), "ci-mcp-badmodel-"));
    writeFileSync(join(badDir, "model.json"), '{"modelId":"x"}');
    try {
      const res = await mcpSession(
        [
          { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
          { method: "notifications/initialized" },
          { id: 2, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "http client retry", semantic: true } } },
          { id: 3, method: "tools/call", params: { name: "embed_status", arguments: { repo: REPO } } },
        ],
        { CODEINDEX_EMBED_DIR: badDir, CODEINDEX_EMBED_ENDPOINT: undefined },
      );
      expect(res.get(2)!.result!.isError).toBeUndefined();
      const sem = JSON.parse(res.get(2)!.result!.content![0]!.text) as { results: { file: string }[]; tier: string; degradedReason?: string };
      expect(sem.tier).toBe("lexical");
      expect(sem.degradedReason).toMatch(/^static model unusable: embed model: bad dim undefined in .*model\.json$/);
      expect(sem.results[0]!.file).toBe("src/client.ts");
      expect(res.get(3)!.result!.isError).toBeUndefined();
      const status = JSON.parse(res.get(3)!.result!.content![0]!.text) as { mode: string; model: { present: boolean; error?: string } };
      expect(status.mode).toBe("none");
      expect(status.model).toMatchObject({ present: true, error: expect.stringMatching(/bad dim undefined/) });
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("search semantic:true with a configured but unreachable endpoint reports tier: lexical with the failure reason", async () => {
    // A URL guaranteed to refuse connections: bind a port, then free it.
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const deadUrl = `http://127.0.0.1:${port}`;

    const res = await mcpSession(
      [
        { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
        { method: "notifications/initialized" },
        {
          id: 2,
          method: "tools/call",
          params: { name: "search", arguments: { repo: REPO, query: "http client retry", semantic: true } },
        },
      ],
      { CODEINDEX_EMBED_ENDPOINT: deadUrl, CODEINDEX_EMBED_DIR: undefined },
    );

    expect(res.get(2)!.result!.isError).toBeUndefined();
    const sem = JSON.parse(res.get(2)!.result!.content![0]!.text) as {
      results: { file: string }[];
      tier: string;
      degradedReason?: string;
    };
    // Distinct from the "nothing configured" reason — this one carries the
    // actual (short) failure, an endpoint that IS configured but unreachable.
    expect(sem.tier).toBe("lexical");
    expect(sem.degradedReason).toBeDefined();
    expect(sem.degradedReason).toMatch(/embedding endpoint failed/i);
    expect(sem.results[0]!.file).toBe("src/client.ts");
  }, 20_000);

  it("embed_status and a failed semantic search show no credentials of the endpoint URL", async () => {
    const res = await mcpSession(
      [
        { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
        { method: "notifications/initialized" },
        { id: 2, method: "tools/call", params: { name: "embed_status", arguments: { repo: REPO } } },
        { id: 3, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "http client retry", semantic: true } } },
      ],
      { CODEINDEX_EMBED_ENDPOINT: "http://user:hunter2@127.0.0.1:1/?key=t0k3n", CODEINDEX_EMBED_DIR: undefined },
    );
    const texts = [2, 3].map((id) => res.get(id)!.result!.content![0]!.text);
    expect(JSON.parse(texts[0]!)).toMatchObject({ endpoint: "http://***@127.0.0.1:1/?key=***", endpointReachable: false });
    expect(JSON.parse(texts[1]!)).toMatchObject({ tier: "lexical", degradedReason: expect.stringMatching(/^embedding endpoint failed: /) });
    expect(texts.join()).not.toMatch(/user:|hunter2|t0k3n/);
  }, 20_000);

  it("answers every member of a JSON-RPC batch", async () => {
    const res = await mcpBatch([
      { id: 1, method: "ping" },
      { id: 2, method: "tools/list" },
    ]);
    expect(Array.isArray(res)).toBe(true);
    expect(res).toHaveLength(2);
    expect(res.find((reply) => reply.id === 1)!.result).toEqual({});
    expect(res.find((reply) => reply.id === 2)!.result!.tools!.length).toBeGreaterThan(0);
  }, 20_000);

  it("is initialized once: a second initialize is refused, the first negotiation stands", async () => {
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { id: 2, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
      { id: 3, method: "tools/list" },
    ]);
    expect(res.get(1)!.result!.protocolVersion).toBe("2025-06-18");
    expect(res.get(2)!.error).toEqual({ code: -32600, message: "invalid request: the session is already initialized" });
    // Still the 2025-06-18 tool list: titles come with it.
    expect((res.get(3)!.result!.tools as { title?: string }[]).every((t) => typeof t.title === "string")).toBe(true);
  }, 20_000);

  it("answers a notification's method sent with an id, and still does what it asks", async () => {
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
      { id: 2, method: "notifications/cancelled", params: { requestId: 99 } },
      { id: 3, method: "notifications/initialized" },
      { id: 4, method: "ping" },
    ]);
    expect(res.get(2)!.error).toEqual({ code: -32600, message: "invalid request: notifications/cancelled is a notification and carries no id" });
    expect(res.get(3)!.error!.code).toBe(-32600);
    expect(res.get(4)!.result).toEqual({});
  }, 20_000);

  it("refuses a message past the size limit without holding it, and goes on", async () => {
    // 65 MiB of one line, then an ordinary request.
    const child = spawn(process.execPath, [CLI, "mcp"], { stdio: ["pipe", "pipe", "inherit"] });
    const replies: RpcMsg[] = [];
    let buf = "";
    const done = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) replies.push(JSON.parse(line) as RpcMsg);
          if (replies.length === 2) resolve();
        }
      });
    });
    const block = "x".repeat(1024 * 1024);
    for (let i = 0; i < 65; i++) child.stdin.write(block);
    child.stdin.write("\n" + JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
    await done;
    child.kill();
    expect(replies[0]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(replies[0]!.error!.message).toMatch(/a message is limited to 67108864 characters/);
    expect(replies[1]).toMatchObject({ id: 7, result: {} });
  }, 60_000);
});

// --- Fix C: embedding index memoization -------------------------------------

// Minimal hand-built RepoScan (bm25.test.ts/embed.test.ts style): scanFingerprint
// only reads rel + hash, so a bare-bones FileRecord isolates its behavior.
function fingerprintFile(rel: string, hash: string): FileRecord {
  return { rel, ext: ".ts", size: 0, lines: 1, hash, kind: "code", lang: "typescript", headings: [], symbols: [], refs: [] };
}
function fingerprintScanOf(files: FileRecord[]): RepoScan {
  return { root: "/repo", files, languages: {}, docText: new Map(), mtimes: new Map(), capped: false, excluded: 0, contentUnchanged: false, cacheDirty: true };
}

describe("scanFingerprint", () => {
  it("is stable for identical (rel, hash) pairs and changes on edit/add/remove", () => {
    const a = fingerprintScanOf([fingerprintFile("a.ts", "h1"), fingerprintFile("b.ts", "h2")]);
    const aAgain = fingerprintScanOf([fingerprintFile("a.ts", "h1"), fingerprintFile("b.ts", "h2")]);
    expect(scanFingerprint(a)).toBe(scanFingerprint(aAgain));

    const edited = fingerprintScanOf([fingerprintFile("a.ts", "h1-edited"), fingerprintFile("b.ts", "h2")]);
    expect(scanFingerprint(edited)).not.toBe(scanFingerprint(a));

    const added = fingerprintScanOf([fingerprintFile("a.ts", "h1"), fingerprintFile("b.ts", "h2"), fingerprintFile("c.ts", "h3")]);
    expect(scanFingerprint(added)).not.toBe(scanFingerprint(a));

    const removed = fingerprintScanOf([fingerprintFile("a.ts", "h1")]);
    expect(scanFingerprint(removed)).not.toBe(scanFingerprint(a));
  });
});

describe("memoizedEmbeddingIndex (single-entry cache)", () => {
  it("reuses the cached index across calls with the same key — build runs once", async () => {
    const scan = fingerprintScanOf([fingerprintFile("a.ts", "h1")]);
    let calls = 0;
    const build = () => {
      calls++;
      return { embedVersion: 1, modelId: "m", dim: 1, records: [] };
    };
    const i1 = await memoizedEmbeddingIndex({ mode: "static", identity: "unit-a", scan }, build);
    const i2 = await memoizedEmbeddingIndex({ mode: "static", identity: "unit-a", scan }, build);
    expect(calls).toBe(1);
    expect(i2).toBe(i1); // same cached object, not a fresh build
  });

  it("rebuilds when the scan fingerprint changes (a file was edited/added/removed)", async () => {
    const scan = fingerprintScanOf([fingerprintFile("a.ts", "h1")]);
    let calls = 0;
    const build = () => {
      calls++;
      return { embedVersion: 1, modelId: "m", dim: 1, records: [] };
    };
    const i1 = await memoizedEmbeddingIndex({ mode: "static", identity: "unit-b", scan }, build);
    const changed = fingerprintScanOf([fingerprintFile("a.ts", "h1-changed")]);
    const i2 = await memoizedEmbeddingIndex({ mode: "static", identity: "unit-b", scan: changed }, build);
    expect(calls).toBe(2);
    expect(i2).not.toBe(i1);
  });

  it("rebuilds when mode/identity changes even though the scan is unchanged", async () => {
    const scan = fingerprintScanOf([fingerprintFile("a.ts", "h1")]);
    let calls = 0;
    const build = () => {
      calls++;
      return { embedVersion: 1, modelId: "m", dim: 1, records: [] };
    };
    await memoizedEmbeddingIndex({ mode: "static", identity: "unit-c-static", scan }, build);
    await memoizedEmbeddingIndex({ mode: "endpoint", identity: "unit-c-endpoint", scan }, build);
    expect(calls).toBe(2);
  });

  it("never caches a failed build — the next call retries from scratch", async () => {
    const scan = fingerprintScanOf([fingerprintFile("a.ts", "h1")]);
    let calls = 0;
    const build = () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return { embedVersion: 1, modelId: "m", dim: 1, records: [] };
    };
    await expect(memoizedEmbeddingIndex({ mode: "static", identity: "unit-d", scan }, build)).rejects.toThrow("boom");
    expect(calls).toBe(1);
    const index = await memoizedEmbeddingIndex({ mode: "static", identity: "unit-d", scan }, build);
    expect(calls).toBe(2);
    expect(index.dim).toBe(1);
  });
});

describe("memoizedEmbedModel (single-entry static-model cache)", () => {
  const modelJson = (modelId: string) => JSON.stringify({ modelId, dim: 1, vocab: ["a"], weights: [[1]] });

  it("same (dir, mtime, size) returns the SAME parsed instance — no re-read", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-model-memo-"));
    writeFileSync(join(dir, "model.json"), modelJson("memo-same"));
    const m1 = memoizedEmbedModel(dir);
    const m2 = memoizedEmbedModel(dir);
    expect(m1?.modelId).toBe("memo-same");
    expect(m2).toBe(m1); // cached object, not a fresh parse
  });

  it("an in-place re-pull (changed model.json) invalidates the cache and reloads", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-model-memo-"));
    writeFileSync(join(dir, "model.json"), modelJson("memo-v1"));
    const m1 = memoizedEmbedModel(dir);
    // A different byte length changes the size component of the key, so the
    // cache invalidates even where the filesystem's mtime granularity is coarse.
    writeFileSync(join(dir, "model.json"), modelJson("memo-v2-longer"));
    const m2 = memoizedEmbedModel(dir);
    expect(m1?.modelId).toBe("memo-v1");
    expect(m2?.modelId).toBe("memo-v2-longer");
    expect(m2).not.toBe(m1);
  });

  it("returns undefined when the dir has no model.json (the not-present case)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-model-memo-"));
    expect(memoizedEmbedModel(dir)).toBeUndefined();
  });

  it("never caches a failed load — the throw propagates, then a now-valid file loads", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-model-memo-"));
    writeFileSync(join(dir, "model.json"), "{ this is not JSON");
    expect(() => memoizedEmbedModel(dir)).toThrow();
    writeFileSync(join(dir, "model.json"), modelJson("memo-recovered"));
    expect(memoizedEmbedModel(dir)?.modelId).toBe("memo-recovered");
  });
});

interface EmbedMock {
  url: string;
  calls: number;
  // What every text embeds to: change it to put another MODEL behind the same URL.
  vector: number[]; // count of POST /embed requests received
  texts: string[][]; // the texts of each POST, in arrival order
  close: () => Promise<void>;
}

// Minimal in-process embedding endpoint: answers every /embed POST with a
// throwaway vector and counts requests, so a test can prove the MCP server
// memoizes the corpus index (one POST for the whole corpus, however many
// searches follow) instead of re-embedding it on every `search` call.
async function startEmbedMock(): Promise<EmbedMock> {
  const mock: EmbedMock = { url: "", calls: 0, texts: [], vector: [1, 0], close: async () => {} };
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/embed") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        mock.calls++;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { texts: string[] };
        mock.texts.push(body.texts);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ vectors: body.texts.map(() => mock.vector) }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  mock.url = `http://127.0.0.1:${port}`;
  mock.close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    });
  return mock;
}

// A staged MCP session: unlike mcpSession (fires all requests up front, one
// shot), this awaits each response before sending the next — so a test can
// mutate the repo on disk BETWEEN two tool calls against the SAME long-lived
// server process, which is exactly the scenario memoization must invalidate.
// It performs the MCP handshake on spawn (issue #12), mirroring what
// mcpSession callers send: initialize + notifications/initialized, with every
// call() gated on the initialize response.
function mcpStagedSession(env: Record<string, string | undefined>): {
  call: (id: number, name: string, args: Record<string, unknown>) => Promise<RpcMsg>;
  close: () => void;
} {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, ...env },
  });
  const waiters = new Map<number, (msg: RpcMsg) => void>();
  let buf = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as RpcMsg;
      if (typeof msg.id === "number") {
        const waiter = waiters.get(msg.id);
        if (waiter) {
          waiters.delete(msg.id);
          waiter(msg);
        }
      }
    }
  });
  const send = (msg: Record<string, unknown>) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  // Handshake up front. id 0 is collision-free: staged-suite call ids start
  // at 1. call() awaits the id-0 response, so the first tool call can only
  // resolve against an initialized server.
  const ready = new Promise<void>((resolve) => {
    waiters.set(0, () => resolve());
  });
  send({ id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } });
  send({ method: "notifications/initialized" });
  return {
    call: async (id, name, args) => {
      await ready;
      return new Promise<RpcMsg>((resolve) => {
        waiters.set(id, resolve);
        send({ id, method: "tools/call", params: { name, arguments: args } });
      });
    },
    close: () => {
      child.stdin.end();
      child.kill();
    },
  };
}

describe("MCP search — embedding index memoization (endpoint tier)", () => {
  let mock: EmbedMock | undefined;
  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it("two successive semantic searches on unchanged repo state build the corpus index once", async () => {
    mock = await startEmbedMock();
    const session = mcpStagedSession({ CODEINDEX_EMBED_ENDPOINT: mock.url, CODEINDEX_EMBED_DIR: undefined });
    try {
      const first = await session.call(1, "search", { repo: REPO, query: "http client retry", semantic: true });
      const firstBody = JSON.parse(first.result!.content![0]!.text) as { tier: string };
      expect(firstBody.tier).toBe("endpoint");
      const callsAfterFirst = mock.calls; // 1 corpus-build POST + 1 query POST

      const second = await session.call(2, "search", { repo: REPO, query: "auth token", semantic: true });
      const secondBody = JSON.parse(second.result!.content![0]!.text) as { tier: string };
      expect(secondBody.tier).toBe("endpoint");

      // Same repo state → the corpus index is memoized: only the model check
      // and the (per-query) encode call happen again, not a corpus build.
      expect(mock.calls).toBe(callsAfterFirst + 2);
    } finally {
      session.close();
    }
  }, 20_000);

  it("a model swapped behind the same URL donates no vector: the corpus is embedded again", async () => {
    const tmpRepo = join(mkdtempSync(join(tmpdir(), "ci-mcp-model-")), "mini-repo");
    cpSync(REPO, tmpRepo, { recursive: true });
    mock = await startEmbedMock();
    const session = mcpStagedSession({ CODEINDEX_EMBED_ENDPOINT: mock.url, CODEINDEX_EMBED_DIR: undefined });
    try {
      const corpusTexts = async (id: number): Promise<number> => {
        const before = mock!.texts.length;
        await session.call(id, "search", { repo: tmpRepo, query: "http client retry", semantic: true });
        // Everything sent but the model check and the query itself.
        return mock!.texts
          .slice(before)
          .filter((batch) => !(batch.length === 1 && (batch[0] === "http client retry" || batch[0]!.startsWith("codeindex endpoint fingerprint"))))
          .flat().length;
      };
      const whole = await corpusTexts(1);
      expect(whole).toBeGreaterThan(5);
      const clientFile = join(tmpRepo, "src", "client.ts");
      // Same model, a comment appended: no unit text changed, nothing is re-sent.
      writeFileSync(clientFile, readFileSync(clientFile, "utf8") + "\n// touched\n");
      expect(await corpusTexts(2)).toBe(0);
      // Another model now answers at that URL, and NOTHING in the repository
      // changed: the memo answered from the old model's index until a file did.
      mock.vector = [0, 1];
      expect(await corpusTexts(3)).toBe(whole);
    } finally {
      session.close();
    }
  }, 30_000);

  it("editing a file between searches rebuilds the corpus index, re-sending only the units whose text changed", async () => {
    const tmpRepo = join(mkdtempSync(join(tmpdir(), "ci-mcp-memo-")), "mini-repo");
    cpSync(REPO, tmpRepo, { recursive: true });
    mock = await startEmbedMock();
    const session = mcpStagedSession({ CODEINDEX_EMBED_ENDPOINT: mock.url, CODEINDEX_EMBED_DIR: undefined });
    try {
      const search = async (id: number) => {
        const before = mock!.texts.length;
        const res = await session.call(id, "search", { repo: tmpRepo, query: "http client retry", semantic: true });
        expect((JSON.parse(res.result!.content![0]!.text) as { tier: string }).tier).toBe("endpoint");
        // Each (re)build first asks the endpoint which model it is, with one
        // fixed text: vectors are only reused under the same model.
        const sent = mock!.texts.slice(before);
        const fingerprint = sent.filter((batch) => batch.length === 1 && batch[0]!.startsWith("codeindex endpoint fingerprint"));
        fingerprints.push(fingerprint.length);
        return sent.filter((batch) => !fingerprint.includes(batch));
      };
      const fingerprints: number[] = [];
      const first = await search(1);
      // One corpus POST with every unit, then the query.
      expect(first.length).toBe(2);
      expect(first[1]).toEqual(["http client retry"]);

      // A comment append changes the file's hash (so the scan fingerprint, so
      // the memo misses) but no unit text: nothing but the query is sent.
      const clientFile = join(tmpRepo, "src", "client.ts");
      writeFileSync(clientFile, readFileSync(clientFile, "utf8") + "\n// touched\n");
      expect(await search(2)).toEqual([["http client retry"]]);

      // A new declaration is one new unit: exactly its text goes out.
      writeFileSync(clientFile, readFileSync(clientFile, "utf8") + "export function reconnectSocket(): void {}\n");
      const third = await search(3);
      expect(third.length).toBe(2);
      expect(third[0]!.length).toBe(1);
      expect(third[0]![0]).toMatch(/^reconnectSocket\n/);
      expect(third[1]).toEqual(["http client retry"]);
      // One model check per rebuild: all three searches found a changed scan.
      expect(fingerprints).toEqual([1, 1, 1]);
    } finally {
      session.close();
    }
  }, 20_000);
});

// --- T6: session-level scan + artifacts memoization --------------------------

// A private copy of the fixture per test: the session cache is a single entry
// keyed by (repo, opts), so a fresh tmp path guarantees a fresh entry.
function tmpFixtureCopy(prefix: string): string {
  const repo = join(mkdtempSync(join(tmpdir(), prefix)), "mini-repo");
  cpSync(REPO, repo, { recursive: true });
  return repo;
}

// A `git -C dir` runner with a fixed author/committer identity so `commit`
// works in any CI environment (no reliance on a global user.name/user.email).
function gitIn(dir: string): (...args: string[]) => void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@e",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@e",
  };
  return (...args: string[]) => {
    execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env });
  };
}

describe("getScan (session-level scan cache)", () => {
  it("returns the SAME RepoScan object across two calls on an unchanged repo", () => {
    const repo = tmpFixtureCopy("ci-scan-memo-");
    const s1 = getScan(repo, {});
    const s2 = getScan(repo, {});
    expect(s2).toBe(s1); // object identity — keeps the derived-structure WeakMap warm
  });

  it("a content edit between calls yields a NEW scan object reflecting the edit", () => {
    const repo = tmpFixtureCopy("ci-scan-memo-");
    const s1 = getScan(repo, {});
    const target = join(repo, "src", "client.ts");
    writeFileSync(target, readFileSync(target, "utf8") + "\n// touched\n");
    const s2 = getScan(repo, {});
    expect(s2).not.toBe(s1);
    const before = s1.files.find((f) => f.rel === "src/client.ts")!;
    const after = s2.files.find((f) => f.rel === "src/client.ts")!;
    expect(after.hash).not.toBe(before.hash);
  });

  it("an mtime-only touch (content unchanged) still returns the OLD scan object", () => {
    const repo = tmpFixtureCopy("ci-scan-memo-");
    const s1 = getScan(repo, {});
    // Bump mtime without changing a byte: the stat fastpath misses, the exact
    // content hash then PROVES the content unchanged — same object comes back.
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(repo, "src", "client.ts"), past, past);
    const s2 = getScan(repo, {});
    expect(s2).toBe(s1);
  });

  it("different scan options on the same repo are a different session key", () => {
    const repo = tmpFixtureCopy("ci-scan-memo-");
    const all = getScan(repo, {});
    const scoped = getScan(repo, { scope: "src" });
    expect(scoped).not.toBe(all);
    expect(scoped.files.every((f) => f.rel.startsWith("src/"))).toBe(true);
  });

  it("a git HEAD move with an unchanged worktree refreshes `commit` yet keeps the SAME scan object", () => {
    const repo = tmpFixtureCopy("ci-scan-gitcommit-");
    const git = gitIn(repo);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const s1 = getScan(repo, {});
    const c1 = s1.commit;
    expect(c1).toBeTruthy();
    expect(c1).toBe(headCommit(repo)); // baseline: cache primed at C1

    // Move HEAD with an EMPTY commit: a new commit object over an IDENTICAL tree,
    // no worktree file rewritten — so the stat fastpath still matches every file
    // and the next scan is contentUnchanged. `commit` (headCommit) is NOT part of
    // that stat/hash oracle, so without the refresh the old C1 would leak out.
    git("commit", "-q", "--allow-empty", "-m", "two");
    const c2 = headCommit(repo);
    expect(c2).not.toBe(c1);

    const s2 = getScan(repo, {});
    expect(s2).toBe(s1); // object identity preserved — derived WeakMap/artifacts stay warm
    expect(s2.commit).toBe(c2); // ...but the stale commit is refreshed to what a cold scanRepo reports
  });
});

describe("toCacheMap", () => {
  it("re-expresses a scan as the ScanOptions.cache shape (rel → hash/record/size/mtimeMs)", () => {
    const repo = tmpFixtureCopy("ci-cachemap-");
    const scan = getScan(repo, {});
    const map = toCacheMap(scan);
    expect(map.size).toBe(scan.files.length);
    for (const f of scan.files) {
      const entry = map.get(f.rel)!;
      expect(entry.record).toBe(f); // the record itself, not a copy
      expect(entry.hash).toBe(f.hash);
      expect(entry.size).toBe(f.size);
      expect(entry.mtimeMs).toBe(scan.mtimes.get(f.rel));
    }
  });
});

describe("getArtifacts (lazy pipeline memoized on scan identity)", () => {
  it("reuses the artifacts across calls and renders byte-identically to a fresh build on a pristine copy", () => {
    const repo = tmpFixtureCopy("ci-arts-memo-");
    const pristine = tmpFixtureCopy("ci-arts-fresh-");
    const a1 = getArtifacts(repo, {});
    const a2 = getArtifacts(repo, {});
    expect(a2).toBe(a1); // same IndexArtifacts object — pipeline ran once
    expect(a2.graph).toBe(a1.graph);
    // The memoized graph renders byte-equal to a from-scratch buildIndexArtifacts
    // on a pristine copy of the same tree (neither copy is a git repo, so the
    // graphs carry no commit) — the cache changes cost, never bytes.
    expect(renderGraphJson(a2.graph)).toBe(renderGraphJson(buildIndexArtifacts(pristine).graph));
  });

  it("a content edit drops the memoized artifacts along with the scan", () => {
    const repo = tmpFixtureCopy("ci-arts-memo-");
    const a1 = getArtifacts(repo, {});
    const target = join(repo, "src", "util.ts");
    writeFileSync(target, readFileSync(target, "utf8") + "\nexport function extraHelper(): number {\n  return 7;\n}\n");
    const a2 = getArtifacts(repo, {});
    expect(a2).not.toBe(a1);
    expect(JSON.stringify(a2.symbols.defs)).toContain("extraHelper");
  });
});

describe("MCP session cache — e2e over one long-lived server", () => {
  it("a successful edit tool call invalidates the cache: symbols_overview reflects the edit", async () => {
    const repo = tmpFixtureCopy("ci-mcp-sess-");
    const session = mcpStagedSession({});
    try {
      const before = await session.call(1, "symbols_overview", { repo, file: "src/util.ts" });
      expect(before.result!.isError).toBeUndefined();
      expect(before.result!.content![0]!.text).toContain("backoff");

      const edit = await session.call(2, "replace_symbol_body", {
        repo,
        namePath: "backoff",
        file: "src/util.ts",
        body: "export function backoffTweaked(attempt: number): number {\n  return Math.min(2000, 3 ** attempt);\n}",
      });
      expect(edit.result!.isError).toBeUndefined();

      // The pre-edit call primed the session cache against this exact repo —
      // a stale cache would still show the old symbol here.
      const after = await session.call(3, "symbols_overview", { repo, file: "src/util.ts" });
      expect(after.result!.isError).toBeUndefined();
      expect(after.result!.content![0]!.text).toContain("backoffTweaked");
    } finally {
      session.close();
    }
  }, 20_000);

  it("edit tools take `line` and `strict`, and report post-edit warnings", async () => {
    const repo = tmpFixtureCopy("ci-mcp-edit-args-");
    const file = join(repo, "src", "util.ts");
    const original = readFileSync(file, "utf8");
    const renamed = "export function backoffRenamed(attempt: number): number {\n  return attempt;\n}";
    const session = mcpStagedSession({});
    try {
      const bad = await session.call(1, "replace_symbol_body", { repo, namePath: "backoff", body: "x", line: 1.5 });
      expect(bad.result!.isError).toBe(true);
      expect(bad.result!.content![0]!.text).toContain("`line` must be a 1-based line number");

      const refused = await session.call(2, "replace_symbol_body", { repo, namePath: "backoff", file: "src/util.ts", line: 3, strict: true, body: renamed });
      expect(refused.result!.isError).toBe(true);
      expect(refused.result!.content![0]!.text).toContain("edit refused (strict), nothing written");
      expect(readFileSync(file, "utf8")).toBe(original);

      const warned = await session.call(3, "replace_symbol_body", { repo, namePath: "backoff", file: "src/util.ts", line: 3, body: renamed });
      expect(warned.result!.isError).toBeUndefined();
      expect(JSON.parse(warned.result!.content![0]!.text)).toEqual({
        file: "src/util.ts",
        startLine: 2,
        endLine: 4,
        lines: 3,
        warnings: ['"backoff" is no longer declared in lines 2-4'],
      });
      const found = await session.call(4, "find_symbol", { repo, namePath: "backoffRenamed", concise: true });
      expect(JSON.parse(found.result!.content![0]!.text)).toEqual([{ name: "backoffRenamed", kind: "function", file: "src/util.ts", line: 2 }]);
    } finally {
      session.close();
    }
  }, 20_000);

  it("two graph calls on an unchanged repo return byte-identical text", async () => {
    const session = mcpStagedSession({});
    try {
      const g1 = await session.call(1, "graph", { repo: REPO });
      const g2 = await session.call(2, "graph", { repo: REPO });
      expect(g1.result!.isError).toBeUndefined();
      const text1 = g1.result!.content![0]!.text;
      expect(text1).toContain('"schemaVersion"');
      expect(g2.result!.content![0]!.text).toBe(text1); // second render from memoized artifacts
    } finally {
      session.close();
    }
  }, 20_000);

  it("warms a language whose first file appears mid-session — no regex-tier divergence from a cold build", async () => {
    // A brand-new repo seen as TS-only at first touch: graph#1 warms ONLY the
    // typescript grammar; `go` is never loaded in this child process until a .go
    // file appears. The session cache (getScan) is explicitly built to pick up
    // mid-session file adds, so the grammar warm MUST re-derive per call — a memo
    // frozen on the repo path would leave `go` unloaded and route the new file to
    // the regex tier, diverging from a cold build on the identical on-disk state.
    const repo = mkdtempSync(join(tmpdir(), "ci-mcp-lazygrammar-"));
    writeFileSync(join(repo, "app.ts"), "export function app(): number {\n  return 1;\n}\n");

    const session = mcpStagedSession({});
    try {
      const g1 = await session.call(1, "graph", { repo });
      expect(g1.result!.isError).toBeUndefined();

      // Add a Go file mid-session. `const` has NO rule in the go regex tier
      // (src/lang/go.ts) and a struct type is kinded "type" by the AST but
      // "struct" by regex, so the two tiers produce different symbols for it.
      writeFileSync(
        join(repo, "srv.go"),
        "package srv\n\nconst MaxConns = 100\n\ntype Server struct {\n\taddr string\n}\n\nfunc (s *Server) Handle() error {\n\treturn nil\n}\n\nfunc NewServer(addr string) *Server {\n\treturn &Server{addr: addr}\n}\n",
      );

      // symbols_overview shows the mechanism directly: only the AST tier emits the
      // `const MaxConns` symbol, so its presence proves `go` was warmed on THIS
      // call — i.e. the warm re-derived the grammar set after the file appeared.
      const ov = await session.call(2, "symbols_overview", { repo, file: "srv.go" });
      expect(ov.result!.isError).toBeUndefined();
      expect(ov.result!.content![0]!.text).toContain("MaxConns");

      // The headline guarantee: the mid-session graph is byte-identical to what a
      // cold process renders on the SAME on-disk state (this test process has every
      // grammar warmed via tests/setup.ts, so buildIndexArtifacts extracts srv.go
      // via AST — the correct tier). A frozen per-repo-path warm would render
      // srv.go via regex and break these bytes.
      const g2 = await session.call(3, "graph", { repo });
      expect(g2.result!.isError).toBeUndefined();
      expect(g2.result!.content![0]!.text).toBe(renderGraphJson(buildIndexArtifacts(repo).graph));
    } finally {
      session.close();
    }
  }, 20_000);

  it("scan_summary reports the CURRENT HEAD after a git commit moves it, not the primed one", async () => {
    const repo = tmpFixtureCopy("ci-mcp-scancommit-");
    const git = gitIn(repo);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const session = mcpStagedSession({});
    try {
      // First call primes the session cache against this repo at commit C1.
      const r1 = await session.call(1, "scan_summary", { repo });
      expect(r1.result!.isError).toBeUndefined();
      const c1 = (JSON.parse(r1.result!.content![0]!.text) as { commit?: string }).commit;
      expect(c1).toBe(headCommit(repo));

      // Move HEAD with an empty commit — identical tree, untouched worktree — so
      // the freshness oracle proves the content unchanged and the SAME cached
      // scan comes back. A stale-commit read would still report C1 here.
      git("commit", "-q", "--allow-empty", "-m", "two");
      const c2 = headCommit(repo);
      expect(c2).not.toBe(c1);

      const r2 = await session.call(2, "scan_summary", { repo });
      expect(r2.result!.isError).toBeUndefined();
      const reported = (JSON.parse(r2.result!.content![0]!.text) as { commit?: string }).commit;
      expect(reported).toBe(c2); // == what a cold process would report on identical on-disk state
    } finally {
      session.close();
    }
  }, 20_000);
});

describe("runMcpServer serverInfo override", () => {
  // Spawn the BUNDLE through a tiny launcher that passes opts — the same way a
  // downstream consumer embeds the server under its own identity.
  function writeLauncher(opts: string): string {
    const dir = mkdtempSync(join(tmpdir(), "ci-mcp-serverinfo-"));
    const launcher = join(dir, "launch.mjs");
    writeFileSync(
      launcher,
      `import { runMcpServer } from ${JSON.stringify(pathToFileURL(ENGINE).href)};\nawait runMcpServer(${opts});\n`,
    );
    return launcher;
  }
  const initialize = { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } };

  it("announces the overridden name and version in the initialize response", async () => {
    const launcher = writeLauncher(`{ serverInfo: { name: "embedded-index", version: "9.9.9" } }`);
    const res = await mcpSession([initialize], undefined, [launcher]);
    expect(res.get(1)!.result!.serverInfo).toEqual({ name: "embedded-index", version: "9.9.9" });
  }, 20_000);

  it("a partial override keeps the defaults for omitted fields", async () => {
    const launcher = writeLauncher(`{ serverInfo: { name: "only-name" } }`);
    const res = await mcpSession([initialize], undefined, [launcher]);
    expect(res.get(1)!.result!.serverInfo!.name).toBe("only-name");
    // Version falls back to the engine's own — mirror what the bundle reports.
    const { ENGINE_VERSION } = (await import("../src/types.js")) as { ENGINE_VERSION: string };
    expect(res.get(1)!.result!.serverInfo!.version).toBe(ENGINE_VERSION);
  }, 20_000);
});

// --- T7: MCP persisted-index preload -----------------------------------------

// Write a real .codeindex/ index into `repo` exactly as `codeindex index` does,
// so the MCP server finds cache.json + graph.json + symbols.json on first touch.
// The spawned engine resolves the same bundle-adjacent grammars the MCP server
// and the in-process buildIndexArtifacts use, so extraction tiers match.
function primeIndex(repo: string): void {
  execFileSync(process.execPath, [CLI, "index", "--out", join(repo, ".codeindex"), "--repo", repo], { stdio: "pipe" });
}

describe("MCP persisted-index preload (session seeding from .codeindex)", () => {
  // The same freshness verdict as `codeindex status`, where an agent can ask
  // for it: whether its first graph-shaped call will load or rebuild.
  it("index_status reports the .codeindex the server would seed from", async () => {
    const repo = tmpFixtureCopy("ci-mcp-index-status-");
    const call = async (): Promise<{ usable: boolean; reason?: string; artifactsFresh: boolean; stale: string[] }> => {
      const res = await mcpSession([
        { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
        { id: 2, method: "tools/call", params: { name: "index_status", arguments: { repo } } },
      ]);
      return JSON.parse(res.get(2)!.result!.content![0]!.text);
    };
    expect(await call()).toMatchObject({ usable: false, reason: "absent", artifactsFresh: false, stale: ["absent"] });
    primeIndex(repo);
    expect(await call()).toMatchObject({ usable: true, artifactsFresh: true, stale: [] });
    writeFileSync(join(repo, "src", "new.ts"), "export const fresh = false;\n");
    expect(await call()).toMatchObject({ artifactsFresh: false, stale: ["files"] });
  });

  it("rejects incomplete cache records and serves the same references as a cold server", async () => {
    const repo = tmpFixtureCopy("ci-preload-invalid-record-");
    const request = [
      { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "find_references", arguments: { repo, name: "HttpClient" } } },
    ];
    const cold = (await mcpSession(request)).get(2)!;
    expect(cold.result?.isError).not.toBe(true);
    expect(cold.result?.content?.[0]?.text).toContain("HttpClient");
    primeIndex(repo);
    const path = join(repo, ".codeindex", "cache.json");
    const cache = JSON.parse(readFileSync(path, "utf8"));
    cache.files["src/client.ts"].record = {};
    writeFileSync(path, JSON.stringify(cache));
    const recovered = (await mcpSession(request)).get(2)!;
    expect(recovered).toEqual(cold);
  });

  it("seeds the session scan + artifacts from a primed .codeindex — byte-equal to a fresh build", () => {
    const repo = tmpFixtureCopy("ci-preload-");
    const pristine = tmpFixtureCopy("ci-preload-fresh-");
    primeIndex(repo);
    // The scan seeded from cache.json proves content-unchanged (a cold scan with
    // no cache is contentUnchanged:false) — i.e. the persisted cache was loaded.
    const scan = getScan(repo, {});
    expect(scan.contentUnchanged).toBe(true);
    // The artifacts come from graph.json/symbols.json, yet render byte-identically
    // to a from-scratch buildIndexArtifacts on a pristine copy (neither tmp copy
    // is a git repo, so both carry no commit) — the preload changes cost, never bytes.
    const arts = getArtifacts(repo, {});
    const fresh = buildIndexArtifacts(pristine);
    expect(renderGraphJson(arts.graph)).toBe(renderGraphJson(fresh.graph));
    expect(renderSymbolsJson(arts.symbols)).toBe(renderSymbolsJson(fresh.symbols));
  });

  it("a content edit after priming invalidates the preload — the response reflects the edit", () => {
    const repo = tmpFixtureCopy("ci-preload-edit-");
    primeIndex(repo);
    // Append a new export AFTER priming: the file grows (stat fastpath misses on
    // size), the hash then differs, so the scan is no longer content-unchanged and
    // the persisted artifacts are NOT preloaded — a fresh build reflects the edit.
    const target = join(repo, "src", "util.ts");
    writeFileSync(target, readFileSync(target, "utf8") + "\nexport function extraHelperXYZ(): number {\n  return 7;\n}\n");
    const scan = getScan(repo, {});
    expect(scan.contentUnchanged).toBe(false);
    const arts = getArtifacts(repo, {});
    expect(JSON.stringify(arts.symbols.defs)).toContain("extraHelperXYZ");
  });

  it("a corrupt/partial .codeindex/graph.json falls back to a fresh build without throwing", () => {
    const repo = tmpFixtureCopy("ci-preload-corrupt-");
    const pristine = tmpFixtureCopy("ci-preload-corrupt-fresh-");
    primeIndex(repo);
    // Garble graph.json so its sha no longer matches cache.json's meta. The guard
    // rejects the artifact preload; the scan is still seeded (content-unchanged),
    // and the artifacts rebuild fresh — byte-identical, no throw.
    writeFileSync(join(repo, ".codeindex", "graph.json"), "{ not valid json");
    const arts = getArtifacts(repo, {}); // must not throw
    expect(renderGraphJson(arts.graph)).toBe(renderGraphJson(buildIndexArtifacts(pristine).graph));
  });

  it("a symbols.json deleted since cache.json was written falls back without throwing", () => {
    const repo = tmpFixtureCopy("ci-preload-missing-");
    const pristine = tmpFixtureCopy("ci-preload-missing-fresh-");
    primeIndex(repo);
    rmSync(join(repo, ".codeindex", "symbols.json"));
    const arts = getArtifacts(repo, {}); // readFileSync throws internally → caught → rebuild
    expect(renderSymbolsJson(arts.symbols)).toBe(renderSymbolsJson(buildIndexArtifacts(pristine).symbols));
  });

  it("graph/symbols deserialization round-trips byte-for-byte (render → parse → render)", () => {
    const { graph, symbols } = buildIndexArtifacts(REPO);
    const graphJson = renderGraphJson(graph);
    expect(renderGraphJson(JSON.parse(graphJson) as Graph)).toBe(graphJson);
    const symbolsJson = renderSymbolsJson(symbols);
    const parsedSymbols = JSON.parse(symbolsJson) as SymbolIndex;
    expect(renderSymbolsJson(parsedSymbols)).toBe(symbolsJson);
    // The `symbols` tool renders WITHOUT the trailing newline; that render must
    // round-trip too, since a preloaded (parsed) index feeds this exact call.
    expect(JSON.stringify(parsedSymbols, null, 2)).toBe(JSON.stringify(symbols, null, 2));

    // Adversarial POJO covering the losslessness edge cases the blueprint calls
    // out: an integer-like symbol name (V8 hoists numeric keys — must hoist
    // identically after a parse), and every optional field present vs absent.
    const synthetic: SymbolIndex = {
      schemaVersion: symbols.schemaVersion,
      defs: {
        "123": [{ file: "a.ts", line: 1, kind: "const", exported: true, lang: "typescript" }],
        Zeta: [{ file: "z.ts", line: 9, endLine: 12, kind: "method", exported: false, lang: "typescript", parent: "Z" }],
        alpha: [{ file: "b.ts", line: 3, kind: "function", exported: true, lang: "typescript" }],
      },
      refs: { "123": ["b.ts"], alpha: ["a.ts", "z.ts"] },
    };
    const synthJson = renderSymbolsJson(synthetic);
    expect(renderSymbolsJson(JSON.parse(synthJson) as SymbolIndex)).toBe(synthJson);
  });
});

describe("MCP persisted-index preload — e2e byte-identity across servers", () => {
  it("graph/symbols/find_symbol from a primed server are byte-equal to a cold server", async () => {
    const primed = tmpFixtureCopy("ci-preload-e2e-primed-");
    const cold = tmpFixtureCopy("ci-preload-e2e-cold-");
    primeIndex(primed); // cold gets no .codeindex/ → build-on-demand path
    const drive = (repo: string) =>
      mcpSession([
        { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
        { method: "notifications/initialized" },
        { id: 2, method: "tools/call", params: { name: "graph", arguments: { repo } } },
        { id: 3, method: "tools/call", params: { name: "symbols", arguments: { repo } } },
        { id: 4, method: "tools/call", params: { name: "find_symbol", arguments: { repo, namePath: "backoff" } } },
        { id: 5, method: "tools/call", params: { name: "mermaid", arguments: { repo } } },
      ]);
    const [p, c] = await Promise.all([drive(primed), drive(cold)]);
    for (const id of [2, 3, 4, 5]) {
      expect(p.get(id)!.result!.isError).toBeUndefined();
      expect(p.get(id)!.result!.content![0]!.text).toBe(c.get(id)!.result!.content![0]!.text);
    }
  }, 30_000);
});

// --- Server-level repo pin (`codeindex mcp --repo <dir>`) -------------------

// A host that spawns one server per workspace should not have to teach the
// agent an absolute path it cannot know. The pin makes `repo` optional; these
// tests hold the line on the two ways that could go wrong: the schema must SAY
// so (not merely tolerate it), and the pin must be a boundary: a call that
// names another repository is refused, for every tool.
describe("MCP --repo pin", () => {
  interface SchemaTool {
    name: string;
    inputSchema: { required?: string[]; properties?: Record<string, { description?: string }> };
  }
  const toolsOf = (m: RpcMsg): SchemaTool[] => m.result!.tools as unknown as SchemaTool[];
  const handshake = [
    { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
    { method: "notifications/initialized" },
  ];

  it("drops `repo` from every tool's required set and documents the default", async () => {
    const res = await mcpSession([...handshake, { id: 2, method: "tools/list" }], undefined, [CLI, "mcp", "--repo", REPO]);
    const tools = toolsOf(res.get(2)!);
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(t.inputSchema.required ?? []).not.toContain("repo");
      expect(t.inputSchema.properties!.repo!.description).toContain(REPO);
    }
    // Other required args are untouched — only `repo` is affected.
    expect(tools.find((t) => t.name === "find_symbol")!.inputSchema.required).toEqual(["namePath"]);
    expect(tools.find((t) => t.name === "grep")!.inputSchema.required).toEqual(["pattern"]);
  }, 20_000);

  it("keeps `repo` required when no pin is given (byte-compat)", async () => {
    const res = await mcpSession([...handshake, { id: 2, method: "tools/list" }]);
    for (const t of toolsOf(res.get(2)!)) {
      expect(t.inputSchema.required ?? []).toContain("repo");
    }
  }, 20_000);

  it("serves tool calls that omit `repo`", async () => {
    const res = await mcpSession(
      [...handshake, { id: 2, method: "tools/call", params: { name: "scan_summary", arguments: {} } }],
      undefined,
      [CLI, "mcp", "--repo", REPO],
    );
    const msg = res.get(2)!;
    expect(msg.result!.isError).toBeUndefined();
    expect(JSON.parse(msg.result!.content![0]!.text).fileCount).toBeGreaterThan(0);
  }, 20_000);

  it("still errors on a repo-less call when unpinned", async () => {
    const res = await mcpSession([...handshake, { id: 2, method: "tools/call", params: { name: "scan_summary", arguments: {} } }]);
    expect(res.get(2)!.result!.isError).toBe(true);
    expect(res.get(2)!.result!.content![0]!.text).toContain("`repo` is required");
  }, 20_000);

  // `/r`, `/r/`, `r` and `./r` were four session entries — four cold scans
  // filling the whole LRU with one repository. The canonical spelling is what
  // reaches the session cache and the size guard alike, and the guard's
  // notice shows it.
  it("offers the persisted artifact only while it is the answer", async () => {
    const repo = tmpFixtureCopy("ci-cap-e2e-");
    execFileSync(process.execPath, [CLI, "index", "--repo", repo, "--out", join(repo, ".codeindex")], { stdio: "pipe" });
    const graphCall = (id: number, args: Record<string, unknown> = {}) => ({
      id,
      method: "tools/call",
      params: { name: "graph", arguments: { repo, ...args } },
    });
    const run = () =>
      mcpSession(
        [
          { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
          graphCall(2),
          graphCall(3, { scope: "src" }),
        ],
        undefined,
        [CLI, "mcp", "--max-response-bytes", "40"],
      );
    const notice = (m: RpcMsg) => JSON.parse(m.result!.content![0]!.text) as { artifact?: string; artifactNote?: string };

    const fresh = await run();
    expect(notice(fresh.get(2)!).artifact).toBe(join(repo, ".codeindex", "graph.json"));
    expect(fresh.get(2)!.result!.content![1]).toMatchObject({ type: "resource_link", name: "graph.json" });
    // A scoped graph is not what graph.json holds.
    expect(notice(fresh.get(3)!).artifact).toBeUndefined();
    expect(notice(fresh.get(3)!).artifactNote).toBeUndefined();

    writeFileSync(join(repo, "src", "util.ts"), readFileSync(join(repo, "src", "util.ts"), "utf8") + "export function staleProbe() {}\n");
    const stale = await run();
    expect(notice(stale.get(2)!).artifact).toBeUndefined();
    expect(notice(stale.get(2)!).artifactNote).toMatch(/does not match this answer/);
    expect(stale.get(2)!.result!.content).toHaveLength(1);
  }, 30_000);

  it("canonicalizes every spelling of a repo path to one root", async () => {
    const rel = relative(process.cwd(), REPO);
    const spellings = [REPO, `${REPO}/`, rel, `./${rel}`, `${REPO}/src/..`];
    const res = await mcpSession(
      spellings.map((repo, i) => ({ id: i + 1, method: "tools/call", params: { name: "graph", arguments: { repo } } })),
      undefined,
      [CLI, "mcp", "--max-response-bytes", "40"],
    );
    spellings.forEach((repo, i) => {
      const notice = JSON.parse(res.get(i + 1)!.result!.content![0]!.text) as { artifactNote: string };
      expect(notice.artifactNote, repo).toBe(`Run \`codeindex index --repo ${REPO} --out ${join(REPO, ".codeindex")}\` to get this as a file.`);
    });
  }, 20_000);

  it("refuses a per-call repo other than the pin, for reads and writes alike", async () => {
    const pinned = tmpFixtureCopy("ci-pin-boundary-");
    const other = tmpFixtureCopy("ci-pin-outside-");
    writeFileSync(join(other, "extra-marker.go"), "package p\nfunc MarkerOnlyHere() {}\n");
    const before = readFileSync(join(other, "src/client.ts"), "utf8");
    const res = await mcpSession(
      [
        ...handshake,
        { id: 2, method: "tools/call", params: { name: "symbols", arguments: { name: "MarkerOnlyHere" } } },
        { id: 3, method: "tools/call", params: { name: "symbols", arguments: { repo: other, name: "MarkerOnlyHere" } } },
        { id: 4, method: "tools/call", params: { name: "write_memory", arguments: { repo: other, name: "note", content: "x" } } },
        {
          id: 5,
          method: "tools/call",
          params: { name: "replace_symbol_body", arguments: { repo: other, namePath: "HttpClient", body: "export class HttpClient {}" } },
        },
        { id: 6, method: "tools/call", params: { name: "grep", arguments: { repo: other, pattern: "MarkerOnlyHere" } } },
      ],
      undefined,
      [CLI, "mcp", "--repo", pinned],
    );
    // The pinned repository has no such symbol, and that is the only answer there is.
    expect(JSON.parse(res.get(2)!.result!.content![0]!.text).defs).toEqual([]);
    for (const id of [3, 4, 5, 6]) {
      expect(res.get(id)!.result!.isError, `call ${id}`).toBe(true);
      expect(res.get(id)!.result!.content![0]!.text, `call ${id}`).toMatch(/this server is pinned to .*: `repo` must name that repository or be left out/);
    }
    // Nothing was written outside the pin.
    expect(readFileSync(join(other, "src/client.ts"), "utf8")).toBe(before);
    expect(existsSync(join(other, ".codeindex", "memories", "note.md"))).toBe(false);
  }, 30_000);

  it("still accepts the pinned repository named explicitly, under any spelling of its path", async () => {
    const pinned = tmpFixtureCopy("ci-pin-spelling-");
    const alias = join(mkdtempSync(join(tmpdir(), "ci-pin-alias-")), "link");
    symlinkSync(pinned, alias);
    const call = (id: number, repo: string) => ({ id, method: "tools/call", params: { name: "symbols", arguments: { repo, name: "HttpClient" } } });
    const res = await mcpSession(
      [...handshake, call(2, pinned), call(3, pinned + "/"), call(4, join(pinned, "src", "..")), call(5, alias)],
      undefined,
      [CLI, "mcp", "--repo", pinned],
    );
    const answers = [2, 3, 4, 5].map((id) => res.get(id)!.result!.content![0]!.text);
    for (const text of answers) expect(JSON.parse(text).defs.length).toBeGreaterThan(0);
    // One repository, one answer: the alias is not a second scan under another name.
    expect(new Set(answers).size).toBe(1);
  }, 30_000);

  it("fails fast on a nonexistent pin instead of erroring per call", async () => {
    expect(() =>
      execFileSync(process.execPath, [CLI, "mcp", "--repo", join(REPO, "does-not-exist")], {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }),
    ).toThrow(/--repo path does not exist/);
  });

  it("rejects an unknown mcp flag rather than ignoring it", () => {
    expect(() =>
      execFileSync(process.execPath, [CLI, "mcp", "--nope"], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }),
    ).toThrow(/unknown flag for `mcp`/);
  });

  it("overrides the announced serverInfo name with --server-name", async () => {
    const res = await mcpSession([{ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } }], undefined, [
      CLI,
      "mcp",
      "--server-name",
      "iterion-codeindex",
    ]);
    expect(res.get(1)!.result!.serverInfo!.name).toBe("iterion-codeindex");
  }, 20_000);
});

// The session cache used to hold exactly ONE entry, which made two completely
// ordinary agent behaviours pathological: alternating between two repos, and
// alternating between two `scope` values on the same repo. Each alternation
// evicted the other, so every call paid a full cold rebuild. A small LRU fixes
// that without becoming an unbounded map.
describe("getScan — bounded LRU, not a single entry", () => {
  it("keeps both scopes warm when a caller alternates between them", () => {
    const repo = tmpFixtureCopy("ci-scan-lru-");
    const a1 = getScan(repo, { scope: "src" });
    const b1 = getScan(repo, { scope: "docs" });
    // With a single entry, each of these would be a fresh object.
    expect(getScan(repo, { scope: "src" })).toBe(a1);
    expect(getScan(repo, { scope: "docs" })).toBe(b1);
    expect(getScan(repo, { scope: "src" })).toBe(a1);
  });

  it("keeps two repos warm when a caller alternates between them", () => {
    const one = tmpFixtureCopy("ci-scan-lru-a-");
    const two = tmpFixtureCopy("ci-scan-lru-b-");
    const s1 = getScan(one, {});
    const s2 = getScan(two, {});
    expect(getScan(one, {})).toBe(s1);
    expect(getScan(two, {})).toBe(s2);
  });

  it("invalidates one watched repo without evicting another repo", () => {
    const one = tmpFixtureCopy("ci-scan-invalidate-a-");
    const two = tmpFixtureCopy("ci-scan-invalidate-b-");
    getScan(one, {});
    const other = getScan(two, {});
    sessionInvalidate(one, "src/client.ts");
    expect(getScan(two, {})).toBe(other);
  });

  it("drops a deleted file after the watcher invalidates it", () => {
    // The watcher reports the deleted path itself. Removing its cache entry
    // used to shrink the cache and the walk by the same one file, so the
    // stale scan was proven unchanged and kept answering with the file.
    const repo = tmpFixtureCopy("ci-scan-invalidate-deleted-");
    const before = getScan(repo, {});
    expect(before.files.some((f) => f.rel === "src/util.ts")).toBe(true);
    rmSync(join(repo, "src", "util.ts"));
    sessionInvalidate(repo, "src/util.ts");
    const after = getScan(repo, {});
    expect(after).not.toBe(before);
    expect(after.files.map((f) => f.rel)).toEqual(before.files.map((f) => f.rel).filter((rel) => rel !== "src/util.ts"));

    // A removed directory is reported file by file or by its own name; either
    // way the vanished records must leave the scan.
    rmSync(join(repo, "gopkg"), { recursive: true });
    sessionInvalidate(repo, "gopkg/sub/sub.go");
    sessionInvalidate(repo, "gopkg");
    expect(getScan(repo, {}).files.some((f) => f.rel.startsWith("gopkg/"))).toBe(false);
  });

  it("trusts a walk handed back unchanged until the watcher invalidates it", async () => {
    // The --watch oracle hands the SAME walk object back only when no watched
    // directory changed since it was taken; the scan proven against it is then
    // returned without a single stat or read.
    const repo = tmpFixtureCopy("ci-scan-proven-walk-");
    const file = join(repo, "src", "util.ts");
    // A whole-second mtime, so restoring it below is exact.
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const walked = walk(repo, {});
    const scan = await getScanParallel(repo, {}, walked);
    expect(await getScanParallel(repo, {}, walked)).toBe(scan);
    expect(getScan(repo, {}, walked)).toBe(scan);
    // A fresh walk object is checked as usual (and proves the scan unchanged).
    expect(getScan(repo, {}, walk(repo, {}))).toBe(scan);
    // An invalidated repo is re-checked even against the same walk object:
    // the poisoned entry forces the read that sees the new bytes.
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replaceAll("function backoff(", "function backofx("));
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const proven = walk(repo, {});
    expect(await getScanParallel(repo, {}, proven)).toBe(scan);
    sessionInvalidate(repo, "src/util.ts");
    const after = await getScanParallel(repo, {}, proven);
    expect(after).not.toBe(scan);
    expect(after.files.find((f) => f.rel === "src/util.ts")!.symbols.map((s) => s.name)).toContain("backofx");
  });

  it("re-reads an invalidated file without re-extracting identical bytes", () => {
    const repo = tmpFixtureCopy("ci-scan-invalidate-same-");
    const before = getScan(repo, {});
    const record = before.files.find((f) => f.rel === "src/client.ts");
    // Same bytes, same size, same mtime: only the event says it was touched.
    // The poisoned entry forces a read, the hash matches, and the scan (and
    // the record object inside it) is proven unchanged.
    sessionInvalidate(repo, "src/client.ts");
    expect(getScan(repo, {})).toBe(before);
    // An unknown filename poisons every entry the same way.
    sessionInvalidate(repo);
    const again = getScan(repo, {});
    expect(again).toBe(before);
    expect(again.files.find((f) => f.rel === "src/client.ts")).toBe(record);
  });

  it("sees a same-size, same-mtime rewrite once the watcher reports it", () => {
    const repo = tmpFixtureCopy("ci-scan-invalidate-samestat-");
    const file = join(repo, "src", "util.ts");
    const original = readFileSync(file, "utf8");
    // A whole-second mtime, so restoring it below is exact.
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    getScan(repo, {});
    // Rename one identifier to another of the same length, then restore the
    // mtime: the (size, mtimeMs) fastpath alone cannot see this edit.
    const edited = original.replaceAll("function backoff(", "function backofx(");
    expect(edited).not.toBe(original);
    writeFileSync(file, edited);
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(getScan(repo, {}).files.find((f) => f.rel === "src/util.ts")!.symbols.map((s) => s.name)).toContain("backoff");
    sessionInvalidate(repo, "src/util.ts");
    const names = getScan(repo, {}).files.find((f) => f.rel === "src/util.ts")!.symbols.map((s) => s.name);
    expect(names).toContain("backofx");
    expect(names).not.toContain("backoff");
  });

  // What the symbolic-edit tools call after writing. Emptying the whole LRU
  // used to force a full re-extraction of the edited repo and of every other.
  it("forgets only the edited file: other repos stay warm, a same-size same-mtime rewrite is still seen", () => {
    const one = tmpFixtureCopy("ci-scan-forget-a-");
    const two = tmpFixtureCopy("ci-scan-forget-b-");
    const file = join(one, "src", "util.ts");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const s1 = getScan(one, {});
    const s2 = getScan(two, {});
    // A no-op "edit" keeps the warm scan object: the hash proves it unchanged.
    sessionForgetFile(file);
    expect(getScan(one, {})).toBe(s1);
    // Same byte count, same mtime: only the revoked stat proof exposes it.
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("1000", "9999"));
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    sessionForgetFile(file);
    expect(getScan(two, {})).toBe(s2);
    const after = getScan(one, {});
    expect(after).not.toBe(s1);
    expect(after.files.find((f) => f.rel === "src/util.ts")!.hash).not.toBe(s1.files.find((f) => f.rel === "src/util.ts")!.hash);
    // Unchanged records are reused, not re-extracted.
    expect(after.files.find((f) => f.rel === "src/client.ts")).toBe(s1.files.find((f) => f.rel === "src/client.ts"));
  });

  it("forgets the edited file even against a walk the --watch oracle hands back unchanged", async () => {
    const repo = tmpFixtureCopy("ci-scan-forget-proven-");
    const file = join(repo, "src", "util.ts");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const walked = walk(repo, {});
    const scan = await getScanParallel(repo, {}, walked);
    // A symbolic edit that kept the byte count and (here, forced) the mtime.
    writeFileSync(file, readFileSync(file, "utf8").replace("1000", "9999"));
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(getScan(repo, {}, walked)).toBe(scan);
    sessionForgetFile(file);
    const after = getScan(repo, {}, walked);
    expect(after).not.toBe(scan);
    expect(after.files.find((f) => f.rel === "src/util.ts")!.hash).not.toBe(scan.files.find((f) => f.rel === "src/util.ts")!.hash);
  });

  it("forgets the edited file in an entry keyed by another spelling of the root", () => {
    const repo = tmpFixtureCopy("ci-scan-forget-link-");
    const link = join(mkdtempSync(join(tmpdir(), "ci-scan-forget-alias-")), "alias");
    symlinkSync(repo, link);
    const file = join(realpathSync(repo), "src", "util.ts");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const viaLink = getScan(link, {});
    writeFileSync(file, readFileSync(file, "utf8").replace("1000", "9999"));
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    sessionForgetFile(file);
    expect(getScan(link, {})).not.toBe(viaLink);
  });

  it("keeps memoized artifacts when an ignored background path changes", () => {
    const repo = tmpFixtureCopy("ci-scan-invalidate-ignored-");
    const artifacts = getArtifacts(repo, {});
    sessionInvalidate(repo, "dist/generated.js");
    expect(getArtifacts(repo, {})).toBe(artifacts);
  });

  it("stays bounded: the oldest entry is evicted past the cap", () => {
    const repo = tmpFixtureCopy("ci-scan-lru-cap-");
    const oldest = getScan(repo, { scope: "src" });
    // Four more distinct keys push the first one out of a 4-entry cache.
    for (const scope of ["docs", "gopkg", "rustcrate", "javapkg"]) getScan(repo, { scope });
    expect(getScan(repo, { scope: "src" })).not.toBe(oldest);
  });

  it("an evicted entry still returns a correct scan", () => {
    const repo = tmpFixtureCopy("ci-scan-lru-evict-");
    const first = getScan(repo, { scope: "src" });
    for (const scope of ["docs", "gopkg", "rustcrate", "javapkg"]) getScan(repo, { scope });
    const again = getScan(repo, { scope: "src" });
    expect(again.files.map((f) => f.rel)).toEqual(first.files.map((f) => f.rel));
  });
});

// Several tools returned unbounded payloads: on facebook/react, graph came back
// at 9.4 MB (~2.35M tokens), symbols at 6.3 MB, callers at 6.0 MB. That is not
// merely wasteful — it exceeds what an MCP client can accept, so the call fails
// outright. The guard replaces such a response with something actionable.
//
// The property that keeps this non-breaking: BELOW the cap, nothing changes.
describe("capResponse — a guard, not a default page size", () => {
  const repo = "/some/repo";

  it("returns a response under the cap byte-for-byte", () => {
    const payload = JSON.stringify({ hello: "world" }, null, 2);
    expect(capResponse(payload, "graph", repo, 1_000_000)).toBe(payload);
  });

  it("passes a response exactly at the cap through untouched", () => {
    const payload = "x".repeat(100);
    expect(capResponse(payload, "graph", repo, 100)).toBe(payload);
  });

  it("measures UTF-8 bytes, not JS string length", () => {
    // 60 two-byte chars: 60 by .length (under the cap), 120 as UTF-8 bytes
    // (over it). A length check would wave this straight through.
    const payload = "é".repeat(60);
    expect(payload.length).toBeLessThan(100);
    const out = capResponse(payload, "graph", repo, 100);
    expect(out).not.toBe(payload);
    expect(JSON.parse(out).bytes).toBe(120);
  });

  it("replaces an oversized response with a parseable, actionable notice", () => {
    const out = capResponse("x".repeat(5000), "graph", repo, 1000);
    const parsed = JSON.parse(out);
    expect(parsed.truncated).toBe(true);
    expect(parsed.tool).toBe("graph");
    expect(parsed.bytes).toBe(5000);
    expect(parsed.maxBytes).toBe(1000);
    // It must say what to do instead — an agent that only learns "too big"
    // has no next move.
    expect(parsed.narrower).toMatch(/scope|repo_map|mermaid/);
  });

  it("points at the persisted artifact when it holds exactly the withheld payload", () => {
    const dir = tmpFixtureCopy("ci-cap-");
    mkdirSync(join(dir, ".codeindex"), { recursive: true });
    const payload = `{"big":"${"x".repeat(5000)}"}`;
    // The persisted rendering ends in a newline the tool response may lack.
    for (const onDisk of [payload, payload + "\n"]) {
      writeFileSync(join(dir, ".codeindex", "graph.json"), onDisk);
      const parsed = JSON.parse(capResponse(payload, "graph", dir, 1000));
      expect(parsed.artifact).toBe(join(dir, ".codeindex", "graph.json"));
      expect(parsed.artifactNote).toMatch(/on disk/);
    }
  });

  // It used to be offered whenever the file EXISTED — including after an edit
  // since the last index, when it no longer held what the call would return.
  it("does not vouch for an artifact that differs from the payload", () => {
    const dir = tmpFixtureCopy("ci-cap-stale-");
    mkdirSync(join(dir, ".codeindex"), { recursive: true });
    const payload = `{"big":"${"x".repeat(5000)}"}`;
    for (const onDisk of ["{}", payload.replace("x", "y"), payload + "\n\n"]) {
      writeFileSync(join(dir, ".codeindex", "graph.json"), onDisk);
      const parsed = JSON.parse(capResponse(payload, "graph", dir, 1000));
      expect(parsed.artifact).toBeUndefined();
      expect(parsed.artifactNote).toMatch(/does not match this answer/);
      expect(parsed.artifactNote).toContain(`codeindex index --repo ${dir}`);
    }
  });

  it("mentions no artifact for a narrowed request, which no artifact answers", () => {
    const dir = tmpFixtureCopy("ci-cap-narrow-");
    mkdirSync(join(dir, ".codeindex"), { recursive: true });
    const payload = `{"big":"${"x".repeat(5000)}"}`;
    writeFileSync(join(dir, ".codeindex", "graph.json"), payload);
    const parsed = JSON.parse(capResponse(payload, "graph", dir, 1000, false));
    expect(parsed.artifact).toBeUndefined();
    expect(parsed.artifactNote).toBeUndefined();
  });

  // A generic "pass a `limit`" sent find_symbol callers after an argument it
  // does not take. Iterates the live catalogue, so a hint added for a new tool
  // is checked too.
  it("names only arguments the tool itself takes in its narrowing hint", () => {
    for (const tool of TOOLS) {
      const { narrower } = JSON.parse(capResponse("x".repeat(100), tool.name, repo, 10)) as { narrower: string };
      const props = Object.keys(tool.inputSchema.properties);
      for (const [, arg] of narrower.matchAll(/`([^`]+)`/g)) {
        expect(props, `${tool.name}: hint names \`${arg}\``).toContain(arg);
      }
    }
    expect(JSON.parse(capResponse("x".repeat(100), "find_symbol", repo, 10)).narrower).toMatch(/`maxResults`/);
    expect(JSON.parse(capResponse("x".repeat(100), "grep", repo, 10)).narrower).toMatch(/`maxHits`/);
  });

  it("tells you how to create the artifact when there is none", () => {
    const dir = tmpFixtureCopy("ci-cap-none-");
    const parsed = JSON.parse(capResponse("x".repeat(5000), "graph", dir, 1000));
    expect(parsed.artifact).toBeUndefined();
    expect(parsed.artifactNote).toMatch(/codeindex index/);
  });

  it("still guides tools that have no on-disk artifact", () => {
    const parsed = JSON.parse(capResponse("x".repeat(5000), "callers", repo, 1000));
    expect(parsed.narrower).toMatch(/name/);
    expect(parsed.artifactNote).toBeUndefined();
  });
});

// The server announced "2024-11-05" hard-coded and never read what the client
// asked for — three revisions behind. Negotiation is what makes moving forward
// non-breaking: an old client keeps receiving exactly the bytes it did before,
// and newer fields are opt-in by asking for a newer revision.
describe("protocol negotiation", () => {
  it("echoes a version it speaks", () => {
    for (const v of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]) {
      expect(negotiateProtocol(v)).toBe(v);
    }
  });

  it("falls back to the newest it speaks for anything else", () => {
    for (const v of ["1999-01-01", "9999-12-31", "", 42, null, undefined]) {
      expect(negotiateProtocol(v)).toBe("2025-11-25");
    }
  });
});

describe("tool metadata is gated on the negotiated version", () => {
  const listAt = (version: string): Record<string, unknown>[] => {
    const proc = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url)), "mcp"],
      {
        input:
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } },
          }) +
          "\n" +
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
          "\n",
        encoding: "utf8",
      },
    );
    const lines = proc.stdout.trim().split("\n").map((l) => JSON.parse(l));
    return lines.find((m) => m.id === 2).result.tools;
  };

  it("a 2024-11-05 client sees neither title nor annotations", () => {
    for (const t of listAt("2024-11-05")) {
      expect(t.title, String(t.name)).toBeUndefined();
      expect(t.annotations, String(t.name)).toBeUndefined();
    }
  });

  it("annotations appear from 2025-03-26, titles only from 2025-06-18", () => {
    const mid = listAt("2025-03-26").find((t) => t.name === "scan_summary")!;
    expect(mid.annotations).toBeDefined();
    expect(mid.title).toBeUndefined();
    const late = listAt("2025-06-18").find((t) => t.name === "scan_summary")!;
    expect(late.annotations).toBeDefined();
    expect(late.title).toBe("Scan summary");
  });

  it("marks reads read-only and writes not — the hint hosts gate approval on", () => {
    const tools = listAt("2025-11-25");
    const byName = new Map(tools.map((t) => [t.name as string, t.annotations as Record<string, boolean>]));
    const writes = [
      "replace_symbol_body",
      "insert_after_symbol",
      "insert_before_symbol",
      "write_memory",
      "delete_memory",
      // onboard persists the brief it composes, so it is a write — declared as
      // one rather than left read-only because a host gates approval on this.
      "onboard",
    ];
    for (const [name, ann] of byName) {
      expect(ann.readOnlyHint, name).toBe(!writes.includes(name));
    }
    expect(byName.get("replace_symbol_body")!.destructiveHint).toBe(true);
    expect(byName.get("insert_after_symbol")!.destructiveHint).toBe(false);
    // Only the tools that can reach a configured embedding endpoint leave the box.
    expect(byName.get("search")!.openWorldHint).toBe(true);
    expect(byName.get("graph")!.openWorldHint).toBe(false);
    // With `lsp: true` these spawn the language server the user configured.
    expect(byName.get("find_references")!.openWorldHint).toBe(true);
    expect(byName.get("callers")!.openWorldHint).toBe(true);
  });
});

// Arguments were never validated: str() returned undefined for a non-string, so
// a number where a path belonged read as "missing", and every boolean was
// `=== true`, so "false" and 1 alike read as false. The caller saw its option
// ignored with no way to tell why.
describe("validateArgs", () => {
  const schema = {
    properties: {
      repo: { type: "string" },
      limit: { type: "number" },
      substring: { type: "boolean" },
      include: { type: "array", items: { type: "string" } },
    },
  };

  it("accepts well-typed arguments", () => {
    expect(validateArgs(schema, { repo: "/x", limit: 5, substring: true, include: ["a"] })).toBeUndefined();
  });

  it("accepts a numeric string, which the readers coerce anyway", () => {
    expect(validateArgs(schema, { limit: "50" })).toBeUndefined();
  });

  it("enforces declared numeric bounds for numbers and numeric strings", () => {
    const bounded = { properties: { depth: { type: "number", minimum: 1, maximum: 5 } } };
    expect(validateArgs(bounded, { depth: 0 })).toMatch(/at least 1/);
    expect(validateArgs(bounded, { depth: "6" })).toMatch(/at most 5/);
    expect(validateArgs(bounded, { depth: "5" })).toBeUndefined();
  });

  it("names the offending argument and what it got", () => {
    expect(validateArgs(schema, { limit: "banana" })).toMatch(/`limit` must be a number/);
    expect(validateArgs(schema, { substring: "yes" })).toMatch(/`substring` must be a boolean, got string/);
    expect(validateArgs(schema, { include: "a" })).toMatch(/`include` must be an array of strings, got string/);
    expect(validateArgs(schema, { include: [1, 2] })).toMatch(/`include` must be an array of strings/);
    expect(validateArgs(schema, { repo: 42 })).toMatch(/`repo` must be a string, got number/);
  });

  it("ignores null, undefined and undeclared extras", () => {
    expect(validateArgs(schema, { limit: undefined, substring: null, future: "whatever" })).toBeUndefined();
  });

  it("enforces a declared enum instead of falling back to the default in silence", () => {
    const enumerated = { properties: { direction: { type: "string", enum: ["out", "in", "both"] } } };
    expect(validateArgs(enumerated, { direction: "in" })).toBeUndefined();
    expect(validateArgs(enumerated, { direction: "sideways" })).toBe('`direction` must be one of "out", "in", "both", got "sideways"');
  });

  it("says 'an array' when the items are not strings", () => {
    const untyped = { properties: { rules: { type: "array" } } };
    expect(validateArgs(untyped, { rules: { from: "a" } })).toBe("`rules` must be an array, got object");
    expect(validateArgs(untyped, { rules: [{ from: "a" }] })).toBeUndefined();
  });

  it("checks the declared required list, naming the argument and what it is for", () => {
    const required = {
      properties: { repo: { type: "string", description: "Absolute path to the repository root" }, namePath: { type: "string" } },
      required: ["repo", "namePath"],
    };
    expect(validateArgs(required, { namePath: "A" })).toBe("`repo` is required (Absolute path to the repository root)");
    expect(validateArgs(required, { repo: "/x", namePath: null })).toBe("`namePath` is required");
    expect(validateArgs(required, { repo: "/x", namePath: "A" })).toBeUndefined();
  });
});

// `file` arguments are matched against the index's repo-relative spelling.
// `./src/util.ts`, an absolute path or `src\util.ts` used to answer an empty
// `[]` — indistinguishable from a file that declares nothing — and an edit
// qualified that way reported that no symbol matched.
describe("file arguments", () => {
  it("accepts ./, absolute and backslash spellings of an indexed file", async () => {
    const spellings = ["src/util.ts", "./src/util.ts", join(REPO, "src", "util.ts"), "src\\util.ts", "src//util.ts"];
    const res = await mcpSession([
      ...spellings.map((file, i) => ({ id: i + 1, method: "tools/call", params: { name: "symbols_overview", arguments: { repo: REPO, file } } })),
      { id: 10, method: "tools/call", params: { name: "complexity", arguments: { repo: REPO, file: "./src/util.ts" } } },
      { id: 11, method: "tools/call", params: { name: "complexity", arguments: { repo: REPO, file: "src/util.ts" } } },
    ]);
    const canonical = res.get(1)!.result!.content![0]!.text;
    expect(JSON.parse(canonical).map((s: { name: string }) => s.name)).toContain("backoff");
    spellings.forEach((file, i) => {
      expect(res.get(i + 1)!.result!.isError, file).toBeUndefined();
      expect(res.get(i + 1)!.result!.content![0]!.text, file).toBe(canonical);
    });
    expect(res.get(10)!.result!.content![0]!.text).toBe(res.get(11)!.result!.content![0]!.text);
    expect(JSON.parse(res.get(11)!.result!.content![0]!.text).length).toBeGreaterThan(0);
  }, 20_000);

  it("reports a file the index does not hold, with same-name suggestions", async () => {
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "symbols_overview", arguments: { repo: REPO, file: "util.ts" } } },
      { id: 2, method: "tools/call", params: { name: "complexity", arguments: { repo: REPO, file: "nope.go" } } },
      { id: 3, method: "tools/call", params: { name: "symbols_overview", arguments: { repo: REPO, file: "../outside.ts" } } },
      { id: 4, method: "tools/call", params: { name: "insert_after_symbol", arguments: { repo: REPO, namePath: "backoff", body: "x", file: "nope.ts" } } },
    ]);
    const text = (id: number) => res.get(id)!.result!.content![0]!.text;
    for (const id of [1, 2, 3, 4]) expect(res.get(id)!.result!.isError, String(id)).toBe(true);
    expect(text(1)).toBe("file not in the index: util.ts — did you mean src/util.ts?");
    expect(text(2)).toMatch(/^file not in the index: nope\.go \(paths are repo-relative/);
    expect(text(3)).toBe("`file` is outside the repository: ../outside.ts");
    // Rejected before the edit could touch anything.
    expect(text(4)).toMatch(/^file not in the index: nope\.ts/);
  }, 20_000);

  it("resolves an edit's ./-qualified file to the indexed one", async () => {
    const repo = tmpFixtureCopy("ci-edit-file-");
    const res = await mcpSession([
      {
        id: 1,
        method: "tools/call",
        params: { name: "insert_after_symbol", arguments: { repo, namePath: "backoff", file: "./src/util.ts", body: "export const AFTER = 1;" } },
      },
    ]);
    expect(res.get(1)!.result!.isError).toBeUndefined();
    expect(JSON.parse(res.get(1)!.result!.content![0]!.text).file).toBe("src/util.ts");
    expect(readFileSync(join(repo, "src", "util.ts"), "utf8")).toContain("export const AFTER = 1;");
  }, 20_000);

  it("rejects an enum value a tool does not understand", async () => {
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "call_graph", arguments: { repo: REPO, symbol: "HttpClient", direction: "sideways" } } },
      { id: 2, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "client", rank: "pagerank" } } },
      { id: 3, method: "tools/call", params: { name: "search", arguments: { repo: REPO, query: "client", rank: "graph" } } },
    ]);
    expect(res.get(1)!.result!.isError).toBe(true);
    expect(res.get(1)!.result!.content![0]!.text).toMatch(/`direction` must be one of "out", "in", "both"/);
    expect(res.get(2)!.result!.isError).toBe(true);
    expect(res.get(2)!.result!.content![0]!.text).toMatch(/`rank` must be one of "lexical", "graph"/);
    expect(res.get(3)!.result!.isError).toBeUndefined();
  }, 20_000);
});

// Everything checkable from the request alone used to be checked only after
// callTool had walked and scanned the repo — 13.5 s to learn that `namePath`
// was missing on a 66k-file repo. A repository that does not exist proves the
// order: callTool's first act is to stat it, so any answer OTHER than "not a
// readable directory" was produced before the repo was touched.
describe("tools/call is validated before the repo is touched", () => {
  const missingRepo = join(tmpdir(), "codeindex-never-created");

  it("rejects unknown tools, missing required arguments and bad types without a scan", async () => {
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "nope", arguments: { repo: missingRepo } } },
      { id: 2, method: "tools/call", params: { name: "find_symbol", arguments: { repo: missingRepo } } },
      { id: 3, method: "tools/call", params: { name: "call_graph", arguments: { repo: missingRepo, symbol: "A", depth: "abc" } } },
      { id: 4, method: "tools/call", params: { name: "find_symbol", arguments: { repo: missingRepo, namePath: "A" } } },
    ]);
    const text = (id: number) => res.get(id)!.result!.content![0]!.text;
    for (const id of [1, 2, 3, 4]) expect(res.get(id)!.result!.isError, String(id)).toBe(true);
    expect(text(1)).toBe("unknown tool: nope");
    expect(text(2)).toMatch(/^`namePath` is required/);
    expect(text(3)).toMatch(/`depth` must be a number/);
    // The control: a well-formed call does reach the repo check.
    expect(text(4)).toMatch(/not a readable directory/);
  }, 20_000);

  it("answers a tools/call whose params are malformed with -32602", async () => {
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "scan_summary", arguments: "xyz" } },
      { id: 2, method: "tools/call", params: { name: "scan_summary", arguments: [REPO] } },
      { id: 3, method: "tools/call", params: {} },
      { id: 4, method: "tools/call", params: { name: "scan_summary", arguments: { repo: REPO } } },
    ]);
    for (const id of [1, 2, 3]) {
      expect(res.get(id)!.result, String(id)).toBeUndefined();
      expect(res.get(id)!.error!.code, String(id)).toBe(-32602);
    }
    expect(res.get(4)!.result!.isError).toBeUndefined();
  }, 20_000);

  it("validates a tool left out of the active profile like any other", async () => {
    const res = await mcpSession(
      [
        { id: 1, method: "tools/call", params: { name: "call_graph", arguments: { repo: REPO, symbol: "HttpClient", depth: "abc" } } },
        { id: 2, method: "tools/call", params: { name: "call_graph", arguments: { repo: REPO, symbol: "HttpClient", depth: 9 } } },
        { id: 3, method: "tools/call", params: { name: "dead_code", arguments: { repo: REPO, limit: "x" } } },
        { id: 4, method: "tools/call", params: { name: "write_memory", arguments: { repo: REPO, content: "x" } } },
      ],
      undefined,
      [CLI, "mcp", "--tools", "find"],
    );
    const text = (id: number) => res.get(id)!.result!.content![0]!.text;
    for (const id of [1, 2, 3, 4]) expect(res.get(id)!.result!.isError, String(id)).toBe(true);
    expect(text(1)).toMatch(/`depth` must be a number/);
    expect(text(2)).toMatch(/`depth` must be at most 5/);
    expect(text(3)).toMatch(/`limit` must be a number/);
    expect(text(4)).toMatch(/`name` is required/);
  }, 20_000);

  it("bounds grep's time budget: the server answers nothing else while a search runs", async () => {
    const res = await mcpSession([
      { id: 1, method: "tools/call", params: { name: "grep", arguments: { repo: REPO, pattern: "HttpClient", timeoutMs: 120_001 } } },
      { id: 2, method: "tools/call", params: { name: "grep", arguments: { repo: REPO, pattern: "HttpClient", timeoutMs: 120_000 } } },
    ]);
    expect(res.get(1)!.result!.isError).toBe(true);
    expect(res.get(1)!.result!.content![0]!.text).toMatch(/`timeoutMs` must be at most 120000/);
    expect(res.get(2)!.result!.isError).toBeUndefined();
  }, 20_000);
});

// The playground indexed socialgouv/egapro on a guessed `master` while the
// symbol only existed on `alpha`, and `search` answered with twenty rows built
// from the subtokens of an identifier that was not in the tree at all. Over
// MCP that is worse than on a terminal: an agent reads the array and reports
// the symbol as found. These pin the two halves of the fix — a flag that rides
// inside the existing array for clients that never change, and a tool with a
// stable shape for clients that can.
describe("search diagnostics over MCP", () => {
  const PHANTOM = fileURLToPath(new URL("./fixtures/phantom-search", import.meta.url));

  it("keeps `search` a bare array, and carries the verdict in explain_search", async () => {
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "search", arguments: { repo: PHANTOM, query: "nullGipStep7" } } },
      { id: 3, method: "tools/call", params: { name: "explain_search", arguments: { repo: PHANTOM, query: "nullGipStep7" } } },
      { id: 4, method: "tools/call", params: { name: "explain_search", arguments: { repo: PHANTOM, query: "nullGipStep2" } } },
      { id: 5, method: "tools/call", params: { name: "search", arguments: { repo: PHANTOM, query: "nullGipStep7", explain: true } } },
    ]);

    // Unchanged shape for every existing consumer.
    const bare = JSON.parse(res.get(2)!.result!.content![0]!.text) as { file: string; bridgedOnly?: true }[];
    expect(Array.isArray(bare)).toBe(true);
    expect(bare.length).toBeGreaterThan(0);

    const weak = JSON.parse(res.get(3)!.result!.content![0]!.text) as {
      results: unknown[];
      explain: { verdict: string; note?: string; wholeIdentifier?: { term: string; df: number } };
    };
    expect(weak.explain.verdict).toBe("weak");
    expect(weak.explain.wholeIdentifier).toEqual({ term: "nullgipstep7", df: 0 });
    expect(weak.explain.note).toContain("nullgipstep2");
    // The rows are still there — the verdict qualifies them, it does not hide them.
    expect(weak.results.length).toBeGreaterThan(0);
    // A stable shape is the whole reason this is a separate tool, so it is the
    // one that gets to declare structuredContent.
    expect(res.get(3)!.result!.structuredContent).toBeDefined();

    const strong = JSON.parse(res.get(4)!.result!.content![0]!.text) as { explain: { verdict: string; note?: string } };
    expect(strong.explain.verdict).toBe("match");
    expect(strong.explain.note).toBeUndefined();

    // explain:true opts the same answer into the wrapper, without a new tool.
    const wrapped = JSON.parse(res.get(5)!.result!.content![0]!.text) as { results: unknown[]; explain: { verdict: string } };
    expect(wrapped.explain.verdict).toBe("weak");
    expect(JSON.stringify(wrapped.results)).toBe(JSON.stringify(bare));
  }, 20_000);
});

// Two borrowings from Serena, chosen because they are the ones codeindex did
// not already have an equivalent of: a tool-list subset (its modes/contexts)
// and a project brief in one call (its onboarding).
describe("tool profiles and onboarding", () => {
  it("advertises a subset without making the omitted tools unanswerable", async () => {
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list", params: {} },
      // A tool NOT in the `find` profile still answers when called by name —
      // the profile trims what an agent is told about, not what the server does.
      { id: 3, method: "tools/call", params: { name: "hotspots", arguments: { repo: REPO } } },
    ], undefined, [CLI, "mcp", "--tools", "find"]);

    const names = res.get(2)!.result!.tools!.map((t) => t.name);
    expect(names).toContain("search");
    expect(names).toContain("explain_search");
    expect(names).not.toContain("hotspots");
    expect(names).not.toContain("replace_symbol_body");
    expect(res.get(3)!.result!.isError).toBeUndefined();
  }, 20_000);

  it("refuses a write tool the profile leaves out, and runs it under a profile that has it", async () => {
    const repo = tmpFixtureCopy("ci-profile-write-");
    const original = readFileSync(join(repo, "src/client.ts"), "utf8");
    const calls = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "write_memory", arguments: { repo, name: "note", content: "kept" } } },
      { id: 3, method: "tools/call", params: { name: "insert_after_symbol", arguments: { repo, namePath: "HttpClient", body: "export const added = 1;" } } },
      { id: 4, method: "tools/call", params: { name: "delete_memory", arguments: { repo, name: "note" } } },
    ];
    const readOnly = await mcpSession(calls, undefined, [CLI, "mcp", "--tools", "find,impact"]);
    for (const id of [2, 3, 4]) {
      expect(readOnly.get(id)!.result!.isError, `call ${id}`).toBe(true);
      expect(readOnly.get(id)!.result!.content![0]!.text, `call ${id}`).toMatch(/writes, and this server's tool profile \(find,impact\) leaves it out/);
    }
    expect(readFileSync(join(repo, "src/client.ts"), "utf8")).toBe(original);
    expect(existsSync(join(repo, ".codeindex", "memories", "note.md"))).toBe(false);

    const writing = await mcpSession(calls.slice(0, 4), undefined, [CLI, "mcp", "--tools", "find,edit,memory"]);
    expect(writing.get(2)!.result!.isError).toBeUndefined();
    expect(writing.get(3)!.result!.isError).toBeUndefined();
    expect(readFileSync(join(repo, "src/client.ts"), "utf8")).toContain("export const added = 1;");
  }, 30_000);

  it("names the profiles that hold a refused tool, and lets onboard run when it writes nothing", async () => {
    const repo = tmpFixtureCopy("ci-profile-onboard-");
    const res = await mcpSession(
      [
        { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
        { id: 2, method: "tools/call", params: { name: "onboard", arguments: { repo } } },
        { id: 3, method: "tools/call", params: { name: "onboard", arguments: { repo, remember: false } } },
        { id: 4, method: "tools/call", params: { name: "replace_symbol_body", arguments: { repo, namePath: "HttpClient", body: "x" } } },
      ],
      undefined,
      [CLI, "mcp", "--tools", "find"],
    );
    expect(res.get(2)!.result!.content![0]!.text).toMatch(/onboard` writes.*\(--tools orient, all\)/);
    expect(res.get(3)!.result!.isError).toBeUndefined();
    expect(existsSync(join(repo, ".codeindex", "memories", "onboarding.md"))).toBe(false);
    expect(res.get(4)!.result!.content![0]!.text).toMatch(/\(--tools edit, all\)/);
  }, 30_000);

  // Iterates the live catalogue, so a tool added later must be placed too.
  it("places every tool in at least one profile, and names only real tools", () => {
    const names = new Set<string>(TOOLS.map((t) => t.name));
    const profiled = new Set(Object.values(TOOL_PROFILES).flat());
    expect([...names].filter((n) => !profiled.has(n)), "tools in no profile").toEqual([]);
    expect([...profiled].filter((n) => !names.has(n)), "profile entries that are not tools").toEqual([]);
    // A narrowed agent that can read memories is told it can write them.
    expect(toolsInProfiles("orient").has("write_memory")).toBe(true);
    expect([...toolsInProfiles("memory")].sort()).toEqual(["delete_memory", "list_memories", "read_memory", "write_memory"]);
    expect(profileNames()).toContain("memory");
  });

  it("rejects an unknown profile at startup rather than advertising everything", () => {
    expect(() => parseMcpFlags(["--tools", "nonsense"])).toThrow(/unknown tool profile/);
    // Own keys only: an Object.prototype member is not a profile.
    expect(() => parseMcpFlags(["--tools", "constructor"])).toThrow(/unknown tool profile/);
    expect(() => parseMcpFlags(["--tools", "toString"])).toThrow(/unknown tool profile/);
    // "all" is the default and must stay expressible.
    expect(parseMcpFlags(["--tools", "all"]).profile).toBeUndefined();
    expect(parseMcpFlags(["--tools", "find,impact"]).profile).toBe("find,impact");
    expect(parseMcpFlags(["--repo", REPO, "--watch"]).watch).toBe(true);
    expect(() => parseMcpFlags(["--watch"])).toThrow(/requires --repo/);
  });

  it("onboard composes a brief and persists it as a memory", async () => {
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "onboard", arguments: { repo: REPO } } },
      // The point of writing it: the SECOND session reads instead of rebuilding.
      { id: 3, method: "tools/call", params: { name: "read_memory", arguments: { repo: REPO, name: "onboarding" } } },
      { id: 4, method: "tools/call", params: { name: "delete_memory", arguments: { repo: REPO, name: "onboarding" } } },
    ]);

    const brief = JSON.parse(res.get(2)!.result!.content![0]!.text) as { brief: string; memory?: string };
    expect(brief.memory).toBe("onboarding");
    expect(brief.brief).toContain("indexed files");
    expect(brief.brief).toContain("## Key files");
    expect(res.get(3)!.result!.content![0]!.text).toBe(brief.brief);
  }, 30_000);
});

describe("workspaces check and resolution_report over MCP", () => {
  it("workspaces `check: true` reports an undeclared sibling import; resolution_report answers per language", async () => {
    const monorepo = fileURLToPath(new URL("./fixtures/mini-monorepo", import.meta.url));
    const res = await mcpSession([
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "workspaces", arguments: { repo: monorepo, check: true } } },
      { id: 3, method: "tools/call", params: { name: "workspaces", arguments: { repo: monorepo } } },
      { id: 4, method: "tools/call", params: { name: "resolution_report", arguments: { repo: monorepo, lang: "typescript" } } },
    ]);
    const checked = JSON.parse(res.get(2)!.result!.content![0]!.text) as {
      check: { ok: boolean; undeclared: { from: string; to: string; example: string }[] };
    };
    expect(checked.check.ok).toBe(false);
    expect(checked.check.undeclared).toEqual([{ from: "@scope/b", to: "@scope/a", files: 1, example: "packages/b/src/consumer.ts" }]);
    // Unchecked: the historical shape, byte for byte (no `check`, no empty `warnings`).
    expect(Object.keys(JSON.parse(res.get(3)!.result!.content![0]!.text) as object)).toEqual(["packages", "cycle", "topoOrder"]);
    const report = JSON.parse(res.get(4)!.result!.content![0]!.text) as { languages: { lang: string; resolved: number }[] };
    expect(report.languages.map((l) => l.lang)).toEqual(["typescript"]);
    expect(report.languages[0]!.resolved).toBe(1);
  }, 30_000);
});
