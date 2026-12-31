import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PRP_BLOCK_RESULT_ADVERTISED_INPUT_SCHEMA,
  PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA,
  PRP_BLOCK_TOOL_DESCRIPTION,
  PRP_COMPLETION_RESULT_ADVERTISED_INPUT_SCHEMA,
  PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA,
  PRP_COMPLETION_TOOL_DESCRIPTION,
} from "../../contracts/completion-result.js";

import { canonicalOpenCodeMcpToolName, startOpenCodeMcpBridge, type OpenCodeMcpBridge } from "./mcp-bridge.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../../semantic-tools/catalog.js";

const bridges: OpenCodeMcpBridge[] = [];

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
});

async function rpc(
  bridge: OpenCodeMcpBridge,
  body: Record<string, unknown>,
  secret = bridge.secret,
) {
  return fetch(bridge.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
}

describe("OpenCode MCP bridge", () => {
  it("keeps a durable call pending across the ordinary timeout and replays its one result", async () => {
    let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    let complete!: (value: unknown) => void;
    const result = new Promise<unknown>(resolve => { complete = resolve; });
    const aborted = vi.fn();
    const handler = vi.fn(({ signal }) => {
      signal.addEventListener("abort", aborted, { once: true });
      started();
      return result;
    });
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.write", inputSchema: { type: "object" } }],
      timeoutMs: null,
      handler,
    });
    bridges.push(bridge);
    const request = { id: "durable-write", method: "tools/call", params: { name: "documents.write", arguments: {} } };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = rpc(bridge, request).then(response => response.json());
    try {
      await begun;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(aborted).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      complete({ receipt: "saved-once" });
    }
    const delivered = await pending;
    expect(delivered).toMatchObject({ result: { content: [{ text: '{"receipt":"saved-once"}' }] } });
    expect(await (await rpc(bridge, request)).json()).toEqual(delivered);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("cancels an unanswered durable call when the bridge closes without inventing a result", async () => {
    let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    const aborted = vi.fn();
    const handler = vi.fn(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { aborted(); reject(new Error("unknown outcome")); }, { once: true });
      started();
    }));
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.write", inputSchema: { type: "object" } }], timeoutMs: null, handler,
    });
    const pending = rpc(bridge, { id: "close-durable", method: "tools/call", params: { name: "documents.write", arguments: {} } });
    await begun;
    await bridge.close();
    expect(await (await pending).json()).toMatchObject({ result: { isError: true, content: [{ text: "Paperclip tool call cancelled" }] } });
    expect(aborted).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
  });

  it("abandons a call on disconnect only after every waiting connection is gone", async () => {
    let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    const aborted = vi.fn();
    const handler = vi.fn(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { aborted(); reject(new Error("abandoned")); }, { once: true });
      started();
    }));
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.write", inputSchema: { type: "object" } }], timeoutMs: null, handler,
    });
    bridges.push(bridge);
    const body = JSON.stringify({ jsonrpc: "2.0", id: "retried", method: "tools/call", params: { name: "documents.write", arguments: {} } });
    const post = (signal: AbortSignal) => fetch(bridge.url, {
      method: "POST", body, signal,
      headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
    });
    const first = new AbortController();
    const retry = new AbortController();
    const firstResponse = post(first.signal).catch(() => "dropped");
    await begun;
    const retryResponse = post(retry.signal).catch(() => "dropped");
    await new Promise(resolve => setTimeout(resolve, 50));
    first.abort();
    expect(await firstResponse).toBe("dropped");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(aborted).not.toHaveBeenCalled();
    retry.abort();
    expect(await retryResponse).toBe("dropped");
    for (let attempt = 0; attempt < 100 && !aborted.mock.calls.length; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(aborted).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
  });

  it("binds to loopback, requires authentication, and exposes only its closed catalog", async () => {
    const bridge = await startOpenCodeMcpBridge({
      secret: "session-secret",
      tools: [{ name: "documents.read", description: "Read", inputSchema: { type: "object" } }],
      handler: async () => ({ ok: true }),
    });
    bridges.push(bridge);
    expect(new URL(bridge.url).hostname).toBe("127.0.0.1");
    expect((await rpc(bridge, { id: 1, method: "tools/list" }, "wrong")).status).toBe(401);
    const listed = await rpc(bridge, { id: 2, method: "tools/list" });
    expect(await listed.json()).toMatchObject({
      result: { tools: [
        { name: "documents.read" },
        { name: "paperclip_finish", description: PRP_COMPLETION_TOOL_DESCRIPTION, inputSchema: PRP_COMPLETION_RESULT_ADVERTISED_INPUT_SCHEMA },
        { name: "paperclip_block", description: PRP_BLOCK_TOOL_DESCRIPTION, inputSchema: PRP_BLOCK_RESULT_ADVERTISED_INPUT_SCHEMA },
      ] },
    });
  });

  it.each([[], ["paperclip_finish"], ["paperclip_block"], ["paperclip_finish", "paperclip_block"]])("offers exactly the completion tools in a complete catalog: %j", async (...names) => {
    const bridge = await startOpenCodeMcpBridge({ secret: "session-secret", addCompletionTools: false, handler: vi.fn(),
      tools: ["documents.read", ...names].map(name => ({ name, inputSchema: { type: "object" } })) });
    bridges.push(bridge);
    const listed = await (await rpc(bridge, { id: 1, method: "tools/list" })).json() as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map(tool => tool.name)).toEqual(["documents.read", ...names]);
  });

  it("neither offers nor runs the completion tools when the controller did not authorize them", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const bridge = await startOpenCodeMcpBridge({ secret: "session-secret", tools: [], addCompletionTools: false, handler });
    bridges.push(bridge);
    expect(await (await rpc(bridge, { id: 1, method: "tools/list" })).json()).toMatchObject({ result: { tools: [] } });
    const called = await rpc(bridge, { id: 2, method: "tools/call", params: { name: "paperclip_finish", arguments: {} } });
    expect(await called.json()).toMatchObject({ result: { isError: true, content: [{ text: "Unsupported tool." }] } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("advertises slimmer schemas for caller-supplied terminal tools and request_human_input while preserving full call validation", async () => {
    const { CAPABILITY_SEMANTIC_TOOL_CATALOG } = await import("../../semantic-tools/catalog.js");
    const rhi = CAPABILITY_SEMANTIC_TOOL_CATALOG.find(tool => tool.operationId === "request_human_input")!;
    const bridge = await startOpenCodeMcpBridge({
      secret: "session-secret",
      tools: [
        { name: "paperclip_finish", description: PRP_COMPLETION_TOOL_DESCRIPTION, inputSchema: structuredClone(PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA) },
        { name: "paperclip_block", description: PRP_BLOCK_TOOL_DESCRIPTION, inputSchema: structuredClone(PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA) },
        { name: "request_human_input", description: rhi.description, inputSchema: structuredClone(rhi.inputSchema as Record<string, unknown>) },
      ],
      handler: async () => ({ ok: true }),
    });
    bridges.push(bridge);
    const listed = await (await rpc(bridge, { id: 1, method: "tools/list" })).json() as {
      result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    };
    const byName = new Map(listed.result.tools.map(tool => [tool.name, tool.inputSchema]));
    expect(byName.get("paperclip_finish")).toEqual(PRP_COMPLETION_RESULT_ADVERTISED_INPUT_SCHEMA);
    expect(byName.get("paperclip_block")).toEqual(PRP_BLOCK_RESULT_ADVERTISED_INPUT_SCHEMA);
    expect(((byName.get("request_human_input")?.properties as Record<string, { properties?: Record<string, unknown> }>)?.payload?.properties)).not.toHaveProperty("questions");

    // Supplied call validator still admits legacy aliases on paperclip_finish.
    const legacyFinish = await (await rpc(bridge, {
      id: 2,
      method: "tools/call",
      params: {
        name: "paperclip_finish",
        arguments: {
          schema: "paperclip_finish",
          reportedWorkDisposition: "completed",
          summary: "Done.",
          completionClaim: {
            contractRevision: "rev-1",
            objectiveSatisfied: true,
            criteria: [{ criterionId: "c1", status: "passed", evidenceRefs: ["e1"] }],
            remainingWork: [],
          },
          evidence: [{ ref: "e1" }],
          verification: [{ command: "pnpm test", status: "pass" }],
        },
      },
    })).json() as { result: { isError?: boolean } };
    expect(legacyFinish.result.isError).not.toBe(true);

    // Supplied call validator still rejects malformed legacy payload.questions shapes.
    const malformedLegacyQuestions = await (await rpc(bridge, {
      id: 3,
      method: "tools/call",
      params: {
        name: "request_human_input",
        arguments: {
          idempotencyKey: "bad-legacy-q",
          interactionKind: "questions",
          title: "Pick one",
          prompt: "Choose",
          continuationPolicy: "wake_assignee",
          payload: { questions: [{ id: "q1", prompt: "Missing selectionMode and options" }] },
        },
      },
    })).json() as { result: { isError?: boolean } };
    expect(malformedLegacyQuestions.result.isError).toBe(true);
  });

  it("delivers a complete large assigned-tool result and replays its receipt without repeating the action", async () => {
    const files = Array.from({ length: 27 }, (_, index) => ({
      filename: `src/public-fixture-${index}.ts`,
      patch: `@@ synthetic public fixture ${index} @@\n${"+ documented change\n".repeat(220)}`,
    }));
    const data = { items: files, page: 1, hasMore: false, receipt: "LAST_FILE_AND_RECEIPT_INTACT" };
    const result = { content: [{ type: "text", text: JSON.stringify(data) }], data };
    expect(JSON.stringify(result).length).toBeGreaterThan(111_877);
    const handler = vi.fn(async () => result);
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "paperclip_call_assigned_tool", inputSchema: { type: "object" } }], handler,
    });
    bridges.push(bridge);
    const request = { id: "large-result", method: "tools/call", params: { name: "paperclip_call_assigned_tool", arguments: {} } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await (await rpc(bridge, request)).json() as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(response.result.content[0]!.text)).toEqual(result);
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("preserves producer-sized pages with UTF-8 and heavily escaped nested data", async () => {
    const chunk = '\"\\\n\t\u0000😀';
    const result = { responseText: { nextOffsetBytes: 300_000, totalBytes: 600_000 }, data: chunk.repeat(25_000) };
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(500_000);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(64 * 1024);
    // The driver returns a controller text item, not the raw app page. Its
    // encoded JSON must survive a second layer of escaping at this boundary.
    const controllerResult = { text: JSON.stringify(result), type: "inputText" };
    expect(Buffer.byteLength(JSON.stringify(controllerResult))).toBeGreaterThan(500_000);
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "read_tool_result", inputSchema: { type: "object" } }], handler: async () => controllerResult,
    });
    bridges.push(bridge);
    const response = await (await rpc(bridge, { id: "page", method: "tools/call", params: { name: "read_tool_result", arguments: {} } })).json() as { result: { content: Array<{ text: string }> } };
    const delivered = JSON.parse(response.result.content[0]!.text) as typeof controllerResult;
    expect(delivered).toEqual(controllerResult);
    expect(JSON.parse(delivered.text)).toEqual(result);
  });

  it.each([
    ["UTF-8 scalar", () => ({ data: "😀".repeat(300_000) })],
    ["escaped scalar", () => ({ data: "\u0000".repeat(200_000) })],
    ["many fields", () => Array.from({ length: 600_000 }, () => 0)],
  ])("rejects an oversized %s without a partial success or repeating the completed call", async (_name, makeResult) => {
    const handler = vi.fn(async () => makeResult());
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "assigned.write", inputSchema: { type: "object" } }], handler,
    });
    bridges.push(bridge);
    const request = { id: "write-receipt", method: "tools/call", params: { name: "assigned.write", arguments: {} } };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await (await rpc(bridge, request)).json()).toMatchObject({
        result: { isError: true, content: [{ text: expect.stringContaining("may already have completed; do not repeat it") }] },
      });
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("admits runner-private extension operations without advertising them to the model", async () => {
    const handler = vi.fn(async ({ tool }) => ({ decision: tool === "__paperclip_permission" ? "accept" : "decline" }));
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.read", inputSchema: { type: "object" } }],
      privateTools: [{ name: "__paperclip_permission", inputSchema: { type: "object" } }],
      handler,
    });
    bridges.push(bridge);
    const listed = await (await rpc(bridge, { id: 1, method: "tools/list" })).json() as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map((tool) => tool.name)).not.toContain("__paperclip_permission");
    expect(await (await rpc(bridge, {
      id: "permission-1",
      method: "tools/call",
      params: { name: "__paperclip_permission", arguments: {} },
    })).json()).toMatchObject({ result: { content: [{ text: "{\"decision\":\"accept\"}" }] } });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tool: "__paperclip_permission" }));
  });

  it("maps prefixed names and replays identical duplicate calls exactly once", async () => {
    const handler = vi.fn(async () => ({ value: 7 }));
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.read", inputSchema: { type: "object" } }],
      handler,
    });
    bridges.push(bridge);
    const request = { id: "call-1", method: "tools/call", params: { name: "paperclip_documents.read", arguments: { id: "doc" } } };
    expect(await (await rpc(bridge, request)).json()).toMatchObject({ result: { content: [{ text: "{\"value\":7}" }] } });
    expect(await (await rpc(bridge, request)).json()).toMatchObject({ result: { content: [{ text: "{\"value\":7}" }] } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tool: "documents.read", callId: "call-1", arguments: { id: "doc" } }));
  });

  it("fails conflicting duplicate identities and handler errors closed", async () => {
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.read", inputSchema: { type: "object" } }],
      handler: async () => { throw new Error("denied"); },
    });
    bridges.push(bridge);
    const failed = await rpc(bridge, { id: "call-2", method: "tools/call", params: { name: "documents.read", arguments: { id: "a" } } });
    expect(await failed.json()).toMatchObject({ result: { isError: true, content: [{ text: "denied" }] } });
    const conflict = await rpc(bridge, { id: "call-2", method: "tools/call", params: { name: "documents.read", arguments: { id: "b" } } });
    expect(await conflict.json()).toMatchObject({ result: { isError: true, content: [{ text: "Duplicate call identity conflict." }] } });
  });

  it("preserves declared prefixed operation IDs through HTTP MCP and rejects undeclared aliases", async () => {
    const names = ["paperclip_search_assigned_tools", "paperclip_call_assigned_tool", "search_assigned_tools", "call_assigned_tool"];
    const handler = vi.fn(async call => ({ operation: call.tool }));
    const bridge = await startOpenCodeMcpBridge({ advertiseAssignedToolAliases: true, tools: names.map(name => ({ name, inputSchema: { type: "object" } })), handler });
    bridges.push(bridge);
    const listed = await (await rpc(bridge, { id: "list", method: "tools/list" })).json() as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map(tool => tool.name)).toEqual([...names, "paperclip_finish", "paperclip_block"]);
    for (const [i, name] of names.entries()) {
      for (const [j, prefix] of ["", "paperclip_", "paperclip__", "paperclip."].entries()) {
        const called = prefix === "paperclip_" && !name.startsWith("paperclip_") ? name : prefix + name;
        const result = await (await rpc(bridge, { id: `call-${i}-${j}`, method: "tools/call", params: { name: called, arguments: {} } })).json();
        expect(result).toMatchObject({ result: { content: [{ text: JSON.stringify({ operation: name }) }] } });
      }
    }
    const before = handler.mock.calls.length;
    expect(await (await rpc(bridge, { id: "unknown", method: "tools/call", params: { name: "paperclip_unassigned_tool", arguments: {} } })).json()).toMatchObject({ result: { isError: true } });
    expect(handler).toHaveBeenCalledTimes(before);
  });

  it("lists a single-prefix OpenCode search across catalog reads and dispatches its admitted identity", async () => {
    const name = "paperclip_search_assigned_tools";
    const handler = vi.fn(async (call: { tool: string }) => ({ operation: call.tool }));
    const bridge = await startOpenCodeMcpBridge({
      advertiseAssignedToolAliases: true,
      tools: [{ name, inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }],
      handler,
    });
    bridges.push(bridge);
    for (const id of [1, 2]) {
      const list = await (await rpc(bridge, { id, method: "tools/list" })).json() as { result: { tools: { name: string }[] } };
      const registry = new Map(list.result.tools.map(tool => [`paperclip_${tool.name}`, tool.name]));
      expect(registry.get(name)).toBe("search_assigned_tools");
      expect(registry.get(`paperclip_${name}`)).toBe(name);
      const params = { name: registry.get(name), arguments: id === 1 ? {} : { query: "sample" } };
      const reply = await (await rpc(bridge, { id: id + 2, method: "tools/call", params })).json();
      if (id === 1) expect(reply).toMatchObject({ result: { isError: true } });
      else expect(reply).toMatchObject({ result: { content: [{ text: JSON.stringify({ operation: name }) }] } });
    }
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tool: name, arguments: { query: "sample" } }));
  });

  it.each(["search_assigned_tools", "call_assigned_tool"])("routes all transport prefixes for %s", async alias => {
    const name = `paperclip_${alias}`;
    const handler = vi.fn(async () => ({}));
    const bridge = await startOpenCodeMcpBridge({
      advertiseAssignedToolAliases: true,
      tools: [{ name, inputSchema: { type: "object" } }],
      handler,
    });
    bridges.push(bridge);
    const list = await (await rpc(bridge, { id: "list", method: "tools/list" })).json();
    expect(list).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: alias })]) } });
    for (const [id, prefix] of ["", "paperclip_", "paperclip__", "paperclip."].entries()) {
      const params = { name: prefix + alias, arguments: {} };
      await (await rpc(bridge, { id, method: "tools/call", params })).json();
      expect(handler).toHaveBeenNthCalledWith(id + 1, expect.objectContaining({ tool: name }));
    }
  });

  it("suppresses an alias when OpenCode sanitizes another name to it", async () => {
    const handler = vi.fn(async () => ({}));
    const names = ["paperclip_search_assigned_tools", "search.assigned.tools"];
    const bridge = await startOpenCodeMcpBridge({
      advertiseAssignedToolAliases: true,
      addCompletionTools: false,
      tools: names.map(name => ({ name, inputSchema: { type: "object" } })),
      handler,
    });
    bridges.push(bridge);
    const list = await (await rpc(bridge, { id: 1, method: "tools/list" })).json();
    expect(list).toMatchObject({ result: { tools: names.map(name => ({ name })) } });
    const params = { name: "search_assigned_tools", arguments: {} };
    expect(await (await rpc(bridge, { id: 2, method: "tools/call", params })).json()).toMatchObject({ result: { isError: true } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("keeps private discovery out of the OpenCode catalog", async () => {
    const handler = vi.fn(async () => ({}));
    const bridge = await startOpenCodeMcpBridge({
      advertiseAssignedToolAliases: true,
      addCompletionTools: false,
      privateTools: [{ name: "paperclip_search_assigned_tools", inputSchema: { type: "object" } }],
      handler,
    });
    bridges.push(bridge);
    expect(await (await rpc(bridge, { id: 1, method: "tools/list" })).json()).toMatchObject({ result: { tools: [] } });
    const params = { name: "search_assigned_tools", arguments: {} };
    expect(await (await rpc(bridge, { id: 2, method: "tools/call", params })).json()).toMatchObject({ result: { isError: true } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not authorize a shortened operation when only its prefixed name is declared", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const bridge = await startOpenCodeMcpBridge({ tools: [{ name: "paperclip_search_assigned_tools", inputSchema: { type: "object" } }], handler });
    bridges.push(bridge);
    expect(await (await rpc(bridge, { id: "short", method: "tools/call", params: { name: "search_assigned_tools", arguments: {} } })).json()).toMatchObject({ result: { isError: true } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("normalizes all supported OpenCode MCP prefixes", () => {
    expect(canonicalOpenCodeMcpToolName("paperclip_documents.read")).toBe("documents.read");
    expect(canonicalOpenCodeMcpToolName("paperclip__documents.read")).toBe("documents.read");
    expect(canonicalOpenCodeMcpToolName("paperclip.documents.read")).toBe("documents.read");
    expect(canonicalOpenCodeMcpToolName("paperclip_paperclip_finish")).toBe("paperclip_finish");
  });

  it("validates inputs before dispatch", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const bridge = await startOpenCodeMcpBridge({
      tools: [{
        name: "documents.read",
        inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } }, additionalProperties: false },
      }],
      handler,
    });
    bridges.push(bridge);
    const response = await rpc(bridge, {
      id: "invalid",
      method: "tools/call",
      params: { name: "documents.read", arguments: { id: 9 } },
    });
    expect(await response.json()).toMatchObject({ result: { isError: true } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("times out and cancels in-flight calls", async () => {
    const observed = vi.fn();
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.read", inputSchema: { type: "object" } }],
      timeoutMs: 20,
      handler: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => { observed(); reject(new Error("aborted")); }, { once: true });
      }),
    });
    bridges.push(bridge);
    const response = await rpc(bridge, {
      id: "slow-call",
      method: "tools/call",
      params: { name: "documents.read", arguments: {} },
    });
    expect(await response.json()).toMatchObject({ result: { isError: true, content: [{ text: "Paperclip tool call timed out" }] } });
    expect(observed).toHaveBeenCalledOnce();
  });

  it("allows human-gated private calls to outlive ordinary tool timeouts", async () => {
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.read", inputSchema: { type: "object" } }],
      privateTools: [{ name: "__paperclip_runtime_input", inputSchema: { type: "object" } }],
      timeoutMs: 20,
      privateToolTimeoutMs: 200,
      handler: async ({ tool }) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { tool, resolved: true };
      },
    });
    bridges.push(bridge);
    const response = await rpc(bridge, {
      id: "human-input",
      method: "tools/call",
      params: { name: "__paperclip_runtime_input", arguments: {} },
    });
    expect(await response.json()).toMatchObject({
      result: { content: [{ text: expect.stringContaining("\"resolved\":true") }] },
    });
  });

  it.each([undefined, null])("honors MCP cancellation notifications (timeout=%s)", async timeoutMs => {
    const started = vi.fn();
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "documents.read", inputSchema: { type: "object" } }],
      timeoutMs,
      handler: ({ signal }) => new Promise((_resolve, reject) => {
        started();
        signal.addEventListener("abort", () => reject(new Error("handler aborted")), { once: true });
      }),
    });
    bridges.push(bridge);
    const pending = rpc(bridge, {
      id: "cancel-me",
      method: "tools/call",
      params: { name: "documents.read", arguments: {} },
    });
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    expect((await rpc(bridge, {
      method: "notifications/cancelled",
      params: { requestId: "cancel-me", reason: "turn stopped" },
    })).status).toBe(202);
    expect(await (await pending).json()).toMatchObject({
      result: { isError: true, content: [{ text: "Paperclip tool call cancelled" }] },
    });
  });
});

it("reports admitted schema rejections without invoking handlers or widening authentication", async () => {
  const handler = vi.fn(async () => ({ accepted: true }));
  const rejected = vi.fn();
  const bridge = await startOpenCodeMcpBridge({
    tools: [{ name: "probe", inputSchema: { type: "object" } }], handler, onRejectedCall: rejected,
  });
  bridges.push(bridge);
  const body = { id: "bad", method: "tools/call", params: { name: "probe", arguments: [] } };
  expect((await rpc(bridge, body, "wrong")).status).toBe(401);
  await rpc(bridge, { ...body, params: { name: "unassigned", arguments: [] } });
  expect(rejected).not.toHaveBeenCalled();
  expect(await (await rpc(bridge, body)).json()).toMatchObject({ result: { isError: true } });
  expect(rejected).toHaveBeenCalledExactlyOnceWith({ tool: "probe", callId: "bad", arguments: [] }, expect.stringContaining("Invalid tool input"));
  expect(handler).not.toHaveBeenCalled();
});
it("keeps schema rejection intact when its observer fails", async () => {
  const handler = vi.fn(async () => ({}));
  const bridge = await startOpenCodeMcpBridge({ handler, onRejectedCall: () => { throw new Error("observer unavailable"); } });
  bridges.push(bridge);
  expect(await (await rpc(bridge, { id: 1, method: "tools/call", params: { name: "paperclip_finish", arguments: {} } })).json()).toMatchObject({ result: { isError: true } });
  expect(handler).not.toHaveBeenCalled();
});
it("reports conflicting request IDs without repeating the accepted action", async () => {
  const handler = vi.fn(async () => ({ accepted: true }));
  const rejected = vi.fn();
  const bridge = await startOpenCodeMcpBridge({ tools: [{ name: "probe", inputSchema: { type: "object" } }], handler, onRejectedCall: rejected });
  bridges.push(bridge);
  const body = { id: "same", method: "tools/call", params: { name: "probe", arguments: { name: "first" } } };
  await rpc(bridge, body);
  expect(await (await rpc(bridge, { ...body, params: { name: "probe", arguments: { name: "second" } } })).json()).toMatchObject({ result: { isError: true } });
  expect(handler).toHaveBeenCalledOnce();
  expect(rejected).toHaveBeenCalledExactlyOnceWith({ tool: "probe", callId: "same", arguments: { name: "second" } }, "Duplicate call identity conflict.");
});

// The schema owner supplies scope policy; the transport only returns its guidance.
it("returns missing-field guidance before dispatch and accepts an explicit retry", async () => {
  const guidance = "Use the requested task UUID. For the active task, use read_document with key only.";
  const handler = vi.fn(async () => ({ accepted: true }));
  const bridge = await startOpenCodeMcpBridge({ tools: [{ name: "read_task_document", inputSchema: {
    type: "object", required: ["taskId", "key"], additionalProperties: false,
    properties: { taskId: { type: "string", description: guidance }, key: { type: "string" } },
  } }], handler });
  bridges.push(bridge);
  const request = { id: "scope-retry", method: "tools/call", params: { name: "read_task_document", arguments: { key: "sentry-case" } } };
  type ScopeResponse = { result: { isError?: boolean; content: Array<{ text: string }> } };
  const rejected = await (await rpc(bridge, request)).json() as ScopeResponse;
  expect(rejected).toMatchObject({ result: { isError: true } });
  expect(handler).not.toHaveBeenCalled();
  expect(rejected.result.content[0].text).toContain(guidance);
  const taskId = "00000000-0000-4000-8000-000000000005";
  const accepted = await (await rpc(bridge, { ...request, params: { ...request.params, arguments: { key: "sentry-case", taskId } } })).json() as ScopeResponse;
  expect(accepted.result.isError).not.toBe(true);
  expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { key: "sentry-case", taskId } }));
});

describe("repeated identical tool input rejections", () => {
  // On some hosts a tool call can arrive with no arguments on every call; the
  // runner corrects the second identical rejection and stops the third.
  const reassign = CAPABILITY_SEMANTIC_TOOL_CATALOG.find(tool => tool.operationId === "reassign_task")!;
  const call = (bridge: OpenCodeMcpBridge, id: string, args: unknown, name = "paperclip_reassign_task") =>
    rpc(bridge, { id, method: "tools/call", params: { name, arguments: args } })
      .then(response => response.json() as Promise<{ result: { isError?: boolean; content: Array<{ text: string }> } }>);

  it("corrects the second identical rejection with the expected properties and stops the third", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const bridge = await startOpenCodeMcpBridge({
      tools: [{ name: "reassign_task", description: reassign.description, inputSchema: reassign.inputSchema }], handler,
    });
    bridges.push(bridge);
    const first = (await call(bridge, "1", {})).result.content[0]!.text;
    expect(first).toMatch(/^Invalid tool input: missing required fields: idempotencyKey, taskId, assigneeActorId, expectedAssigneeActorId, expectedStatusVersion, reason\./);
    expect(first).not.toContain("rejected");

    const second = (await call(bridge, "2", {})).result.content[0]!.text;
    expect(second.startsWith(first)).toBe(true);
    expect(second).toContain("This exact call has now been rejected 2 times with the same arguments. Arguments received each time: none.");
    expect(second).toContain("Expected properties: required idempotencyKey, taskId, assigneeActorId, expectedAssigneeActorId, expectedStatusVersion, reason; optional assigneeUserId, expectedAssigneeUserId.");
    expect(second).toContain("Required fields idempotencyKey, taskId, assigneeActorId, expectedAssigneeActorId, expectedStatusVersion, reason did not arrive; if you sent them, send every field as a top-level argument of reassign_task in one call.");
    expect(second).not.toContain("wrong type");

    const third = (await call(bridge, "3", {})).result.content[0]!.text;
    expect(third).toMatch(/^This call was not accepted: reassign_task was already rejected 2 times in this run with these exact arguments\./);
    expect(third).toContain("Stop calling reassign_task with these arguments: change them, or stop and tell the user what blocked you.");
    expect((await call(bridge, "4", {})).result.content[0]!.text).toContain("already rejected 3 times");

    // Changed arguments are judged afresh, and a valid call still runs.
    const changed = (await call(bridge, "5", { idempotencyKey: "k" })).result.content[0]!.text;
    expect(changed).toMatch(/^Invalid tool input: missing required fields: taskId, assigneeActorId, expectedAssigneeActorId, expectedStatusVersion, reason\./);
    const valid = { idempotencyKey: "k", taskId: "task-1", assigneeActorId: "agent-2", expectedAssigneeActorId: "agent-1", expectedStatusVersion: 1, reason: "Go." };
    expect((await call(bridge, "6", valid)).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });

  // Recorded in chat-eval cohort 13: on the DigitalOcean host paperclip_finish
  // arrived with continuation as JSON text, and the same call was rejected
  // until the guard stopped it.
  it("accepts an object-typed field sent as JSON text and records the coercion", async () => {
    const handler = vi.fn(async () => ({ accepted: true }));
    const diagnostics: string[] = [];
    const bridge = await startOpenCodeMcpBridge({ handler, onDiagnostic: message => diagnostics.push(message) });
    bridges.push(bridge);
    const report = { summary: "s", completionClaim: { contractRevision: "r", objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [] };
    const continuation = { kind: "response_wake", summary: "wait", idempotencyKey: "k" };
    const response = await call(bridge, "c1", { ...report, reportedWorkDisposition: "yielded", continuation: JSON.stringify(continuation) }, "paperclip_finish");
    expect(response.result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { ...report, reportedWorkDisposition: "yielded", continuation } }));
    const coerced = diagnostics.map(message => JSON.parse(message)).filter(entry => entry.schema === "paperclip.runner.tool-input-coerced/v1");
    expect(coerced).toEqual([expect.objectContaining({ tool: "paperclip_finish", coercion: "json_string_to_object", paths: ["/continuation"] })]);
    expect(JSON.stringify(coerced)).not.toContain("wait");
  });

  it("records a coercion only for a newly admitted call, never for a rejected or replayed one", async () => {
    const handler = vi.fn(async () => ({ accepted: true }));
    const diagnostics: string[] = [];
    const bridge = await startOpenCodeMcpBridge({ handler, onDiagnostic: message => diagnostics.push(message) });
    bridges.push(bridge);
    const coercions = () => diagnostics.map(message => JSON.parse(message)).filter(entry => entry.schema === "paperclip.runner.tool-input-coerced/v1");
    const report = { summary: "s", completionClaim: { contractRevision: "r", objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [] };
    const continuation = JSON.stringify({ kind: "response_wake", summary: "wait", idempotencyKey: "k" });
    const rejected = await call(bridge, "r1", { ...report, reportedWorkDisposition: "done", continuation }, "paperclip_finish");
    expect(rejected.result.isError).toBe(true);
    expect(coercions()).toEqual([]);
    const sent = { ...report, reportedWorkDisposition: "yielded", continuation };
    expect((await call(bridge, "y1", sent, "paperclip_finish")).result.isError).toBeUndefined();
    expect((await call(bridge, "y1", sent, "paperclip_finish")).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
    expect(coercions()).toHaveLength(1);
  });

  it("never parses text in a field that accepts text, nor text that is not an object", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const bridge = await startOpenCodeMcpBridge({ tools: [{ name: "note", inputSchema: {
      type: "object", required: ["body", "options"], additionalProperties: false,
      properties: { body: { type: "string" }, options: { type: "object", required: ["mode"], properties: { mode: { type: "string" } } } },
    } }], handler });
    bridges.push(bridge);
    const body = '{"mode":"x"}';
    expect((await call(bridge, "n1", { body, options: '{"mode":"fast"}' }, "note")).result.isError).toBeUndefined();
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: { body, options: { mode: "fast" } } }));
    for (const [id, options] of [["n2", "[1]"], ["n3", "fast"], ["n4", '{"mode":']]) {
      const rejected = await call(bridge, id, { body, options }, "note");
      expect(rejected.result.isError).toBe(true);
      expect(rejected.result.content[0]!.text).toContain("/options must be object");
    }
    // Parsed text that is still invalid is reported by what is wrong inside it.
    const inner = await call(bridge, "n5", { body, options: '{"mode":1}' }, "note");
    expect(inner.result.content[0]!.text).toBe("Invalid tool input: /options/mode must be string");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("parses object items sent as JSON text inside arrays, and never parses text items", async () => {
    const handler = vi.fn(async () => ({ accepted: true }));
    const diagnostics: string[] = [];
    const bridge = await startOpenCodeMcpBridge({ handler, onDiagnostic: message => diagnostics.push(message) });
    bridges.push(bridge);
    const claim = { contractRevision: "r", objectiveSatisfied: true, criteria: [], remainingWork: [{ description: "Polish copy", blocksCompletion: false }] };
    const sent = { summary: "s", reportedWorkDisposition: "done", verification: [],
      evidence: [JSON.stringify({ ref: "doc:plan" })],
      completionClaim: { ...claim, remainingWork: [JSON.stringify(claim.remainingWork[0])] } };
    expect((await call(bridge, "a1", sent, "paperclip_finish")).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: {
      ...sent, evidence: [{ ref: "doc:plan" }], completionClaim: claim,
    } }));
    const coerced = diagnostics.map(message => JSON.parse(message)).filter(entry => entry.schema === "paperclip.runner.tool-input-coerced/v1");
    expect(coerced).toEqual([expect.objectContaining({ paths: ["/evidence/0", "/completionClaim/remainingWork/0"] })]);

    const tags = await startOpenCodeMcpBridge({ tools: [{ name: "tag", inputSchema: {
      type: "object", required: ["labels"], properties: { labels: { type: "array", items: { type: "string" } } },
    } }], handler });
    bridges.push(tags);
    expect((await call(tags, "t1", { labels: ['{"a":1}'] }, "tag")).result.isError).toBeUndefined();
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ arguments: { labels: ['{"a":1}'] } }));
  });

  it("says that fields with the wrong type arrived instead of saying they did not arrive", async () => {
    const bridge = await startOpenCodeMcpBridge({ handler: async () => ({ accepted: true }) });
    bridges.push(bridge);
    const report = { summary: "s", completionClaim: { contractRevision: "r", objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [] };
    const args = { ...report, reportedWorkDisposition: "yielded", continuation: "wait for the reply" };
    await call(bridge, "w1", args, "paperclip_finish");
    const second = (await call(bridge, "w2", args, "paperclip_finish")).result.content[0]!.text;
    expect(second).toContain("This exact call has now been rejected 2 times");
    expect(second).toContain("Every field you sent arrived, but one has the wrong type: continuation must be an object or null, not text (send the object itself, not its JSON as quoted text).");
    expect(second).not.toContain("did not arrive");
    const third = (await call(bridge, "w3", args, "paperclip_finish")).result.content[0]!.text;
    expect(third).toContain("continuation must be an object or null, not text");
    expect(third).not.toContain("did not arrive");
  });

  it("applies the completion tool's continuation rule outside its advertised schema", async () => {
    const bridge = await startOpenCodeMcpBridge({ handler: async () => ({ accepted: true }) });
    bridges.push(bridge);
    const report = { summary: "s", completionClaim: { contractRevision: "r", objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [] };
    const continuation = { kind: "response_wake", summary: "wait", idempotencyKey: "k" };
    expect((await call(bridge, "f1", { ...report, reportedWorkDisposition: "done", continuation }, "paperclip_finish")).result.content[0]!.text)
      .toBe('Invalid tool input for paperclip_finish: continuation is only for reportedWorkDisposition: "yielded". Use continuation: null or omit it for done, completed, or needs_review.');
    expect((await call(bridge, "f2", { ...report, reportedWorkDisposition: "yielded", continuation }, "paperclip_finish")).result.isError).toBeUndefined();
  });
});
