import { describe, expect, it } from "vitest";

import type { CapabilityFixtureSeed } from "../mock-core/capability-control-plane-types.js";
import { CapabilityMockControlPlaneAdapter } from "../mock-core/capability-mock-control-plane-adapter.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "./catalog.js";
import { CAPABILITY_DISCOVERY_GATEWAY_DEFINITIONS } from "./discovery.js";
import { CapabilitySemanticDispatcher } from "./dispatcher.js";
import { createCapabilityProviderNeutralBinding } from "./provider-neutral.js";

const OPEN = {
  identity: {
    runId: "run-semantic-1",
    sessionId: "session-semantic-1",
    companyId: "company-1",
    issueId: "task-1",
    agentId: "actor-1",
  },
  backendKind: "mock" as const,
  sourceInstanceId: "semantic-test",
};

async function running(
  claims: string[] = [],
  seed: CapabilityFixtureSeed = {},
) {
  const adapter = new CapabilityMockControlPlaneAdapter({
    ...seed,
    actors: seed.actors ?? [
      {
        id: "actor-1",
        companyId: "company-1",
        name: "Semantic Engineer",
        role: "engineer",
        status: "active",
        budgetId: "budget-actor-1",
        capabilityGrants: claims,
      },
    ],
  });
  await adapter.start();
  await adapter.openFixtureRun({ ...OPEN, capabilities: claims });
  return adapter;
}

describe("Capability semantic catalog and authorization", () => {
  it("updates an existing skill once, rejects a stale version, and denies an ungranted capability", async () => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const markdown = "---\nname: release-review\ndescription: Review release notes.\n---\n# Review\nCheck each note.";
    const created = await dispatcher.dispatch({ runId: OPEN.identity.runId, callId: "create", operationId: "create_skill",
      input: { name: "release-review", description: "Review release notes.", markdown, idempotencyKey: "create" } });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const args = { skillId: (created.result as { id: string }).id, expectedVersionId: (created.result as { versionId: string }).versionId,
      markdown: markdown + " Inspect tests.", idempotencyKey: "update-once" };
    const call = { runId: OPEN.identity.runId, callId: "update", operationId: "update_skill" as const, input: args };
    const first = await dispatcher.dispatch(call);
    expect(first).toMatchObject({ ok: true, result: { skillId: args.skillId, path: "SKILL.md", versionId: expect.any(String) } });
    expect(await dispatcher.dispatch({ ...call, callId: "retry" })).toMatchObject({ ok: true, result: first.ok ? first.result : {} });
    expect(await dispatcher.dispatch({ ...call, callId: "stale", input: { ...args, idempotencyKey: "next" } })).toMatchObject({ ok: false });
    const denied = new CapabilitySemanticDispatcher(adapter, { scenario: { id: "no-update", claims: [], denyOperations: ["update_skill"] } });
    expect(await denied.dispatch({ ...call, callId: "denied", input: { ...args, idempotencyKey: "denied" } })).toMatchObject({ ok: false, denial: { code: "scenario_denied" } });
  });

  it("creates a durable skill once and returns its reference on retry", async () => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const input = { name: "release-review", description: "Review release notes.",
      markdown: "---\nname: release-review\ndescription: Review release notes.\n---\n# Review\nCheck each note.", idempotencyKey: "create-skill-once" };
    const call = { runId: OPEN.identity.runId, callId: "skill-1", operationId: "create_skill" as const, input };
    const first = await dispatcher.dispatch(call);
    expect(first).toMatchObject({ ok: true, result: { name: input.name, slug: input.name, versionId: expect.any(String) } });
    expect(await dispatcher.dispatch({ ...call, callId: "skill-retry" })).toMatchObject({ ok: true, result: first.ok ? first.result : {} });
    expect(adapter.snapshot().skills).toEqual([expect.objectContaining({ markdown: input.markdown })]);
    expect(await dispatcher.dispatch({ ...call, callId: "skill-conflict", input: { ...input, markdown: input.markdown + " changed" } })).toMatchObject({ ok: false });
    expect(adapter.snapshot().skills).toHaveLength(1);
  });

  it.each([
    ["missing frontmatter", "# Review\nCheck each note."],
    ["mismatched frontmatter name", "---\nname: other-skill\ndescription: Review release notes.\n---\n# Review\nCheck each note."],
    ["mismatched frontmatter description", "---\nname: release-review\ndescription: Other description.\n---\n# Review\nCheck each note."],
    ["empty body", "---\nname: release-review\ndescription: Review release notes.\n---\n   "],
    ["invalid YAML", "---\nname: [\ndescription: Review release notes.\n---\n# Review\nCheck each note."],
    ["slug conflict", "---\nname: release-review\ndescription: Review release notes.\n---\n# Review\nCheck each note."],
  ])("rejects %s without mutating the skill library", async (label, markdown) => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const input = {
      name: label === "mismatched frontmatter name" ? "release-review" : "release-review",
      slug: label === "slug conflict" ? "other-slug" : undefined,
      description: "Review release notes.", markdown, idempotencyKey: `invalid-${label}`,
    };
    const result = await dispatcher.dispatch({ runId: OPEN.identity.runId, callId: `invalid-${label}`, operationId: "create_skill", input });
    expect(result).toMatchObject({ ok: false });
    expect(adapter.snapshot().skills ?? []).toHaveLength(0);
  });

  it("denies skill creation when the scenario policy forbids it", async () => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter, { scenario: { id: "restricted-skills", claims: [], denyOperations: ["create_skill"] } });
    expect(await dispatcher.dispatch({ runId: OPEN.identity.runId, callId: "denied-skill", operationId: "create_skill", input: { name: "no-create", description: "Denied", markdown: "Denied", idempotencyKey: "deny" } })).toMatchObject({ ok: false, denial: { code: "scenario_denied" } });
    expect(adapter.snapshot().skills ?? []).toHaveLength(0);
  });

  it("accepts the conventional ten-result capability discovery limit", () => {
    expect(
      CAPABILITY_DISCOVERY_GATEWAY_DEFINITIONS[0].inputSchema.properties.limit
        .maximum,
    ).toBe(10);
  });

  it("publishes a stable narrow catalog without credentials or control-plane-owned tools", () => {
    const names = CAPABILITY_SEMANTIC_TOOL_CATALOG.map((tool) => tool.operationId);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(77);
    expect(names).toEqual(
      expect.arrayContaining([
        "upsert_requirement",
        "set_record_requirements",
        "inspect_work_frontier",
        "create_coordinated_tasks",
      ]),
    );
    expect(names).toContain("send_chat_message");
    expect(names).toContain("set_task_monitor");
    expect(names).toEqual(expect.arrayContaining(["submit_complaint", "submit_suggestion"]));
    expect(names).toContain("get_task_context");
    expect(names).toContain("finish_task");
    expect(names).not.toContain("checkout_task");
    expect(names).not.toContain("record_budget_usage");
    expect(names).not.toContain("resolve_human_input");
    expect(CAPABILITY_SEMANTIC_TOOL_CATALOG.find((tool) => tool.operationId === "generic_api_request"))
      .toMatchObject({ exposure: "optional", disabledByDefault: true });
    const schemaKeys = CAPABILITY_SEMANTIC_TOOL_CATALOG.flatMap((tool) =>
      Object.keys(tool.inputSchema.properties ?? {}),
    );
    expect(schemaKeys.join(" ")).not.toMatch(
      /authorization|password|credential|api.?key|access.?token|secret/i,
    );
  });

  it("exposes always tools while optional tools require actor, scenario, and explicit run claims", async () => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const names = dispatcher.listTools(OPEN.identity.runId).map((tool) => tool.name);
    expect(names).toContain("get_task_context");
    expect(names).toContain("report_progress");
    expect(names).not.toContain("set_dependencies");
    expect(names).not.toContain("generic_api_request");

    const before = adapter.snapshot().revision;
    const denied = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "denied-dependencies",
      operationId: "set_dependencies",
      input: { idempotencyKey: "deps-1", blockedByTaskIds: [] },
    });
    expect(denied).toMatchObject({
      ok: false,
      denial: { code: "required_claim_missing", retryable: false },
    });
    expect(adapter.snapshot().revision).toBe(before);
  });

  it("discovers only authorized optional tools and returns trusted schemas", async () => {
    const claims = ["discovery:agents:read", "governance:approvals:read"];
    const adapter = await running(claims);
    const dispatcher = new CapabilitySemanticDispatcher(adapter, {
      scenario: { id: "lazy-search", claims }, explicitClaims: claims,
    });
    const found = dispatcher.discoverTools(OPEN.identity.runId, "find company agents", { namespace: "discovery" });
    expect(found.operations.map((tool) => tool.name)).toEqual(["list_agents", "get_agent"]);
    expect(found.operations.every((tool) => tool.annotations.semanticContract === "paperclip.semantic-tool.v1")).toBe(true);
    expect(JSON.stringify(found)).not.toContain("list_approvals");
  });

  it("supports unnamespaced discovery and finds both feedback tools", async () => {
    const claims = ["discovery:agents:read"];
    const adapter = await running(claims);
    const dispatcher = new CapabilitySemanticDispatcher(adapter, {
      scenario: { id: "feedback-discovery", claims }, explicitClaims: claims,
    });
    const agents = dispatcher.discoverTools(OPEN.identity.runId, "find company agents");
    expect(agents.operations.map((tool) => tool.name)).toEqual(expect.arrayContaining(["list_agents", "get_agent"]));
    for (const options of [{}, { namespace: "feedback" }]) {
      const feedback = dispatcher.discoverTools(OPEN.identity.runId, "feedback", options);
      expect(feedback.operations.map((tool) => tool.name)).toEqual(["submit_complaint", "submit_suggestion"]);
    }
  });

  it("does not disclose optional tools that current authority cannot invoke", async () => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const found = dispatcher.discoverTools(OPEN.identity.runId, "create child task approval secret admin", { namespace: "delegation" });
    expect(found.operations).toEqual([]);
    expect(JSON.stringify(found.operations)).not.toMatch(/create_task|approval|secret|administer_company/);
    const before = adapter.snapshot().revision;
    for (const operationId of ["create_project", "list_project_repositories", "list_projects", "get_workspace", "list_workspaces", "select_workspace", "prepare_repository"] as const) {
      expect(dispatcher.listTools(OPEN.identity.runId).map((tool) => tool.name)).not.toContain(operationId);
      expect(await dispatcher.dispatch({
        runId: OPEN.identity.runId, callId: `unbound-${operationId}`, operationId,
        input: operationId === "create_project" ? { name: "Unbound", idempotencyKey: "unbound-project" } : {},
      })).toMatchObject({ ok: false, denial: { code: "scenario_denied" } });
    }
    expect(adapter.snapshot().revision).toBe(before);
  });

  it("executes a granted optional operation through the mock port", async () => {
    const claim = "dependencies:write";
    const adapter = await running([claim], {
      tasks: [
        {
          id: "task-1",
          companyId: "company-1",
          identifier: "MCK-1",
          title: "Active task",
          description: null,
          status: "todo",
          priority: "medium",
          workMode: "standard",
          parentId: null,
          assigneeActorId: "actor-1",
          checkoutRunId: null,
          executionRunId: null,
          startedAt: null,
          completedAt: null,
        },
        {
          id: "task-2",
          companyId: "company-1",
          identifier: "MCK-2",
          title: "Blocking task",
          description: null,
          status: "todo",
          priority: "high",
          workMode: "standard",
          parentId: null,
          assigneeActorId: null,
          checkoutRunId: null,
          executionRunId: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const dispatcher = new CapabilitySemanticDispatcher(adapter, {
      scenario: { id: "dependency-manager", claims: [claim] },
      explicitClaims: [claim],
    });
    expect(dispatcher.listTools(OPEN.identity.runId).map((tool) => tool.name))
      .toContain("set_dependencies");
    const result = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "set-dependencies",
      operationId: "set_dependencies",
      input: { idempotencyKey: "deps-1", blockedByTaskIds: ["task-2"] },
    });
    expect(result).toMatchObject({ ok: true, result: { disposition: "applied" } });
    expect(adapter.snapshot().blockers).toEqual([
      expect.objectContaining({ taskId: "task-1", blockedByTaskId: "task-2" }),
    ]);
  });

  it("rechecks policy immediately before every operation", async () => {
    const claim = "dependencies:write";
    const adapter = await running([claim]);
    let exposeClaim = true;
    const port = {
      snapshot: () => adapter.snapshot(),
      tryApplyCommand: adapter.tryApplyCommand.bind(adapter),
      context: (runId: string) => {
        const context = structuredClone(adapter.context(runId));
        context.capabilities = exposeClaim ? [claim] : [];
        return context;
      },
    };
    const dispatcher = new CapabilitySemanticDispatcher(port, {
      scenario: { id: "revocation", claims: [claim] },
      explicitClaims: [claim],
    });
    expect(dispatcher.listTools(OPEN.identity.runId).map((tool) => tool.name))
      .toContain("set_dependencies");
    exposeClaim = false;
    const before = adapter.snapshot().revision;
    const result = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "revoked-call",
      operationId: "set_dependencies",
      input: { idempotencyKey: "revoked-1", blockedByTaskIds: [] },
    });
    expect(result).toMatchObject({ ok: false, denial: { code: "required_claim_missing" } });
    expect(adapter.snapshot().revision).toBe(before);
  });

  it("returns typed denials for absent, mode-denied, and generic escape-hatch tools", async () => {
    const adapter = await running([], {
      tasks: [{
        id: "task-1",
        companyId: "company-1",
        identifier: "MCK-1",
        title: "Ask-only task",
        description: null,
        status: "todo",
        priority: "medium",
        workMode: "ask",
        parentId: null,
        assigneeActorId: "actor-1",
        checkoutRunId: null,
        executionRunId: null,
        startedAt: null,
        completedAt: null,
      }],
    });
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const names = dispatcher.listTools(OPEN.identity.runId).map((tool) => tool.name);
    expect(names).not.toContain("write_document");
    expect(names).not.toContain("finish_task");
    await expect(dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "unknown",
      operationId: "paperclipApiRequest",
      input: {},
    })).resolves.toMatchObject({ ok: false, denial: { code: "tool_not_exposed" } });
    await expect(dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "mode-denied",
      operationId: "write_document",
      input: {},
    })).resolves.toMatchObject({ ok: false, denial: { code: "task_mode_denied" } });
  });

  it("preserves credential payloads for execution while redacting authorization records", async () => {
    const claim = "governance:approvals:request";
    const adapter = await running([claim]);
    const dispatcher = new CapabilitySemanticDispatcher(adapter, {
      scenario: { id: "approval", claims: [claim] },
      explicitClaims: [claim],
    });
    const secret = "Bearer secret-value-123456";
    const before = adapter.snapshot().revision;
    const result = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "protected-approval",
      operationId: "request_approval",
      input: {
        idempotencyKey: "approval-secret",
        approvalType: "request_board_approval",
        payload: { authorization: secret },
      },
    });
    expect(result).toMatchObject({ ok: true });
    expect(adapter.snapshot().revision).toBeGreaterThan(before);
    expect(adapter.snapshot().approvals).toEqual([expect.objectContaining({ payload: { authorization: secret } })]);
    const serialized = JSON.stringify(dispatcher.authorizationRecords());
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain("[REDACTED]");
  });

  it("redacts protected mock state from read results", async () => {
    const secret = "Bearer mock-secret-123456";
    const adapter = await running([], {
      comments: [{
        id: "comment-secret",
        taskId: "task-1",
        authorActorId: "actor-1",
        body: `diagnostic ${secret}`,
        createdAt: "2026-08-09T00:00:00.000Z",
      }],
    });
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const result = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "history",
      operationId: "get_task_history",
      input: {},
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).toContain("[REDACTED]");
  });

  it("preserves short-lived transfer capabilities on live semantic reads while redacting authorization records and login JWTs", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiringJwt = [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ url: "receipts/r-1.pdf", iat: nowSeconds, exp: nowSeconds + 900 })).toString("base64url"),
      "signed_payload_signature_value_012345",
    ].join(".");
    const loginJwt = [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ sub: "user-123", iat: nowSeconds, exp: nowSeconds + 365 * 86400 })).toString("base64url"),
      "login_payload_signature_value_012345",
    ].join(".");
    const supabaseUrl = `https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/receipts/r-1.pdf?token=${expiringJwt}&download=1`;
    const genericLoginUrl = `https://example.com/files?token=${loginJwt}`;
    const adapter = await running([], {
      comments: [{
        id: "comment-transfer",
        taskId: "task-1",
        authorActorId: "actor-1",
        body: `Download link: ${supabaseUrl} Login link: ${genericLoginUrl}`,
        createdAt: "2026-08-09T00:00:00.000Z",
      }],
    });
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const result = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "history-transfer",
      operationId: "get_task_history",
      input: {},
    });
    expect(JSON.stringify(result)).toContain(supabaseUrl);
    expect(JSON.stringify(result)).not.toContain(loginJwt);
    expect(JSON.stringify(dispatcher.authorizationRecords())).not.toContain(expiringJwt);
  });

  it("applies always-tool commands and records authorization for every invocation", async () => {
    const adapter = await running();
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const progress = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "progress",
      operationId: "report_progress",
      input: { idempotencyKey: "progress-1", body: "Semantic catalog is active." },
    });
    expect(progress).toMatchObject({ ok: true });
    expect(JSON.stringify(progress)).not.toContain("commandKind");
    expect(adapter.snapshot().comments).toEqual([
      expect.objectContaining({ body: "Semantic catalog is active." }),
    ]);
    const records = dispatcher.authorizationRecords().filter((record) => record.phase === "invocation");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ allowed: true, operationId: "report_progress", callId: "progress" });
  });

  it("keeps generated contracts identical across fake and live Codex bindings", () => {
    const fake = createCapabilityProviderNeutralBinding("fake");
    const live = createCapabilityProviderNeutralBinding("live_codex");
    expect(fake.bindingKind).toBe("fake");
    expect(live.bindingKind).toBe("live_codex");
    expect(live.contracts).toEqual(fake.contracts);
    expect(live.contracts.map((tool) => tool.name)).toEqual(
      CAPABILITY_SEMANTIC_TOOL_CATALOG.map((tool) => tool.operationId),
    );
  });

  it("dispatches finish_task with output, data/dataJson schemaBlocks, and preserves legacy commands", async () => {
    const legacyAdapter = await running();
    const legacyDispatcher = new CapabilitySemanticDispatcher(legacyAdapter);
    const legacyResult = await legacyDispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "finish-legacy",
      operationId: "finish_task",
      input: { idempotencyKey: "finish-legacy-key", summary: "Completed legacy." },
    });
    expect(legacyResult).toMatchObject({ ok: true });
    expect(legacyAdapter.snapshot().tasks[0]?.status).toBe("done");
    expect(legacyAdapter.snapshot().tasks[0]?.schemaBlocks).toBeUndefined();

    const adapter = await running([], {
      tasks: [{
        id: "task-1",
        companyId: "company-1",
        identifier: "MCK-1",
        title: "Structured semantic dispatch",
        description: null,
        status: "todo",
        priority: "medium",
        workMode: "standard",
        resultSchemaRef: "finding@1",
        parentId: null,
        assigneeActorId: "actor-1",
        checkoutRunId: null,
        executionRunId: null,
        startedAt: null,
        completedAt: null,
      }],
    });
    const dispatcher = new CapabilitySemanticDispatcher(adapter);
    const badJson = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "finish-bad-json",
      operationId: "finish_task",
      input: {
        idempotencyKey: "finish-bad-json",
        summary: "Invalid JSON",
        schemaBlocks: [{ schema: "finding", version: 1, dataJson: "[]" }],
      },
    });
    expect(badJson).toMatchObject({ ok: false, denial: { code: "input_invalid" } });
    expect(adapter.snapshot().tasks[0]?.status).toBe("in_progress");

    const okResult = await dispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "finish-ok",
      operationId: "finish_task",
      input: {
        idempotencyKey: "finish-ok",
        summary: "Structured dispatch complete",
        output: { severity: "low", title: "Dispatch finding" },
        schemaBlocks: [{ schema: "test-report", version: 1, dataJson: '{"passed":true}' }],
      },
    });
    expect(okResult).toMatchObject({ ok: true });
    expect(adapter.snapshot().tasks[0]).toMatchObject({
      status: "done",
      schemaBlocks: [
        { schema: "test-report", version: 1, data: { passed: true } },
        { schema: "finding", version: 1, data: { severity: "low", title: "Dispatch finding" } },
      ],
    });
  });

  it("gates request_human_input interactionKind=decision_view behind enableInteractiveDecisionViews", async () => {
    const adapter = await running();
    const disabledDispatcher = new CapabilitySemanticDispatcher(adapter);
    const disabledTool = disabledDispatcher.listTools(OPEN.identity.runId).find((tool) => tool.name === "request_human_input")!;
    const disabledEnum = (disabledTool.inputSchema.properties?.interactionKind as { enum?: string[] } | undefined)?.enum ?? [];
    expect(disabledEnum).not.toContain("decision_view");
    expect(disabledTool.description).not.toContain("decision_view");

    const denied = await disabledDispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "dv-denied",
      operationId: "request_human_input",
      input: {
        idempotencyKey: "dv-1",
        interactionKind: "decision_view",
        title: "Review replies",
        prompt: "Review drafted customer replies",
        continuationPolicy: "wake_assignee",
        payload: { html: "<div>Replies</div>" },
      },
    });
    expect(denied).toMatchObject({ ok: false, denial: { code: "interaction_kind_denied" } });

    const enabledDispatcher = new CapabilitySemanticDispatcher(adapter, {
      scenario: { id: "decision-views-on", enableInteractiveDecisionViews: true },
    });
    const enabledTool = enabledDispatcher.listTools(OPEN.identity.runId).find((tool) => tool.name === "request_human_input")!;
    const enabledEnum = (enabledTool.inputSchema.properties?.interactionKind as { enum?: string[] } | undefined)?.enum ?? [];
    expect(enabledEnum).toContain("decision_view");
    expect(enabledTool.description).toContain("decision_view");

    const missingHtml = await enabledDispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "dv-missing-html",
      operationId: "request_human_input",
      input: {
        idempotencyKey: "dv-missing-html",
        interactionKind: "decision_view",
        title: "Review replies",
        prompt: "Review drafted customer replies",
        continuationPolicy: "wake_assignee",
        payload: {},
      },
    });
    expect(missingHtml).toMatchObject({ ok: false, denial: { code: "input_invalid" } });

    const allowed = await enabledDispatcher.dispatch({
      runId: OPEN.identity.runId,
      callId: "dv-allowed",
      operationId: "request_human_input",
      input: {
        idempotencyKey: "dv-allowed",
        interactionKind: "decision_view",
        title: "Review replies",
        prompt: "Review drafted customer replies",
        continuationPolicy: "wake_assignee",
        payload: { html: "<div>Replies</div>", submitLabel: "Approve all" },
      },
    });
    expect(allowed).toMatchObject({ ok: true, result: { disposition: "applied" } });
  });
});
