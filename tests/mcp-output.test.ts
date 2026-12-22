import { afterAll, describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OUTPUT_SCHEMAS, PROTOCOL_VERSIONS, structuredContentFor, toolsFor } from "../src/mcp.js";

const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));
const REPO = fileURLToPath(new URL("./fixtures/mini-repo", import.meta.url));
// For the tools that write: another test file scans REPO at the same time, and
// a `.codeindex` that appears between two of its scans makes them differ.
const WRITTEN = mkdtempSync(join(tmpdir(), "ci-mcp-output-"));
cpSync(REPO, WRITTEN, { recursive: true, filter: (path) => !path.includes(".codeindex") });
afterAll(() => rmSync(WRITTEN, { recursive: true, force: true }));

// A JSON Schema checker covering exactly the keywords OUTPUT_SCHEMAS uses:
// type (incl. array-of-type), properties, required, items, oneOf, enum,
// additionalProperties-as-schema. Deliberately hand-rolled — the engine has no
// runtime dependencies and its test suite adds none either. Returns the first
// failure path, or undefined.
function validate(schema: Record<string, unknown>, value: unknown, path = "$"): string | undefined {
  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf as Record<string, unknown>[];
    const failures = branches.map((b) => validate(b, value, path));
    const matches = failures.filter((f) => f === undefined).length;
    if (matches === 1) return undefined;
    if (matches > 1) return `${path}: matched ${matches} oneOf branches`;
    return `${path}: matched none of ${branches.length} oneOf branches (${failures.join(" | ")})`;
  }
  const types = schema.type === undefined ? undefined : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types) {
    const actual =
      value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
    const ok = types.some((t) => t === actual || (t === "number" && actual === "integer"));
    if (!ok) return `${path}: expected ${types.join("|")}, got ${actual}`;
  }
  if (Array.isArray(schema.enum) && !(schema.enum as unknown[]).includes(value)) {
    return `${path}: ${JSON.stringify(value)} not in enum`;
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (!(key in obj)) return `${path}.${key}: required but missing`;
    }
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj && Object.keys(sub).length) {
        const err = validate(sub, obj[key], `${path}.${key}`);
        if (err) return err;
      }
    }
    const extra = schema.additionalProperties;
    if (extra && typeof extra === "object") {
      for (const [key, v] of Object.entries(obj)) {
        if (key in props) continue;
        const err = validate(extra as Record<string, unknown>, v, `${path}.${key}`);
        if (err) return err;
      }
    }
  }
  if (Array.isArray(value) && schema.items && Object.keys(schema.items).length) {
    for (let i = 0; i < value.length; i++) {
      const err = validate(schema.items as Record<string, unknown>, value[i], `${path}[${i}]`);
      if (err) return err;
    }
  }
  return undefined;
}

// One server session, driven over the real stdio transport.
async function session(
  calls: { name: string; arguments: Record<string, unknown> }[],
  version: string,
  flags: string[] = [],
  repo = REPO,
) {
  const proc = spawn("node", [CLI, "mcp", "--repo", repo, ...flags], { stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, (m: Record<string, unknown>) => void>();
  let buf = "";
  proc.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { id: number };
        pending.get(m.id)?.(m as unknown as Record<string, unknown>);
        pending.delete(m.id);
      } catch {
        /* not a response line */
      }
    }
  });
  let id = 0;
  const call = (method: string, params: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      const myId = ++id;
      pending.set(myId, resolve);
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: myId, method, params })}\n`);
    });
  try {
    await call("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const tools = ((await call("tools/list", {})) as { result: { tools: Record<string, unknown>[] } }).result.tools;
    const results: Record<string, Record<string, unknown>> = {};
    const ordered: Record<string, unknown>[] = [];
    for (const c of calls) {
      const result = ((await call("tools/call", { name: c.name, arguments: c.arguments })) as { result: Record<string, unknown> }).result;
      results[c.name] = result;
      ordered.push(result);
    }
    return { tools, results, ordered };
  } finally {
    proc.kill();
  }
}

// Every tool that DECLARES an outputSchema, with arguments that exercise it.
// Kept beside OUTPUT_SCHEMAS on purpose: a schema added without a case here
// fails the coverage test below rather than shipping unvalidated.
const CASES: Record<string, Record<string, unknown>> = {
  scan_summary: {},
  graph: {},
  symbols: {},
  callers: {},
  workspaces: { check: true },
  churn: {},
  find_references: { name: "HttpClient" },
  symbol_at: { file: "src/client.ts", line: 7 },
  explain_search: { query: "http client retry" },
  lsp_status: {},
  onboard: { remember: false },
  call_graph: { symbol: "HttpClient", depth: 1 },
  call_path: { from: "HttpClient/request", to: "backoff" },
  impact: { target: "src/util.ts" },
  neighbors: { target: "src/util.ts", depth: 2 },
  hotspots: {},
  coupling: {},
  duplicated_literals: {},
  embed_status: {},
  resolution_report: {},
  index_status: {},
  check_rules: { rules: [{ name: "no-cycles", builtin: "cycles" }] },
  write_memory: { name: "schema-probe", content: "x" },
  delete_memory: { name: "schema-probe" },
  // The three symbolic edits share a schema and would mutate the fixture, so
  // they are validated against their shared shape in a unit test below instead.
  replace_symbol_body: {},
  insert_after_symbol: {},
  insert_before_symbol: {},
};

const MEMORY_WRITERS = ["write_memory", "delete_memory"];
const EDIT_TOOLS = ["replace_symbol_body", "insert_after_symbol", "insert_before_symbol"];

describe("outputSchema / structuredContent", () => {
  it("declares a schema for exactly the tools whose response is always an object", async () => {
    const { tools } = await session([], "2025-11-25");
    const declared = tools.filter((t) => t.outputSchema).map((t) => t.name as string);
    expect(declared.sort()).toEqual(Object.keys(OUTPUT_SCHEMAS).sort());
    // The tools deliberately left out: array responses, argument-dependent
    // shapes, and plain text. Pinned so a future "just add a schema" does not
    // silently start emitting a structuredContent that cannot conform.
    // (check_rules left the list when it took the CLI's {errors, warnings,
    // violations} object.)
    for (const name of ["symbols_overview", "find_symbol", "grep", "list_memories", "dead_code", "complexity", "search", "repo_map", "mermaid", "read_memory", "delta"]) {
      expect(OUTPUT_SCHEMAS[name], name).toBeUndefined();
    }
  }, 60_000);

  it("every declared schema has a case exercising it", () => {
    expect(Object.keys(OUTPUT_SCHEMAS).sort()).toEqual(Object.keys(CASES).sort());
  });

  it("validates the REAL response of every schema-declaring tool", async () => {
    const names = Object.keys(CASES).filter((n) => !EDIT_TOOLS.includes(n));
    const calls = names.map((name) => ({ name, arguments: CASES[name]! }));
    const writes = calls.filter((c) => MEMORY_WRITERS.includes(c.name));
    const reads = calls.filter((c) => !MEMORY_WRITERS.includes(c.name));
    const results = {
      ...(await session(reads, "2025-11-25")).results,
      ...(await session(writes, "2025-11-25", [], WRITTEN)).results,
    };
    for (const name of names) {
      const res = results[name]!;
      expect(res.isError, `${name} errored: ${JSON.stringify(res.content)}`).not.toBe(true);
      const structured = res.structuredContent as Record<string, unknown> | undefined;
      expect(structured, `${name} must carry structuredContent`).toBeDefined();
      // The spec asks the text block to be the serialization of the structured
      // result — assert it, rather than letting the two drift.
      const text = (res.content as { type: string; text: string }[])[0]!.text;
      expect(JSON.parse(text), `${name}: text and structuredContent disagree`).toEqual(structured);
      const err = validate(OUTPUT_SCHEMAS[name]!, structured);
      expect(err, `${name}: ${err}`).toBeUndefined();
    }
  }, 120_000);

  it("validates targeted callers, including concise and an LSP degradation", async () => {
    for (const args of [{ name: "backoff" }, { name: "backoff", concise: true }, { name: "backoff", lsp: true, concise: true }]) {
      const { results } = await session([{ name: "callers", arguments: args }], "2025-11-25");
      const result = results.callers!;
      expect(result.isError).not.toBe(true);
      const answer = result.structuredContent as { def: unknown; callers: unknown[] };
      expect(answer.def).toBeDefined();
      expect(answer.callers.length).toBeGreaterThan(0);
      expect(validate(OUTPUT_SCHEMAS.callers!, answer)).toBeUndefined();
    }
  });

  it("sends neither schema nor structuredContent to a 2024-11-05 client", async () => {
    const { tools, results } = await session([{ name: "scan_summary", arguments: {} }], "2024-11-05");
    expect(tools.every((t) => t.outputSchema === undefined)).toBe(true);
    expect(results.scan_summary!.structuredContent).toBeUndefined();
  }, 60_000);
});

// What the official TypeScript SDK client enforces on a tools/call result once
// the tool advertised an outputSchema (client/index.js callTool): a non-error
// result MUST carry structuredContent, and it MUST validate. Error results are
// exempt. Returns the violation, or undefined.
function sdkContractViolation(name: string, result: Record<string, unknown>): string | undefined {
  const schema = OUTPUT_SCHEMAS[name];
  if (!schema || result.isError === true) return undefined;
  if (result.structuredContent === undefined) return `${name}: has an output schema but did not return structured content`;
  return validate(schema, result.structuredContent);
}

describe("SDK conformance of the advertised tool list", () => {
  // The SDK's ToolSchema types inputSchema and outputSchema as
  // `{ type: "object", properties?, required? }`. A root without `type:
  // "object"` (the symbols/callers `oneOf` schemas once) makes its client
  // reject the ENTIRE tools/list, so an SDK-based host sees no tools at all.
  // Iterates the live list, so a tool added later is covered automatically.
  it("roots every inputSchema and outputSchema at type: object, for every version and pin", () => {
    for (const version of PROTOCOL_VERSIONS) {
      for (const pin of [undefined, "/pinned/repo"]) {
        const tools = toolsFor(pin, version) as {
          name: string;
          inputSchema: Record<string, unknown>;
          outputSchema?: Record<string, unknown>;
        }[];
        for (const tool of tools) {
          for (const [kind, schema] of [["inputSchema", tool.inputSchema], ["outputSchema", tool.outputSchema]] as const) {
            if (schema === undefined) continue;
            const where = `${version} ${pin ?? "unpinned"} ${tool.name}.${kind}`;
            expect(schema.type, where).toBe("object");
            const props = (schema.properties ?? {}) as Record<string, unknown>;
            expect(typeof props, where).toBe("object");
            // A required name with no property is a typo nobody can satisfy.
            for (const key of (schema.required as string[] | undefined) ?? []) {
              expect(Object.keys(props), `${where}: required \`${key}\``).toContain(key);
            }
          }
        }
      }
    }
  });

  // validateArgs skips a property with no `type`, so an untyped argument
  // would be read with no guard at all — the silent misreads it exists for.
  it("types every input property with a shape validateArgs checks", () => {
    const checked = new Set(["string", "number", "integer", "boolean", "array"]);
    for (const tool of toolsFor(undefined, "2025-11-25") as { name: string; inputSchema: { properties?: Record<string, { type?: string; enum?: unknown[] }> } }[]) {
      for (const [key, prop] of Object.entries(tool.inputSchema.properties ?? {})) {
        expect(checked.has(prop.type ?? ""), `${tool.name}.${key}: ${prop.type}`).toBe(true);
        if (prop.enum) expect(prop.enum.every((v) => typeof v === prop.type), `${tool.name}.${key} enum`).toBe(true);
      }
    }
  });

  it("sends a capped response as a tool error without structuredContent, for every schema-declaring tool", async () => {
    // A 1-byte cap withholds every payload (the smallest JSON answer, `[]`,
    // is 2 bytes), so each call exercises the notice path. A larger cap let a
    // small honest answer through: with full git history, `coupling` on the
    // fixture is `{"ok": true, "couplings": []}` — 36 bytes, under the 40 this
    // test used — while a shallow clone adds a `shallow` flag and went over.
    // Before, the notice was a non-error result with no structuredContent —
    // which an SDK client turns into a thrown -32600.
    const names = Object.keys(CASES).filter((n) => !EDIT_TOOLS.includes(n) && n !== "write_memory" && n !== "delete_memory");
    const { ordered } = await session(
      names.map((name) => ({ name, arguments: CASES[name]! })),
      "2025-11-25",
      ["--max-response-bytes", "1"],
    );
    names.forEach((name, i) => {
      const res = ordered[i] as Record<string, unknown>;
      expect(res.isError, name).toBe(true);
      expect(res.structuredContent, name).toBeUndefined();
      const notice = JSON.parse((res.content as { text: string }[])[0]!.text) as { truncated: boolean; tool: string };
      expect(notice).toMatchObject({ truncated: true, tool: name });
    });
  }, 120_000);

  it("sends lookup misses as tool errors, keeping their { error } text", async () => {
    const misses: [string, Record<string, unknown>, string][] = [
      ["call_graph", { symbol: "NoSuchSymbolAnywhere" }, "no symbol named NoSuchSymbolAnywhere"],
      ["type_hierarchy", { name: "NoSuchType" }, "no type named NoSuchType"],
      ["implementations", { name: "NoSuchType" }, "no type named NoSuchType"],
    ];
    const { ordered } = await session(misses.map(([name, args]) => ({ name, arguments: args })), "2025-11-25");
    misses.forEach(([name, , message], i) => {
      const res = ordered[i] as Record<string, unknown>;
      expect(res.isError, name).toBe(true);
      expect(res.structuredContent, name).toBeUndefined();
      expect(JSON.parse((res.content as { text: string }[])[0]!.text), name).toEqual({ error: message });
      expect(sdkContractViolation(name, res)).toBeUndefined();
    });
  }, 60_000);

  it("meets the SDK result contract on the ordinary answers too", async () => {
    const names = Object.keys(CASES).filter((n) => !EDIT_TOOLS.includes(n));
    const { ordered } = await session(names.map((name) => ({ name, arguments: CASES[name]! })), "2025-06-18");
    names.forEach((name, i) => expect(sdkContractViolation(name, ordered[i] as Record<string, unknown>)).toBeUndefined());
  }, 120_000);
});

describe("structuredContentFor", () => {
  it("returns the parsed object for a schema-declaring tool", () => {
    expect(structuredContentFor('{"a":1}', false, true)).toEqual({ a: 1 });
  });

  it("stays silent when the response was capped — the notice would not conform", () => {
    expect(structuredContentFor('{"truncated":true}', true, true)).toBeUndefined();
  });

  it("stays silent without a declared schema", () => {
    expect(structuredContentFor('{"a":1}', false, false)).toBeUndefined();
  });

  it("refuses arrays and non-JSON: structuredContent is specified as an object", () => {
    expect(structuredContentFor("[1,2]", false, true)).toBeUndefined();
    expect(structuredContentFor("not json", false, true)).toBeUndefined();
    expect(structuredContentFor("null", false, true)).toBeUndefined();
  });
});

describe("the symbolic edits share one result shape", () => {
  it("validates an EditResult against the declared schema", () => {
    const sample = { file: "src/client.ts", symbol: "HttpClient", startLine: 5, endLine: 9 };
    // The post-edit check's findings ride along only when there are some.
    const warned = { file: "src/client.ts", startLine: 5, endLine: 9, lines: 5, warnings: ["the edited file has 1 new syntax error(s), first at line 7"] };
    for (const name of EDIT_TOOLS) {
      expect(validate(OUTPUT_SCHEMAS[name]!, sample), name).toBeUndefined();
      expect(validate(OUTPUT_SCHEMAS[name]!, warned), name).toBeUndefined();
      expect(validate(OUTPUT_SCHEMAS[name]!, { ...warned, warnings: [1] }), name).toBeDefined();
    }
  });

  it("the schema is the same object shape for all three", () => {
    const [a, b, c] = EDIT_TOOLS.map((n) => JSON.stringify(OUTPUT_SCHEMAS[n]));
    expect(b).toBe(a);
    expect(c).toBe(a);
  });
});

describe("toolsFor gates outputSchema on the negotiated version", () => {
  it("withholds it below 2025-06-18 and includes it at or above", () => {
    const below = toolsFor(undefined, "2025-03-26") as { name: string; outputSchema?: unknown }[];
    expect(below.every((t) => t.outputSchema === undefined)).toBe(true);
    for (const version of ["2025-06-18", "2025-11-25"]) {
      const at = toolsFor(undefined, version) as { name: string; outputSchema?: unknown }[];
      expect(at.filter((t) => t.outputSchema).length, version).toBe(Object.keys(OUTPUT_SCHEMAS).length);
    }
  });
});
