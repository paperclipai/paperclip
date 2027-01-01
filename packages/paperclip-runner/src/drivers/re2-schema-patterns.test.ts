import { afterEach, expect, it } from "vitest";
import { taskDocumentKeySchema } from "../protocol-actions/task-document-key-schema.js";
import { compactToolDescription, compactToolInputSchema, re2Incompatibility, re2PortableSchema } from "./re2-schema-patterns.js";
import { startRunnerToolBridge, type RunnerToolBridge } from "./runner-tool-bridge.js";

const bridges: RunnerToolBridge[] = [];
afterEach(async () => { await Promise.all(bridges.splice(0).map(bridge => bridge.close())); });

async function rpc(bridge: RunnerToolBridge, body: Record<string, unknown>) {
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
  return await response.json() as { result: { tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>; isError?: boolean } };
}

it("rewrites ECMAScript \\u escapes in patterns to the RE2 form the Antigravity CLI's validator compiles", () => {
  const schema = { type: "object", properties: {
    key: taskDocumentKeySchema,
    escaped: { type: "string", pattern: "^a\\\\u0041$" },
    emoji: { type: "string", pattern: "^\\ud83d\\ude00$" },
    lone: { type: "string", pattern: "^\\ud83d$" },
    braced: { type: "string", pattern: "^\\u{1F600}$" },
    lookahead: { type: "string", pattern: "^(?!\\.)[a-z]+$" },
  }, patternProperties: { ["^x\\u0041$"]: { type: "string" } } };
  const portable = re2PortableSchema(schema) as { properties: Record<string, { pattern?: string }>; patternProperties: Record<string, unknown> };
  // The live failure: the CLI refused the whole toolbox for this one pattern.
  expect(portable.properties.key.pattern).not.toMatch(/(^|[^\\])(\\\\)*\\u/);
  expect(portable.properties.key.pattern).toContain(String.raw`\x{212a}`);
  expect(portable.properties.key.pattern).toContain(String.raw`[\x{0009}-\x{000d}`);
  // An escaped backslash followed by "u" is literal text, not an escape.
  expect(portable.properties.escaped.pattern).toBe(String.raw`^a\\u0041$`);
  expect(portable.properties.emoji.pattern).toBe(String.raw`^\x{1f600}$`);
  expect(portable.properties.braced.pattern).toBe(String.raw`^\x{1f600}$`);
  // A lone surrogate has no RE2 form: the pattern is left out (the bridge still validates it).
  expect(portable.properties.lone).toEqual({ type: "string" });
  expect(portable.properties.lookahead).toEqual({ type: "string" });
  expect(Object.keys(portable.patternProperties)).toEqual([String.raw`^x\x{0041}$`]);
  // The source schema is unchanged.
  expect(schema.properties.key.pattern).toBe(taskDocumentKeySchema.pattern);
});

it("serves RE2 patterns to the CLI while validating calls with the original schema", async () => {
  const calls: unknown[] = [];
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true, schemaPatternDialect: "re2",
    tools: [{ name: "read_document", inputSchema: { type: "object", properties: { key: taskDocumentKeySchema }, required: ["key"], additionalProperties: false } }],
    handler: async call => { calls.push(call.arguments); return { ok: true }; },
  });
  bridges.push(bridge);
  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools!;
  const served = (listed.find(tool => tool.name === "read_document")!.inputSchema.properties as Record<string, { pattern: string }>).key.pattern;
  expect(served).toContain(String.raw`\x{212a}`);
  expect(JSON.stringify(listed)).not.toMatch(/\\\\u[0-9a-fA-F]{4}/);
  expect((await rpc(bridge, { id: 2, method: "tools/call", params: { name: "read_document", arguments: { key: "plan" } } })).result.isError).not.toBe(true);
  expect((await rpc(bridge, { id: 3, method: "tools/call", params: { name: "read_document", arguments: { key: "x{212a}" } } })).result.isError).toBe(true);
  expect(calls).toEqual([{ key: "plan" }]);
});

function servedPatterns(value: unknown, path: string, out: Array<{ path: string; pattern: string }>): void {
  if (Array.isArray(value)) { value.forEach((item, index) => servedPatterns(item, `${path}[${index}]`, out)); return; }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "pattern" && typeof child === "string") out.push({ path, pattern: child });
    if (key === "patternProperties" && child && typeof child === "object") {
      for (const pattern of Object.keys(child)) out.push({ path: `${path}.patternProperties`, pattern });
    }
    servedPatterns(child, `${path}.${key}`, out);
  }
}

it("serves only RE2-compatible patterns for every Paperclip tool on the swarm route", async () => {
  const { PAPERCLIP_PROTOCOL_ACTIONS } = await import("../protocol-actions/index.js");
  const tools: Array<{ name: string; inputSchema: Record<string, unknown> }> = [];
  const collect = (value: unknown, name: string): void => {
    if (Array.isArray(value)) { value.forEach(item => collect(item, name)); return; }
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "inputSchema" && child && typeof child === "object") tools.push({ name: `${name}_${tools.length}`, inputSchema: child as Record<string, unknown> });
      else collect(child, name);
    }
  };
  for (const action of PAPERCLIP_PROTOCOL_ACTIONS) collect(action, String((action as { name?: unknown }).name ?? "action"));
  expect(tools.length).toBeGreaterThan(40);
  const bridge = await startRunnerToolBridge({ preserveToolNames: true, schemaPatternDialect: "re2", tools, handler: async () => ({ ok: true }) });
  bridges.push(bridge);
  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools!;
  const patterns: Array<{ path: string; pattern: string }> = [];
  for (const tool of listed) servedPatterns(tool.inputSchema, tool.name, patterns);
  // The live failure came from one such pattern, so the guard must see some.
  expect(patterns.some(entry => entry.pattern.includes(String.raw`\x{212a}`))).toBe(true);
  expect(patterns.flatMap(entry => {
    const problem = re2Incompatibility(entry.pattern);
    return problem ? [`${entry.path}: ${problem}: ${entry.pattern}`] : [];
  })).toEqual([]);
});

it("tells the model in plain words which rule a value broke when the CLI never saw the pattern", async () => {
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true, schemaPatternDialect: "re2",
    tools: [{ name: "read_document", inputSchema: { type: "object", properties: { key: taskDocumentKeySchema }, required: ["key"], additionalProperties: false } }],
    handler: async () => ({ ok: true }),
  });
  bridges.push(bridge);
  const response = await fetch(bridge.url, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_document", arguments: { key: "notes.md" } } }),
  });
  const result = (await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
  expect(result.isError).toBe(true);
  const text = result.content[0]!.text;
  expect(text).toMatch(/^Invalid tool input: \/key /);
  // The rule the served schema no longer carried, as the schema's own words.
  expect(text).toContain("key: Stable document identifier, not a filename or path");
});

it("compacts tools/list schemas below agy's MCP budget while preserving property names, enum/const literals, and full call validation", async () => {
  const { PAPERCLIP_SEMANTIC_ACTION_CATALOG } = await import("../catalog/semantic-action-catalog.js");
  const tools = PAPERCLIP_SEMANTIC_ACTION_CATALOG.map(action => ({
    name: action.operationId,
    description: action.description,
    inputSchema: action.inputSchema as Record<string, unknown>,
  }));
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    tools,
    handler: async () => ({ ok: true }),
  });
  bridges.push(bridge);
  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools!;

  // Exact set of admitted tool names must be served (nothing silently dropped).
  const expectedNames = new Set([
    ...PAPERCLIP_SEMANTIC_ACTION_CATALOG.map(action => action.operationId),
    "paperclip_finish",
    "paperclip_block",
  ]);
  expect(new Set(listed.map(tool => tool.name))).toEqual(expectedNames);

  // Measure both inputSchema UTF-8 bytes and full tool declaration UTF-8 bytes (name + description + inputSchema).
  const totalSchemaBytes = listed.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8"), 0);
  const totalDeclarationBytes = listed.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), "utf8"), 0);
  expect(totalSchemaBytes).toBeLessThan(25_000);
  expect(totalDeclarationBytes).toBeLessThan(35_000);
  for (const tool of listed as Array<{ name: string; description?: string }>) {
    expect(Buffer.byteLength(tool.description ?? "", "utf8")).toBeLessThanOrEqual(120);
  }

  // Property names that match JSON Schema metadata keywords must never be stripped.
  const createTask = listed.find(tool => tool.name === "create_task");
  const createTaskProps = (createTask?.inputSchema as { properties?: Record<string, unknown> })?.properties;
  expect(createTaskProps).toHaveProperty("title");
  expect(createTaskProps).toHaveProperty("description");

  // Nullable fields like set_task_monitor.monitor must keep null allowed so clearing works.
  const setTaskMonitor = listed.find(tool => tool.name === "set_task_monitor");
  expect(JSON.stringify(setTaskMonitor?.inputSchema)).toContain('"null"');

  // Oversized string enums (like create_project.icon's 363-icon catalog) are omitted from tools/list
  // to stay within MCP schema budgets, while tools/call still enforces the full original enum.
  const createProject = listed.find(tool => tool.name === "create_project");
  const createProjectIcon = (createProject?.inputSchema as { properties?: Record<string, Record<string, unknown>> })
    ?.properties?.icon;
  expect(createProjectIcon).toEqual({ type: ["string", "null"] });
  const acceptedIcon = await rpc(bridge, {
    id: 8,
    method: "tools/call",
    params: {
      name: "create_project",
      arguments: { idempotencyKey: "icon-valid-1", name: "Marketing", icon: "megaphone" },
    },
  });
  expect(acceptedIcon.result.isError).not.toBe(true);
  const rejectedIcon = await rpc(bridge, {
    id: 9,
    method: "tools/call",
    params: {
      name: "create_project",
      arguments: { idempotencyKey: "icon-invalid-1", name: "Marketing", icon: "not-a-real-icon" },
    },
  });
  expect(rejectedIcon.result.isError).toBe(true);

  // paperclip_finish, paperclip_block, and request_human_input must be present, compacted, and canonical-only.
  const finish = listed.find(tool => tool.name === "paperclip_finish") as { description?: string; inputSchema: Record<string, unknown> } | undefined;
  const block = listed.find(tool => tool.name === "paperclip_block") as { description?: string; inputSchema: Record<string, unknown> } | undefined;
  const humanInput = listed.find(tool => tool.name === "request_human_input") as { description?: string; inputSchema: Record<string, unknown> } | undefined;
  expect(finish).toBeDefined();
  expect(block).toBeDefined();
  expect(humanInput).toBeDefined();
  expect(finish!.description).toBe("Report completed work, an explicit approval or named reviewer handoff, or an explicit wait.");
  expect(block!.description?.endsWith(".")).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(finish), "utf8")).toBeLessThan(2_500);
  expect(Buffer.byteLength(JSON.stringify(block), "utf8")).toBeLessThan(2_500);
  expect(Buffer.byteLength(JSON.stringify(humanInput), "utf8")).toBeLessThan(2_500);
  expect((finish!.inputSchema.properties as Record<string, unknown>)).not.toHaveProperty("schema");
  expect((block!.inputSchema.properties as Record<string, unknown>)).not.toHaveProperty("schema");
  expect((block!.inputSchema.properties as Record<string, unknown>)).not.toHaveProperty("attentionRequests");
  const humanInputPayload = (humanInput!.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>).payload;
  if (humanInputPayload?.properties) {
    expect(humanInputPayload.properties).not.toHaveProperty("questions");
  }
  expect(JSON.stringify(humanInput!.inputSchema)).not.toContain('"allOf"');
  expect(JSON.stringify(finish!.inputSchema)).not.toContain('"if"');

  // Full live capability catalog (all 80 tools including request_human_input's full questionSet) must also stay under budget.
  const { CAPABILITY_SEMANTIC_TOOL_CATALOG } = await import("../semantic-tools/catalog.js");
  const liveBridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    tools: CAPABILITY_SEMANTIC_TOOL_CATALOG.map(tool => ({
      name: tool.operationId,
      description: tool.description,
      inputSchema: tool.inputSchema as Record<string, unknown>,
    })),
    handler: async () => ({ ok: true }),
  });
  bridges.push(liveBridge);
  const liveListed = (await rpc(liveBridge, { id: 1, method: "tools/list" })).result.tools!;
  const liveTotalBytes = liveListed.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), "utf8"), 0);
  expect(liveTotalBytes).toBeLessThan(40_500);
  const liveHumanInput = liveListed.find(tool => tool.name === "request_human_input")!;
  expect(Buffer.byteLength(JSON.stringify(liveHumanInput), "utf8")).toBeLessThan(2_500);
  expect(((liveHumanInput.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>).payload?.properties)).not.toHaveProperty("questions");
  expect(JSON.stringify(liveHumanInput.inputSchema)).not.toContain('"allOf"');

  // Full call validation still enforces legacy payload.questions item shape even though it is omitted from tools/list.
  const rejectedMalformedLegacyQuestions = await rpc(liveBridge, {
    id: 2,
    method: "tools/call",
    params: {
      name: "request_human_input",
      arguments: {
        idempotencyKey: "bad-legacy-q-1",
        interactionKind: "questions",
        title: "Choose option",
        prompt: "Pick one",
        continuationPolicy: "wake_assignee",
        payload: { questions: [{ id: "q1", prompt: "Missing required selectionMode and options" }] },
      },
    },
  });
  expect(rejectedMalformedLegacyQuestions.result.isError).toBe(true);

  // Legacy aliases omitted from advertised schemas are still admitted on tools/call.
  const acceptedLegacyFinish = await rpc(bridge, {
    id: 5,
    method: "tools/call",
    params: {
      name: "paperclip_finish",
      arguments: {
        schema: "paperclip_finish",
        reportedWorkDisposition: "completed",
        summary: "Completed with legacy aliases.",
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
  });
  expect(acceptedLegacyFinish.result.isError).not.toBe(true);

  const acceptedLegacyBlock = await rpc(bridge, {
    id: 6,
    method: "tools/call",
    params: {
      name: "paperclip_block",
      arguments: {
        schema: "paperclip_finish.v1",
        reportedWorkDisposition: "blocked",
        summary: "Blocked on credential.",
        completionClaim: {
          contractRevision: "rev-1",
          objectiveSatisfied: false,
          criteria: [{ criterionId: "c1", status: "incomplete", evidenceRefs: [] }],
          remainingWork: [{ description: "Wait for token", blocksCompletion: true }],
        },
        evidence: [],
        verification: [{ command: "pnpm test", status: "skipped", reasonCode: "credential_missing" }],
        attentionRequests: [],
        blocker: {
          reasonCode: "credential_missing",
          owner: { kind: "user", name: "Operator" },
          unblockAction: "Provide API token",
          scope: "task_wide",
        },
      },
    },
  });
  expect(acceptedLegacyBlock.result.isError).not.toBe(true);

  const acceptedLegacyHumanInput = await rpc(bridge, {
    id: 7,
    method: "tools/call",
    params: {
      name: "request_human_input",
      arguments: {
        idempotencyKey: "legacy-q-1",
        interactionKind: "questions",
        title: "Choose option",
        prompt: "Pick one",
        continuationPolicy: "wake_assignee",
        payload: {
          questions: [
            {
              id: "q1",
              prompt: "Which one?",
              selectionMode: "single",
              options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
            },
          ],
        },
      },
    },
  });
  expect(acceptedLegacyHumanInput.result.isError).not.toBe(true);

  // Original full Ajv validation still enforces stripped keywords (additionalProperties: false, minimum: 1, and pattern).
  const rejectedExtraProp = await rpc(bridge, {
    id: 2,
    method: "tools/call",
    params: { name: "get_task_context", arguments: { unexpectedField: true } },
  });
  expect(rejectedExtraProp.result.isError).toBe(true);

  const rejectedRange = await rpc(bridge, {
    id: 3,
    method: "tools/call",
    params: { name: "get_task_history", arguments: { limit: 0 } },
  });
  expect(rejectedRange.result.isError).toBe(true);

  const rejectedPattern = await rpc(bridge, {
    id: 4,
    method: "tools/call",
    params: { name: "read_document", arguments: { key: "notes.md" } },
  });
  expect(rejectedPattern.result.isError).toBe(true);
});

it("preserves literal objects inside enum and const verbatim while still transforming properties named enum or const", async () => {
  const literalEnum = [{ title: "Deploy", description: "Run deploy", minimum: 1, additionalProperties: false }];
  const literalConst = { title: "Exact", description: "Exact value", pattern: "\\u212a" };
  const schema = {
    type: "object",
    properties: {
      choice: { enum: literalEnum, description: "Stripped schema description" },
      fixed: { const: literalConst, title: "Stripped schema title" },
      enum: { type: "string", pattern: "^\\u212a$", description: "Property literally named enum" },
      const: { anyOf: [{ type: "string", format: "uuid", pattern: "^\\u212a$" }, { type: "null" }], title: "Property literally named const" },
      nullableType: { type: ["string", "null"] },
    },
    required: ["choice", "fixed"],
    additionalProperties: false,
  };

  // re2PortableSchema rewrites patterns inside properties named enum/const while leaving literal enum/const untouched.
  const re2Only = re2PortableSchema(schema) as {
    properties: Record<string, Record<string, unknown>>;
  };
  expect(re2Only.properties.choice.enum).toEqual(literalEnum);
  expect(re2Only.properties.fixed.const).toEqual(literalConst);
  expect(re2Only.properties.enum.pattern).toBe(String.raw`^\x{212a}$`);
  expect((re2Only.properties.const.anyOf as Array<{ pattern?: string }>)[0]?.pattern).toBe(String.raw`^\x{212a}$`);

  // compactToolSchemas strips metadata/format/pattern and collapses nullable unions while preserving literals.
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    tools: [{
      name: "choose_action",
      description: "Pick an action. This second sentence is intentionally very long so that description compaction trims it back to the first sentence.",
      inputSchema: schema,
    }],
    handler: async () => ({ ok: true }),
  });
  bridges.push(bridge);
  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools! as Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
  const choose = listed.find(tool => tool.name === "choose_action");
  expect(choose?.description).toBe("Pick an action.");
  expect(choose?.inputSchema).toEqual({
    type: "object",
    properties: {
      choice: { enum: literalEnum },
      fixed: { const: literalConst },
      enum: { type: "string" },
      const: { anyOf: [{ type: "string" }, { type: "null" }] },
      nullableType: { type: ["string", "null"] },
    },
    required: ["choice", "fixed"],
  });
  expect(compactToolDescription("word ".repeat(30), 40)).toBe("word word word word word word word...");
});

it("enforces ANTIGRAVITY_MCP_TOOL_LIST_BUDGET so large connector catalogs never overflow agy and evict paperclip_finish or paperclip_block", async () => {
  const { PAPERCLIP_SEMANTIC_ACTION_CATALOG } = await import("../catalog/semantic-action-catalog.js");
  const {
    ANTIGRAVITY_MCP_TOOL_LIST_BUDGET,
    antigravityBridgeToolListBudget,
    estimateToolListBytes,
  } = await import("./tool-list-budget.js");
  const connectorTools = Array.from({ length: 45 }, (_, index) => ({
    name: `slack_tool_${index}`,
    description: `Perform Slack workspace operation ${index} on a channel, thread, or canvas with idempotency.`,
    inputSchema: {
      type: "object",
      required: ["channel", "endpointId"],
      properties: {
        channel: { type: "string" },
        text: { type: "string" },
        threadTs: { type: "string" },
        endpointId: { type: "string" },
        idempotencyKey: { type: "string" },
        limit: { type: "integer" },
        cursor: { type: "string" },
      },
    },
  }));
  const serverBridgeTools = [
    "connections_search", "connection_request", "paperclip_search_assigned_tools",
    "paperclip_call_assigned_tool", "get_identity", "list_people", "get_task",
    "comment_on_task", "list_task_documents", "read_task_document", "write_task_document",
    "save_api_response", "list_assigned_skills", "read_assigned_skill", "read_tool_result",
    "run_paperclip_script",
  ].map(name => ({
    name,
    description: `Paperclip server bridge tool ${name}.`,
    inputSchema: { type: "object", properties: { id: { type: "string" }, query: { type: "string" }, limit: { type: "integer" } } },
  }));
  const catalogTools = PAPERCLIP_SEMANTIC_ACTION_CATALOG.map(action => ({
    name: action.operationId,
    description: action.description,
    inputSchema: action.inputSchema as Record<string, unknown>,
  }));
  const diagnostics: string[] = [];
  const called: string[] = [];
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    toolListBudget: ANTIGRAVITY_MCP_TOOL_LIST_BUDGET,
    onDiagnostic: message => { diagnostics.push(message); },
    tools: [...connectorTools, ...catalogTools, ...serverBridgeTools],
    handler: async call => {
      called.push(call.tool);
      return { ok: true, tool: call.tool };
    },
  });
  bridges.push(bridge);

  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools! as Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
  const listedNames = new Set(listed.map(tool => tool.name));
  const estimatedBytes = estimateToolListBytes(listed, ANTIGRAVITY_MCP_TOOL_LIST_BUDGET.perToolOverheadBytes);
  expect(estimatedBytes).toBeLessThanOrEqual(ANTIGRAVITY_MCP_TOOL_LIST_BUDGET.maxBytes);

  // Reserved lifecycle and core coordination tools must always survive budgeting.
  for (const required of [
    "paperclip_finish",
    "paperclip_block",
    "request_human_input",
    "get_task_context",
    "get_task_history",
    "get_identity",
    "call_api",
    "search_api",
    "create_project",
    "paperclip_search_assigned_tools",
    "paperclip_call_assigned_tool",
    "run_paperclip_script",
  ]) {
    expect(listedNames.has(required)).toBe(true);
  }

  // Some bulk connector tools were shed to stay under budget, with a diagnostic,
  // yet remain admitted and callable via tools/call.
  const omittedConnector = connectorTools.find(tool => !listedNames.has(tool.name));
  expect(omittedConnector).toBeDefined();
  expect(bridge.admittedToolNames).toContain(omittedConnector!.name);
  expect(diagnostics.some(line => line.includes("tool_list_budget_trimmed"))).toBe(true);

  const callResult = await rpc(bridge, {
    id: 2,
    method: "tools/call",
    params: { name: omittedConnector!.name, arguments: { channel: "C123", endpointId: "ep-1" } },
  });
  expect(callResult.result.isError).not.toBe(true);
  expect(called).toContain(omittedConnector!.name);

  // Canonicalized names (preserveToolNames: false) still keep assigned-tool discovery
  // in high priority under a tighter multi-server budget.
  expect(antigravityBridgeToolListBudget(0).maxBytes).toBe(82_000);
  expect(antigravityBridgeToolListBudget(1).maxBytes).toBe(66_000);
  expect(antigravityBridgeToolListBudget(8).maxBytes).toBe(20_000);
  const canonicalBridge = await startRunnerToolBridge({
    preserveToolNames: false,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    toolListBudget: antigravityBridgeToolListBudget(4),
    tools: [...connectorTools, ...catalogTools, ...serverBridgeTools],
    handler: async () => ({ ok: true }),
  });
  bridges.push(canonicalBridge);
  const canonicalListed = (await rpc(canonicalBridge, { id: 1, method: "tools/list" })).result.tools! as Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
  expect(estimateToolListBytes(canonicalListed, ANTIGRAVITY_MCP_TOOL_LIST_BUDGET.perToolOverheadBytes))
    .toBeLessThanOrEqual(antigravityBridgeToolListBudget(4).maxBytes);
  const canonicalNames = new Set(canonicalListed.map(tool => tool.name));
  expect(canonicalNames.has("paperclip_finish")).toBe(true);
  expect(canonicalNames.has("paperclip_block")).toBe(true);
  expect(canonicalNames.has("search_assigned_tools")).toBe(true);
  expect(canonicalNames.has("call_assigned_tool")).toBe(true);
});

it("adds Gemini-compatible items to array schemas lacking a non-empty object items schema while preserving original call validation", async () => {
  const rawSchema = {
    type: "object",
    $defs: {
      Block: { type: "object", description: "Block def", properties: { id: { type: "string" } } },
      Tag: { type: "string", description: "Tag def" },
      Node: {
        type: "object",
        properties: {
          children: { type: "array", items: { $ref: "#/$defs/Node" } },
        },
      },
    },
    properties: {
      blocks: { type: "array" },
      ops: { type: "array" },
      nullableList: { type: ["array", "null"] },
      emptyItems: { type: "array", items: {} },
      metadataOnlyItems: { type: "array", items: { description: "Any value" } },
      booleanItems: { type: "array", items: true },
      tupleItems: { type: "array", items: [{ type: "string" }, { type: "number" }] },
      homogeneousTupleItems: { type: "array", items: [{ type: "string" }, { type: "string" }] },
      nullableStringItems: { type: "array", items: { type: ["string", "null"] } },
      multiTypePrimitiveItems: { type: "array", items: { type: ["number", "string"] } },
      nullableAnyOfNumberItems: { type: "array", items: { anyOf: [{ type: "number" }, { type: "null" }] } },
      nullableOneOfBooleanItems: { type: "array", items: { oneOf: [{ type: "boolean" }, { type: "null" }] } },
      heterogeneousAnyOfItems: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
      enumUnionItems: { type: "array", items: { anyOf: [{ enum: ["a"] }, { enum: ["b", "a"] }] } },
      constUnionItems: { type: "array", items: { oneOf: [{ const: "x" }, { const: "y" }, { type: "null" }] } },
      constStringItems: { type: "array", items: { type: "string", const: "only" } },
      constNumberItems: { type: "array", items: { const: 42 } },
      nestedArray: { type: "array", items: { type: "array" } },
      refItems: { type: "array", items: { $ref: "#/$defs/Block" } },
      refPrimitiveItems: { type: "array", items: { $ref: "#/$defs/Tag" } },
      recursiveRefItems: { type: "array", items: { $ref: "#/$defs/Node" } },
      unresolvedRefItems: { type: "array", items: { $ref: "#/$defs/Missing" } },
      propertiesOnlyItems: { type: "array", items: { properties: { id: { type: "string" } } } },
      typedStrings: { type: "array", items: { type: "string", description: "Tag" } },
      enumStrings: { type: "array", items: { type: "string", enum: ["a", "b"] } },
      items: { type: "array" },
      literalEnum: { enum: [{ type: "array" }] },
      literalConst: { const: { type: "array" } },
    },
    additionalProperties: false,
  };

  const compacted = compactToolInputSchema(rawSchema) as { properties: Record<string, unknown> };
  expect(compacted.properties.blocks).toEqual({ type: "array", items: { type: "object" } });
  expect(compacted.properties.ops).toEqual({ type: "array", items: { type: "object" } });
  expect(compacted.properties.nullableList).toEqual({ type: ["array", "null"], items: { type: "object" } });
  expect(compacted.properties.emptyItems).toEqual({ type: "array", items: { type: "object" } });
  expect(compacted.properties.metadataOnlyItems).toEqual({ type: "array", items: { type: "object" } });
  expect(compacted.properties.booleanItems).toEqual({ type: "array", items: { type: "object" } });
  expect(compacted.properties.tupleItems).toEqual({ type: "array", items: { type: "string" } });
  expect(compacted.properties.homogeneousTupleItems).toEqual({ type: "array", items: { type: "string" } });
  expect(compacted.properties.nullableStringItems).toEqual({ type: "array", items: { type: "string" } });
  expect(compacted.properties.multiTypePrimitiveItems).toEqual({ type: "array", items: { type: "number" } });
  expect(compacted.properties.nullableAnyOfNumberItems).toEqual({ type: "array", items: { type: "number" } });
  expect(compacted.properties.nullableOneOfBooleanItems).toEqual({ type: "array", items: { type: "boolean" } });
  expect(compacted.properties.heterogeneousAnyOfItems).toEqual({ type: "array", items: { type: "string" } });
  expect(compacted.properties.enumUnionItems).toEqual({ type: "array", items: { enum: ["a", "b"] } });
  expect(compacted.properties.constUnionItems).toEqual({ type: "array", items: { enum: ["x", "y"] } });
  expect(compacted.properties.constStringItems).toEqual({ type: "array", items: { type: "string", const: "only" } });
  expect(compacted.properties.constNumberItems).toEqual({ type: "array", items: { type: "number", const: 42 } });
  expect(compacted.properties.nestedArray).toEqual({
    type: "array",
    items: { type: "array", items: { type: "object" } },
  });
  expect(compacted.properties.refItems).toEqual({
    type: "array",
    items: { type: "object", properties: { id: { type: "string" } } },
  });
  expect(compacted.properties.refPrimitiveItems).toEqual({
    type: "array",
    items: { type: "string" },
  });
  expect(compacted.properties.recursiveRefItems).toEqual({
    type: "array",
    items: {
      type: "object",
      properties: {
        children: { type: "array", items: { type: "object" } },
      },
    },
  });
  expect(compacted.properties.unresolvedRefItems).toEqual({
    type: "array",
    items: { type: "object" },
  });
  expect(compacted.properties.propertiesOnlyItems).toEqual({
    type: "array",
    items: { type: "object", properties: { id: { type: "string" } } },
  });
  expect(compacted.properties.typedStrings).toEqual({ type: "array", items: { type: "string" } });
  expect(compacted.properties.enumStrings).toEqual({ type: "array", items: { enum: ["a", "b"] } });
  expect(compacted.properties.items).toEqual({ type: "array", items: { type: "object" } });
  expect(compacted.properties.literalEnum).toEqual({ enum: [{ type: "array" }] });
  expect(compacted.properties.literalConst).toEqual({ const: { type: "array" } });
  expect(rawSchema.properties.blocks).toEqual({ type: "array" });

  const calls: unknown[] = [];
  const bridge = await startRunnerToolBridge({
    preserveToolNames: true,
    schemaPatternDialect: "re2",
    compactToolSchemas: true,
    tools: [{
      name: "app_mcp_app_gallery_21st_create_fixture",
      description: "Create a 21st Dev component.",
      inputSchema: {
        type: "object",
        properties: {
          blocks: { type: "array" },
          ops: { type: "array" },
        },
        additionalProperties: false,
      },
    }],
    handler: async call => {
      calls.push(call.arguments);
      return { ok: true };
    },
  });
  bridges.push(bridge);

  const listed = (await rpc(bridge, { id: 1, method: "tools/list" })).result.tools!;
  const served = listed.find(tool => tool.name === "app_mcp_app_gallery_21st_create_fixture")!;
  expect((served.inputSchema.properties as Record<string, unknown>).blocks).toEqual({
    type: "array",
    items: { type: "object" },
  });
  expect((served.inputSchema.properties as Record<string, unknown>).ops).toEqual({
    type: "array",
    items: { type: "object" },
  });

  const accepted = await rpc(bridge, {
    id: 2,
    method: "tools/call",
    params: {
      name: "app_mcp_app_gallery_21st_create_fixture",
      arguments: { blocks: ["hero", { id: 1 }], ops: ["insert"] },
    },
  });
  expect(accepted.result.isError).not.toBe(true);
  expect(calls).toEqual([{ blocks: ["hero", { id: 1 }], ops: ["insert"] }]);

  const rejected = await rpc(bridge, {
    id: 3,
    method: "tools/call",
    params: {
      name: "app_mcp_app_gallery_21st_create_fixture",
      arguments: { blocks: "not-an-array" },
    },
  });
  expect(rejected.result.isError).toBe(true);
});

it("bounds DAG and duplicate anyOf $ref expansion in compactToolInputSchema to prevent exponential blowup", () => {
  const objectDagDefs: Record<string, unknown> = {};
  const levels = 14;
  for (let i = 0; i < levels; i += 1) {
    objectDagDefs[`D${i}`] = {
      type: "object",
      properties: {
        left: { type: "array", items: { $ref: `#/$defs/D${i + 1}` } },
        right: { type: "array", items: { $ref: `#/$defs/D${i + 1}` } },
      },
    };
  }
  objectDagDefs[`D${levels}`] = { type: "string" };
  objectDagDefs.Legit = { type: "object", properties: { id: { type: "string" } } };

  const objectDagSchema = {
    type: "object",
    $defs: objectDagDefs,
    properties: {
      root: { type: "array", items: { $ref: "#/$defs/D0" } },
      legit: { type: "array", items: { $ref: "#/$defs/Legit" } },
    },
  };

  const compactedDag = compactToolInputSchema(objectDagSchema) as {
    properties: {
      root: { type: string; items: Record<string, unknown> };
      legit: { type: string; items: Record<string, unknown> };
    };
  };
  expect(JSON.stringify(compactedDag).length).toBeLessThan(32_000);
  expect(compactedDag.properties.root.items).toEqual({ type: "object" });
  expect(compactedDag.properties.legit.items).toEqual({
    type: "object",
    properties: { id: { type: "string" } },
  });

  const anyOfDagDefs: Record<string, unknown> = {};
  for (let i = 0; i < levels; i += 1) {
    anyOfDagDefs[`U${i}`] = {
      type: "array",
      items: {
        anyOf: [
          { $ref: `#/$defs/U${i + 1}` },
          { $ref: `#/$defs/U${i + 1}` },
        ],
      },
    };
  }
  anyOfDagDefs[`U${levels}`] = { type: "string" };

  const anyOfDagSchema = {
    type: "object",
    $defs: anyOfDagDefs,
    properties: {
      root: { type: "array", items: { $ref: "#/$defs/U0" } },
    },
  };

  const compactedAnyOf = compactToolInputSchema(anyOfDagSchema) as {
    properties: { root: { type: string; items: Record<string, unknown> } };
  };
  expect(JSON.stringify(compactedAnyOf).length).toBeLessThan(32_000);
  expect(compactedAnyOf.properties.root.items.type).toBe("array");
});

it("preserves all legitimate moderate $ref array item shapes across many properties within resource limits", () => {
  const expectedItem = {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      status: { enum: ["open", "closed"] },
      priority: { type: "integer" },
      active: { type: "boolean" },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["id", "name"],
  };

  const defs: Record<string, unknown> = {
    SharedItem: {
      type: "object",
      description: "Moderate shared object definition",
      properties: {
        id: { type: "string", description: "Identifier" },
        name: { type: "string", description: "Display name" },
        status: { type: "string", enum: ["open", "closed"] },
        priority: { type: "integer", minimum: 0 },
        active: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["id", "name"],
    },
  };

  const properties: Record<string, unknown> = {};
  for (let i = 0; i < 30; i += 1) {
    properties[`shared_${i}`] = { type: "array", items: { $ref: "#/$defs/SharedItem" } };
  }
  for (let i = 0; i < 10; i += 1) {
    defs[`DistinctItem${i}`] = {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        status: { type: "string", enum: ["open", "closed"] },
        priority: { type: "integer" },
        active: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["id", "name"],
    };
    properties[`distinct_${i}`] = { type: "array", items: { $ref: `#/$defs/DistinctItem${i}` } };
  }

  const compacted = compactToolInputSchema({
    type: "object",
    $defs: defs,
    properties,
  }) as { properties: Record<string, { type: string; items: Record<string, unknown> }> };

  for (let i = 0; i < 30; i += 1) {
    expect(compacted.properties[`shared_${i}`]).toEqual({
      type: "array",
      items: expectedItem,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    expect(compacted.properties[`distinct_${i}`]).toEqual({
      type: "array",
      items: expectedItem,
    });
  }
});
