import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import {
  SERVED_SCHEMA_CACHE_MAX_BYTES,
  SERVED_SCHEMA_CACHE_MAX_ENTRIES,
  servedToolSchemaCacheStats,
  startRunnerToolBridge,
  type RunnerToolBridge,
} from "./runner-tool-bridge.js";

type FixtureCase = { name: string; accepted: boolean; schema: Record<string, unknown>; valid?: unknown[]; invalid?: unknown[] };
const fixtures = JSON.parse(readFileSync(new URL("../../test/fixtures/tool-input-schema-fixtures.json", import.meta.url), "utf8")) as { cases: FixtureCase[] };
const bridges: RunnerToolBridge[] = [];
afterEach(async () => { await Promise.all(bridges.splice(0).map(bridge => bridge.close())); });

async function rpc(bridge: RunnerToolBridge, body: Record<string, unknown>) {
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
  return await response.json() as { id?: unknown; result: { tools?: Array<{ name: string }>; isError?: boolean } };
}

it("starts with every app schema dialect, reused $id values and an uncompilable schema, validating each tool on its own", async () => {
  const calls: string[] = [];
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    tools: [
      { name: "get_task_context", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
      ...fixtures.cases.map(fixture => ({ name: `app_${fixture.name}`, description: fixture.name, inputSchema: fixture.schema })),
    ],
    handler: async call => { calls.push(call.tool); return { ok: true }; },
  });
  bridges.push(bridge);
  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools!.map(tool => tool.name);
  expect(listed).toEqual([
    "get_task_context",
    ...fixtures.cases.filter(fixture => fixture.accepted).map(fixture => `app_${fixture.name}`),
    "paperclip_finish",
    "paperclip_block",
  ]);
  let id = 2;
  for (const fixture of fixtures.cases) {
    const name = `app_${fixture.name}`;
    if (!fixture.accepted) {
      expect((await rpc(bridge, { id: id++, method: "tools/call", params: { name, arguments: {} } })).result.isError).toBe(true);
      continue;
    }
    for (const input of fixture.valid ?? []) {
      expect((await rpc(bridge, { id: id++, method: "tools/call", params: { name, arguments: input } })).result.isError).not.toBe(true);
    }
    for (const input of fixture.invalid ?? []) {
      expect((await rpc(bridge, { id: id++, method: "tools/call", params: { name, arguments: input } })).result.isError).toBe(true);
    }
  }
  expect(calls.filter(name => !fixtures.cases.some(fixture => fixture.accepted && `app_${fixture.name}` === name))).toEqual([]);
  expect((await rpc(bridge, { id: id++, method: "tools/call", params: { name: "get_task_context", arguments: { unexpected: true } } })).result.isError).toBe(true);
  expect((await rpc(bridge, { id: id++, method: "tools/call", params: { name: "paperclip_finish", arguments: { summary: 1 } } })).result.isError).toBe(true);
  expect(calls).not.toContain("get_task_context");
  expect(calls).not.toContain("paperclip_finish");
});

it("refuses a Paperclip-owned private tool whose schema cannot compile", async () => {
  await expect(startRunnerToolBridge({
    tools: [],
    privateTools: [{ name: "__paperclip_permission", inputSchema: { type: "object", properties: { a: { type: "text" } } } }],
    handler: async () => ({ ok: true }),
  })).rejects.toThrow("has an invalid input schema");
});

it("caches pre-serialized tools/list payloads and isolates caller schema mutations across bridges", async () => {
  const mutableSchema: Record<string, unknown> = {
    type: "object",
    title: "MutableCallerSchema",
    description: "Original description",
    properties: {
      id: { type: "string", pattern: "^[a-z0-9-]+$", description: "Identifier" },
    },
    required: ["id"],
    additionalProperties: false,
  };
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    tools: [{ name: "custom_lookup", description: "Lookup item", inputSchema: mutableSchema }],
    handler: async () => ({ ok: true }),
  });
  bridges.push(bridge);

  mutableSchema.title = "MutatedAfterStart";
  (mutableSchema.properties as Record<string, unknown>).injected = { type: "string" };

  const stringifySpy = vi.spyOn(JSON, "stringify");
  try {
    const escapedId = 'req-"3"\\ok';
    const first = await rpc(bridge, { id: 1, method: "tools/list" });
    const second = await rpc(bridge, { id: "req-2", method: "tools/list" });
    const third = await rpc(bridge, { id: null, method: "tools/list" });
    const fourth = await rpc(bridge, { id: escapedId, method: "tools/list" });

    expect(first.id).toBe(1);
    expect(second.id).toBe("req-2");
    expect(third.id).toBeNull();
    expect(fourth.id).toBe(escapedId);
    expect(first.result.tools).toEqual(second.result.tools);
    expect(second.result.tools).toEqual(third.result.tools);
    expect(third.result.tools).toEqual(fourth.result.tools);
    const custom = first.result.tools!.find((tool) => tool.name === "custom_lookup") as
      | { name: string; inputSchema: Record<string, unknown> }
      | undefined;
    expect(custom).toBeDefined();
    expect(custom!.inputSchema.title).not.toBe("MutatedAfterStart");
    expect((custom!.inputSchema.properties as Record<string, unknown>).injected).toBeUndefined();

    const fullToolsStringifies = stringifySpy.mock.calls.filter(
      ([value]) => Array.isArray(value) && value.some((item) => item && typeof item === "object" && (item as { name?: unknown }).name === "custom_lookup"),
    );
    expect(fullToolsStringifies).toHaveLength(1);
  } finally {
    stringifySpy.mockRestore();
  }

  expect((await rpc(bridge, { id: 10, method: "tools/call", params: { name: "custom_lookup", arguments: { id: "abc-1", injected: "bad" } } })).result.isError).toBe(true);
  expect((await rpc(bridge, { id: 11, method: "tools/call", params: { name: "custom_lookup", arguments: { id: "abc-1" } } })).result.isError).not.toBe(true);
});

it("keys cached served schemas independently by dialect and compaction options and enforces byte bounds", async () => {
  const schema = {
    type: "object",
    title: "SharedDialectSchema",
    description: "Long description text",
    properties: {
      code: { type: "string", pattern: "^(?!bad)[a-z]+$", description: "Code field" },
    },
    required: ["code"],
    additionalProperties: false,
  };
  const re2OnlyBridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: false,
    tools: [{ name: "shared_tool", description: "Tool desc", inputSchema: schema }],
    handler: async () => ({ ok: true }),
  });
  const plainBridge = await startRunnerToolBridge({
    preserveToolNames: true,
    compactToolSchemas: false,
    tools: [{ name: "shared_tool", description: "Tool desc", inputSchema: schema }],
    handler: async () => ({ ok: true }),
  });
  const compactOnlyBridge = await startRunnerToolBridge({
    preserveToolNames: true,
    compactToolSchemas: true,
    tools: [{ name: "shared_tool", description: "Tool desc", inputSchema: schema }],
    handler: async () => ({ ok: true }),
  });
  bridges.push(re2OnlyBridge, plainBridge, compactOnlyBridge);

  const re2Tool = (await rpc(re2OnlyBridge, { id: 1, method: "tools/list" })).result.tools!.find((t) => t.name === "shared_tool") as
    | { inputSchema: { properties: { code: { pattern?: string; description?: string } } } }
    | undefined;
  const plainTool = (await rpc(plainBridge, { id: 2, method: "tools/list" })).result.tools!.find((t) => t.name === "shared_tool") as
    | { inputSchema: { properties: { code: { pattern?: string; description?: string } } } }
    | undefined;
  const compactTool = (await rpc(compactOnlyBridge, { id: 3, method: "tools/list" })).result.tools!.find((t) => t.name === "shared_tool") as
    | { inputSchema: { properties: { code: { pattern?: string; description?: string } } } }
    | undefined;

  expect(re2Tool!.inputSchema.properties.code.pattern).toBeUndefined();
  expect(re2Tool!.inputSchema.properties.code.description).toBe("Code field");
  expect(plainTool!.inputSchema.properties.code.pattern).toBe("^(?!bad)[a-z]+$");
  expect(plainTool!.inputSchema.properties.code.description).toBe("Code field");
  expect(compactTool!.inputSchema.properties.code.description).toBeUndefined();

  const largePad = "x".repeat(320_000);
  const largeTools = Array.from({ length: 60 }, (_, index) => ({
    name: `large_schema_tool_${index}`,
    inputSchema: {
      type: "object",
      title: `Large_${index}`,
      description: `${largePad}-${index}`,
      properties: { v: { type: "string" } },
    },
  }));
  const boundedBridge = await startRunnerToolBridge({
    preserveToolNames: true,
    tools: largeTools,
    handler: async () => ({ ok: true }),
  });
  bridges.push(boundedBridge);
  const stats = servedToolSchemaCacheStats();
  expect(stats.entries).toBeLessThanOrEqual(SERVED_SCHEMA_CACHE_MAX_ENTRIES);
  expect(stats.bytes).toBeLessThanOrEqual(SERVED_SCHEMA_CACHE_MAX_BYTES);
});
