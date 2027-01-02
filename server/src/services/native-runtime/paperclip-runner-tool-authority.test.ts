import { taskHistoryReadsForRun } from "../queued-comment-delivery.js";
import * as connectorRuntime from "../connector-runtime.js";
import * as cloudIdentity from "../cloud-runtime-identity.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { RESPONSIBILITY_TOOL_NAMES } from "../responsibility-tools.js";
import { createServer } from "node:http";
import { createPaperclipHttpServer } from "../../http/server.js";
import { LOW_TRUST_REVIEW_PRESET, upsertIssueDocumentSchema } from "@paperclipai/shared";
import { and, eq, inArray } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  approvals,
  channelAccessMembers,
  channels,
  closeCheckpointDb,
  companies,
  companyMemberships,
  createDb,
  documents,
  externalObjectMentions,
  externalObjects,
  heartbeatRuns,
  heartbeatRunEvents,
  issueApprovals,
  issueComments,
  issueLabels,
  issueThreadInteractions,
  issueWatchdogs,
  issues,
  labels,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "../../__tests__/helpers/full-database-response-capture.js";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { initializeRunIdentity, reserveSteeredIdentity, reconcileSteeredIdentity } from "../run-identity.js";
import { documentService } from "../documents.js";
import { issueService } from "../issues.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { TOOL_CALL_LOOP_HINT, ToolCallLoopError } from "./repeated-tool-failure-guard.js";
import { cancelStoppedRunContinuation } from "./native-tool-receipt-limit.js";
import { PaperclipRunnerSemanticAuthority } from "./runner-semantic-authority.js";
import { assignedToolName, createAssignedMcpTools, legacyAssignedToolName } from "./assigned-mcp-tools.js";
import { registerNativeRunnerCheckpoint, restoreNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import type { ToolGatewayService } from "../tool-gateway.js";
import { CURRENT_WAKE_COMMENTS_BINDING_SCHEMA, READ_CURRENT_WAKE_COMMENTS_TOOL_NAME } from "./current-wake-comments.js";
import { NativeChatAttachmentReadScope, READ_CHAT_ATTACHMENT_TOOL_NAME } from "./chat-attachment-read.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG, DurablePrpControlPlane, runnerCodexDynamicToolsFit, withInteractiveDecisionViewRequestHumanInput } from "../../vendor/paperclip-runner/index.js";
import { resolveLocalRuntimeApiUrl } from "../../runtime-api.js";
import { RUNNER_TOOL_RESULT_MAX_BYTES } from "./runner-tool-results.js";
import { runPaperclipScriptSchema, scriptInputDigest } from "./run-paperclip-script.js";
import { CHILD_TASK_READ_EVENT } from "./native-child-completion-delivery.js";
import { seedBoundChatAuthorization } from "../../__tests__/helpers/bound-chat-authorization.js";

describe("PaperclipRunnerToolAuthority", () => {
  const credentialDocumentBody = "Use a secret manager for credential handling.\nAuthorization: Bearer intentional-document-credential";
  let temporary: Awaited<
    ReturnType<typeof startRecoveryPostgres>
  > | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = "00000000-0000-4000-8000-000000000101";
  const agentId = "00000000-0000-4000-8000-000000000102";
  const issueId = "00000000-0000-4000-8000-000000000103";
  const runId = "00000000-0000-4000-8000-000000000104";

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_ENABLED", undefined);
    vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS", undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  beforeAll(async () => {
    temporary = await startRecoveryPostgres(
      "paperclip-runner-tools-",
    );
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Runner tools",
      issuePrefix: "RNT",
      issueCounter: 1,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Runner agent",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex", apiKey: "must-not-leak" },
      runtimeConfig: { token: "must-not-leak" },
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "RNT-1",
      title: "Exercise real runner tools",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId },
    });
    await db
      .update(issues)
      .set({ executionRunId: runId })
      .where(eq(issues.id, issueId));
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });


  it("settles missing external chat attachment sources before read or reuse side effects", async () => {
    const f = await seedBoundChatAuthorization(db, { issuePrefix: "RNTX" });
    const contextSnapshot = {
      ...f.context,
      issueId: f.issueId,
      paperclipWake: {
        checkedOutByHarness: true,
        externalChatProvider: "slack",
        issue: { id: f.issueId, workMode: "standard" },
        commentIds: [f.commentId],
      },
    };
    await db.insert(heartbeatRuns).values({
      id: f.runId,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: f.issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot,
    });
    await db.update(issues).set({ executionRunId: f.runId }).where(eq(issues.id, f.issueId));
    const authority = new PaperclipRunnerToolAuthority(db, {
      ...f.binding,
      firstPartyOnly: true,
      chatAttachmentReadScope: new NativeChatAttachmentReadScope({
        db, binding: f.binding, workspaceRoot: "/workspace", executionTargetKind: "local",
      }),
    });
    const missingAttachmentId = randomUUID();
    await expect(authority.execute({
      tool: READ_CHAT_ATTACHMENT_TOOL_NAME,
      callId: randomUUID(),
      arguments: { sourceCommentId: f.commentId, attachmentId: missingAttachmentId },
    })).resolves.toMatchObject({
      outcome: "failed", code: "grok_attachment_scope_unavailable",
    });
    await expect(authority.execute({
      tool: "reuse_chat_attachment",
      callId: randomUUID(),
      arguments: {
        idempotencyKey: randomUUID(), sourceCommentId: f.commentId,
        attachmentId: missingAttachmentId, title: "Missing file",
      },
    })).resolves.toMatchObject({
      outcome: "failed", code: "grok_attachment_scope_unavailable",
    });
    expect(await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, f.issueId)))
      .toHaveLength(1);
  });

  it("keeps script discovery without a preview when the attach budget is exhausted", () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId, runId, codeModeEnabled: true, runAttachReservedBytes: Number.MAX_SAFE_INTEGER,
    });
    const tools = authority.definitions();
    expect(tools.some(tool => tool.name === "get_identity")).toBe(true);
    const description = tools.find(tool => tool.name === "run_paperclip_script")?.description;
    expect(description).toContain("paperclip.tools()");
    expect(description).not.toContain("get_identity");
  });

  it("explains complete JSON reads without the script tool preview", () => {
    for (const apiToolsEnabled of [true, false]) {
      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId, agentId, issueId, runId, codeModeEnabled: true, apiToolsEnabled,
      });
      const tools = authority.definitions({ scriptPreview: false });
      const description = tools.find(tool => tool.name === "run_paperclip_script")?.description;
      expect(String(description).includes("getApiJson")).toBe(apiToolsEnabled);
    }
  });

  it("guides a denied read-only script search to the dedicated assigned tool", async () => {
    const assignedMcpTools = await createAssignedMcpTools({
      gateway: { listToolsForNamedGateway: async () => [{
        name: "app.read", displayName: "Read", description: "Read a fixture",
        parametersSchema: { type: "object", properties: {} }, risk: "read",
      }] } as unknown as ToolGatewayService,
      gatewayPublicId: "fixture", bearerToken: "fixture-token",
    });
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId, runId, codeModeEnabled: true, assignedMcpTools,
    });
    const script = (name: string) => authority.execute({
      tool: "run_paperclip_script", callId: randomUUID(),
      arguments: { readOnly: true, code: `return paperclip.${name}({ query: "fixture" })` },
    });
    const recovery = /paperclip\.paperclip_search_assigned_tools.*paperclip_search_assigned_tools outside the script/;
    await expect(script("search_assigned_tools")).rejects.toMatchObject({
      code: "paperclip_runner_script_readonly_denied", message: expect.stringMatching(recovery),
    });
    const description = authority.definitions({ scriptPreview: false }).find(t => t.name === "run_paperclip_script")?.description;
    expect(description).toMatch(/read-only scripts cannot call .?search_assigned_tools/i);
    expect(description).toMatch(recovery);
    await expect(script("call_assigned_tool")).rejects.toMatchObject({
      code: "paperclip_runner_script_readonly_denied",
      message: expect.stringContaining("paperclip.paperclip_call_assigned_tool"),
    });
    const result = { tools: [expect.objectContaining({ description: "Read: Read a fixture" })] };
    await expect(authority.execute({
      tool: "paperclip_search_assigned_tools", callId: randomUUID(), arguments: { query: "fixture" },
    })).resolves.toMatchObject(result);
    await expect(script("paperclip_search_assigned_tools")).resolves.toMatchObject({ result });
  });

  it("explains unavailable script calls and lets the caller discover a bound alternative", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId, runId, codeModeEnabled: true, apiToolsEnabled: false,
    });
    const script = (code: string) => authority.execute({
      tool: "run_paperclip_script", callId: randomUUID(), arguments: { code },
    });
    await expect(script('return paperclip.review_missing({ private: "never-print" })')).rejects.toMatchObject({
      code: "paperclip_runner_tool_not_advertised",
      message: expect.stringMatching(/review_missing.*paperclip\.tools\(\)/),
    });
    const malformed = await script('return paperclip.call("bad\\nname", { private: "never-print" })')
      .catch((error: unknown) => error);
    if (!(malformed instanceof Error)) throw new Error("Expected the malformed call to fail");
    expect(malformed).toMatchObject({ code: "paperclip_runner_tool_not_advertised" });
    expect(malformed.message).toContain("paperclip.tools()");
    expect(malformed.message).not.toMatch(/bad|never-print|search_api|\n/);
    const description = authority.definitions().find(tool => tool.name === "run_paperclip_script")?.description;
    expect(description).toContain("get_identity");
    expect(description).not.toMatch(/call_api|paperclip_finish|paperclip_block/);
    await expect(script(`
      try { await paperclip.call("call_api", { private: "never-print" }); }
      catch (error) {
        const tool = paperclip.tools().find(t => t.name === "get_identity");
        return [error.code, error.message, (await paperclip.call(tool.name, {})).agent.id];
      }
    `)).resolves.toMatchObject({
      result: ["paperclip_runner_tool_not_advertised", expect.stringMatching(/call_api.*paperclip\.tools\(\)/), agentId],
    });
  });

  it("routes call_api through the private controller instead of the public callback origin", async () => {
    const privateRequests: Array<{ path: string | undefined; authenticated: boolean }> = [];
    const callbackRequests: string[] = [];
    const controller = createPaperclipHttpServer((request, response) => {
      privateRequests.push({ path: request.url, authenticated: /^Bearer /.test(request.headers.authorization ?? "") });
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ workProducts: [] }));
    }, { apiUrl: "https://advertised.example.test" });
    const callback = createServer((request, response) => {
      callbackRequests.push(request.url ?? "");
      response.writeHead(404).end();
    });
    await Promise.all([controller, callback].map(server => new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))));
    try {
      const controllerAddress = controller.address();
      const callbackAddress = callback.address();
      if (!controllerAddress || typeof controllerAddress === "string" || !callbackAddress || typeof callbackAddress === "string") throw new Error("Expected owned TCP listeners");
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "private-controller-test-secret");
      vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_ENABLED", "true");
      vi.stubEnv("PAPERCLIP_API_URL", `http://127.0.0.1:${callbackAddress.port}`);
      vi.stubEnv("PAPERCLIP_AUTH_PUBLIC_BASE_URL", "https://callback-only.example.test");
      vi.stubEnv("PAPERCLIP_LISTEN_HOST", "127.0.0.1");
      vi.stubEnv("PAPERCLIP_LISTEN_PORT", String(controllerAddress.port));
      vi.stubEnv("PORT", "3100");
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId,
        apiUrl: resolveLocalRuntimeApiUrl() });
      const result = await authority.execute({ tool: "call_api", callId: "private-controller-read", arguments: {
        operationId: "GET /api/issues/{id}/work-products", pathParams: { id: issueId },
      } });
      expect(result).toMatchObject({ ok: true, status: 200 });
      expect(privateRequests).toEqual([{ path: `/api/issues/${issueId}/work-products`, authenticated: true }]);
      expect(callbackRequests).toEqual([]);
      expect(process.env.PAPERCLIP_API_URL).toBe(`http://127.0.0.1:${callbackAddress.port}`);
    } finally {
      await Promise.all([controller, callback].map(server => new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(error => error ? reject(error) : resolve());
      })));
    }
  });

  it("registers pinned connector definitions without discovery and rejects revoked assignments at use", async () => {
    const connectorAssignments = connectorRuntime.connectorToolDefinitionsForSkills(new Set([
      "paperclipai/paperclip/slack", "paperclipai/paperclip/browser-use-cloud", "custom/agentmail",
    ]));
    expect(connectorAssignments).toHaveLength(1);
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, connectorAssignments });
    expect(authority.definitions().some(tool => tool.name === "slack_history")).toBe(true);
    expect(authority.definitions().some(tool => String(tool.name).startsWith("agentmail_"))).toBe(false);
    await expect(authority.execute({ tool: "slack_history", callId: randomUUID(), arguments: { channel: "CEXAMPLE" } }))
      .rejects.toThrow("This connector is no longer assigned or authorized");
  });

  it("keeps Claude Duet limited to first-party task operations on dispatch and recovery", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId, runId, duetRuntime: true, dotRuntime: true, firstPartyOnly: true,
      workspaceRoot: "/private", workspaceBridge: true, taskAttachmentRead: true, apiToolsEnabled: true, codeModeEnabled: true,
    });
    const names = authority.definitions().map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["get_task_history", "write_document", "request_human_input"]));
    const request = authority.definitions().find(tool => tool.name === "request_human_input")!;
    expect(request.inputSchema).toMatchObject({ properties: {
      interactionKind: { enum: ["questions", "confirmation", "checkbox", "item_verdicts"] },
      continuationPolicy: { enum: ["wake_assignee"] },
    } });
    for (const tool of ["workspace_read", "request_user_input", "consume_input", "call_api", "read_task_attachment", "attach_record_file", "run_paperclip_script"]) {
      expect(names).not.toContain(tool);
      const call = { tool, callId: randomUUID(), arguments: {} };
      await expect(authority.execute(call)).rejects.toThrow(/Claude Duet/);
      await expect(authority.recover(call)).rejects.toThrow(/Claude Duet/);
    }
    for (const args of [
      { interactionKind: "suggest_tasks" }, { interactionKind: "decision_view", payload: { html: "<p>Choose</p>" } },
      { interactionKind: "project_git_authorization", payload: { projectId: randomUUID() } }, { interactionKind: "confirmation" },
      { interactionKind: "confirmation", resolverPolicy: "human_only", payload: { projectGitAuthorization: {} } },
      { interactionKind: "questions", continuationPolicy: "none", payload: { questions: [] } },
    ]) {
      const call = { tool: "request_human_input", callId: randomUUID(),
        arguments: { continuationPolicy: "wake_assignee", ...args } };
      await expect(authority.execute(call)).rejects.toThrow(/Claude Duet/);
      await expect(authority.recover(call)).rejects.toThrow(/Claude Duet/);
    }
    await expect(authority.execute({ tool: "get_task_history", callId: randomUUID(), arguments: {} }))
      .rejects.toThrow("Claude Duet authorizer is unavailable");
  });

  it("blocks attach_record_file for firstPartyOnly Grok sessions while keeping metadata record tools available", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      firstPartyOnly: true,
    });
    const names = authority.definitions().map((tool) => tool.name);
    expect(names).toContain("list_record_databases");
    expect(names).toContain("query_records");
    expect(names).toContain("upsert_record");
    expect(names).not.toContain("attach_record_file");

    await expect(
      authority.execute({
        tool: "attach_record_file",
        callId: randomUUID(),
        arguments: { record: randomUUID(), path: "workspace-secret.txt" },
      }),
    ).rejects.toThrow("Paperclip workspace access is unavailable to this Grok Bot session.");

    await expect(
      authority.execute({
        tool: "attach_record_file",
        callId: randomUUID(),
        arguments: { record: randomUUID(), artifactId: randomUUID() },
      }),
    ).rejects.toThrow("Paperclip workspace access is unavailable to this Grok Bot session.");
  });

  it("names a missing agent id and its closest real agent instead of a bare code (restart chaos t06)", async () => {
    const claudeId = "0cb62ac2-742d-442c-abb4-edfcc60defe4";
    await db.insert(agents).values({ id: claudeId, companyId, name: "Chaos claude", adapterType: "paperclip_runner",
      adapterConfig: { provider: "claude" }, runtimeConfig: {}, status: "active" });
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const spliced = "0cb62ac2-742d-442c-acc9-d21dd936e716";
    for (const call of [
      { tool: "create_task", callId: "t06-spliced-assignee", arguments: { idempotencyKey: "t06-spliced", title: "Part 2", assigneeActorId: spliced } },
      { tool: "get_agent", callId: "t06-spliced-read", arguments: { actorId: spliced } },
    ]) {
      const error = await authority.execute(call).then(() => null, (failure: Error) => failure);
      expect(error?.message).toMatch(/^paperclip_runner_agent_not_found: /);
      expect(error?.message).toContain(spliced);
      expect(error?.message).toContain(`Chaos claude (${claudeId})`);
      expect(error?.message).toContain("list_agents");
    }
    const recovered = await authority.recover({ tool: "get_agent", callId: "t06-spliced-recovered", arguments: { actorId: spliced } });
    expect(recovered).toMatchObject({ isError: true });
    const text = JSON.stringify(recovered);
    expect(text).toContain("paperclip_runner_agent_not_found: ");
    expect(text).toContain(`Chaos claude (${claudeId})`);
    expect(text).toContain("list_agents");
    const created = await db.select({ id: issues.id }).from(issues).where(eq(issues.originId,
      `paperclip-runner:create-task:${issueId}:t06-spliced`));
    expect(created).toEqual([]);
    await db.delete(agents).where(eq(agents.id, claudeId));
  });

  it("advertises the responsibility tools only while the instance has them on", async () => {
    const tools = [...RESPONSIBILITY_TOOL_NAMES];
    const off = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    expect(off.definitions().map(tool => tool.name)).not.toEqual(expect.arrayContaining([tools[0]]));
    // A hidden tool called by name says the feature is off, so the agent does not report an empty list.
    await expect(off.execute({ tool: "list_responsibilities", callId: randomUUID(), arguments: {} }))
      .rejects.toThrow(/Areas and responsibilities are turned off(?!.*<prefix>).*\/company\/settings\/instance\/experimental/);

    const on = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, responsibilitiesEnabled: true });
    expect(on.definitions()).toHaveLength(off.definitions().length + tools.length);
    expect(on.definitions().map(tool => tool.name)).toEqual(expect.arrayContaining(tools));
  });

  it("always exposes and executes request_human_input decision_view", async () => {
    const on = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    const onDef = on.definitions().find((tool) => tool.name === "request_human_input")!;
    const onEnum = ((onDef.inputSchema as { properties?: { interactionKind?: { enum?: string[] } } }).properties?.interactionKind?.enum) ?? [];
    expect(onEnum).toContain("decision_view");
    expect(String(onDef.description)).toContain("decision_view");

    const result = await on.execute({
      tool: "request_human_input",
      callId: randomUUID(),
      arguments: {
        idempotencyKey: "dv-on-1",
        interactionKind: "decision_view",
        title: "Review replies",
        prompt: "Review drafted customer replies",
        resolverPolicy: "human_only",
        continuationPolicy: "wake_assignee",
        payload: {
          html: "<div class='pv-list'>Draft reply</div>",
          data: { count: 2 },
          submitLabel: "Send approved",
        },
      },
    }) as { disposition: string; interaction: { id: string; kind: string; title: string; payload: Record<string, unknown> } };

    expect(result.disposition).toBe("applied");
    expect(result.interaction).toMatchObject({
      kind: "request_decision_view",
      title: "Review replies",
      payload: {
        version: 1,
        prompt: "Review drafted customer replies",
        html: "<div class='pv-list'>Draft reply</div>",
        data: { count: 2 },
        submitLabel: "Send approved",
      },
    });
    // Clean up the created interaction and activity row so sibling tests sharing `issueId` start cleanly.
    await db.delete(issueThreadInteractions).where(eq(issueThreadInteractions.id, result.interaction.id));
    await db.delete(activityLog).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.thread_interaction_created")));
  });

  it("advertises only real bindings and reads the bound task", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    expect(authority.definitions()).toHaveLength(73);
    expect(authority.definitions().map(tool => tool.name)).not.toContain("run_paperclip_script");
    await expect(
      authority.execute({
        tool: "run_paperclip_script",
        callId: randomUUID(),
        arguments: { code: "return 1;", readOnly: true },
      }),
    ).rejects.toMatchObject({
      status: 403,
      message:
        "Code Mode is not enabled on this instance. Enable Code Mode in Experimental settings to use run_paperclip_script.",
    });

    const codeModeOn = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      codeModeEnabled: true,
    });
    expect(codeModeOn.definitions()).toHaveLength(74);
    expect(codeModeOn.definitions().map(tool => tool.name)).toContain("run_paperclip_script");
    expect(authority.definitions().map(tool => tool.name)).toEqual(expect.arrayContaining([
      "get_workspace", "list_workspaces", "select_workspace", "prepare_repository",
      "search_skills", "load_skill", "list_routines", "update_routine", "update_skill_details",
      "list_record_databases", "get_record_database", "create_record_database", "update_record_database",
      "query_records", "get_record", "upsert_record", "update_record", "attach_record_file",
      "upsert_requirement", "set_record_requirements", "inspect_work_frontier", "create_coordinated_tasks",
    ]));
    // The read-only response export is its own tool, so call_api offers no save flag on writes.
    const save = authority.definitions().find(tool => tool.name === "save_api_response")!;
    expect(Object.keys((save.inputSchema as { properties: object }).properties).sort()).toEqual(["operationId", "pathParams", "query"]);
    const callApi = authority.definitions().find(tool => tool.name === "call_api")!;
    expect((callApi.inputSchema as { properties: object }).properties).not.toHaveProperty("saveResponse");
    const questions = authority.definitions().find(tool => tool.name === "request_human_input")!;
    expect(questions.description).toContain("ask only the next unanswered question");
    expect(questions.description).toContain("Never fabricate answers");
    expect(questions.description).toContain("resolve-from-comment");
    expect(questions.description).toContain("Existing resolver permissions still apply");
    expect(questions.description).toContain("Do not fabricate answer links");
    expect(questions.description).toContain("put a Markdown link to that page in prompt or, for questions, in payload.questionSet.description");
    expect(JSON.stringify(questions.inputSchema)).toContain("at least two meaningful options");
    expect(questions.inputSchema).toMatchObject({ properties: { payload: { properties: { questionSet: {
      properties: { questions: { items: { properties: { answerMode: { enum: ["single_select", "multi_select", "text"] } } } } },
    } } } } });

    expect(authority.definitions().map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "connections_search",
        "connection_request", "create_project", "list_project_repositories", "list_projects",
        "search_api", "call_api", "hire_agent",
        "get_task_context",
        "get_task_history",
        "search_tasks",
        "report_progress",
        "submit_complaint",
        "submit_suggestion",
        "request_human_input",
        "create_task",
        "set_dependencies",
        "set_task_monitor",
        "list_documents",
        "read_document",
        "list_document_revisions",
        "write_document",
        "create_skill",
        "update_skill",
        "list_agents",
        "get_agent",
        "list_approvals",
        "get_approval",
        "get_approval_context",
        "list_chat_attachments",
        "reuse_chat_attachment",
      ]),
    );
    const context = await authority.execute({
      tool: "get_task_context",
      callId: "context",
      arguments: {},
    });
    expect(context).toMatchObject({
      activeTask: { id: issueId, identifier: "RNT-1" },
      actor: { id: agentId },
    });
    expect(JSON.stringify(context)).not.toContain("must-not-leak");
    await expect(
      authority.execute({
        tool: "finish_task",
        callId: "hidden",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_tool_not_advertised");
    await expect(
      authority.execute({
        tool: "list_chat_attachments",
        callId: "historical-list-without-chat-binding",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_binding_denied");
    await expect(
      authority.execute({
        tool: READ_CURRENT_WAKE_COMMENTS_TOOL_NAME,
        callId: "reader-without-bound-wake",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_tool_not_advertised");
    await expect(
      authority.execute({
        tool: READ_CHAT_ATTACHMENT_TOOL_NAME,
        callId: "attachment-read-without-run-scope",
        arguments: { sourceCommentId: randomUUID(), attachmentId: randomUUID() },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_read_scope_unavailable");
  });

  it("keeps run-scoped reader declarations stable for resumed provider threads", () => {
    // Codex thread/resume has no dynamicTools parameter: a resumed thread keeps
    // the catalog from its original thread/start. A truncated chat wake that
    // resumes a thread opened on an ordinary turn still needs both readers.
    const ordinary = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const chatBinding = { companyId, agentId, issueId, runId };
    const truncatedChat = new PaperclipRunnerToolAuthority(db, {
      ...chatBinding,
      currentWakeComments: {
        schema: CURRENT_WAKE_COMMENTS_BINDING_SCHEMA,
        ...chatBinding,
        provider: "github",
        commentIds: [randomUUID()],
        attachmentOmissions: [],
        bindingDigest: "binding-digest",
      },
      chatAttachmentReadScope: new NativeChatAttachmentReadScope({
        db, binding: chatBinding, workspaceRoot: "/workspace", executionTargetKind: "local",
      }),
    });
    expect(ordinary.definitions().map(tool => tool.name)).toEqual(expect.arrayContaining([
      READ_CURRENT_WAKE_COMMENTS_TOOL_NAME, READ_CHAT_ATTACHMENT_TOOL_NAME,
    ]));
    expect(ordinary.definitions()).toEqual(truncatedChat.definitions());
  });

  it("settles an unavailable Dot wake-comments read live and on recovery", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, dotRuntime: true });
    const call = { tool: READ_CURRENT_WAKE_COMMENTS_TOOL_NAME, callId: "unbound-dot-wake-comments", arguments: {} };
    const failure = { outcome: "failed", code: "paperclip_runner_tool_not_advertised" };

    await expect(authority.execute(call)).resolves.toMatchObject(failure);
    await expect(authority.recover(call)).resolves.toMatchObject({ result: failure, isError: true });
  });

  it("reads current tool authority without transferring saved profiles or output", async () => {
    const binding = { companyId, agentId, issueId, runId };
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const contextCall = { tool: "get_task_context", callId: "context-read-width", arguments: {} };
    const apiCall = { tool: "search_api", callId: "api-read-width", arguments: { query: "read task" } };
    const expectedContext = await authority.execute(contextCall);
    const expectedApi = await authority.execute(apiCall);
    const [original] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [actor] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
    const payload = "saved-profile-and-output🙂".repeat(32_768);
    await db.update(heartbeatRuns).set({
      runnerProfileJson: { ...original.runnerProfileJson, retainedPayload: payload },
      stdoutExcerpt: payload,
      stderrExcerpt: payload,
    }).where(eq(heartbeatRuns.id, runId));
    const [expanded] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const observed = createDb(temporary!.connectionString), events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns, issues, agents, companies }, capture);
    try {
      const reader = new PaperclipRunnerToolAuthority(observed, binding);
      const context = await reader.execute(contextCall), api = await reader.execute(apiCall);
      expect(context).toEqual(expectedContext);
      expect(api).toEqual(expectedApi);
      expect(JSON.stringify([context, api])).not.toContain("saved-profile-and-output");
      capture.flush();
      const reads = events.filter(event => event.table === "heartbeat_runs" && event.operation === "select");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.reduce((bytes, event) => bytes + Number(event.responseValueBytes), 0)).toBeLessThan(16 * 1024);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]).toEqual(expanded);
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      await expect(reader.execute(contextCall)).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
      await expect(reader.execute(apiCall)).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
    } finally {
      capture.flush();
      await observed.$client.end();
      await db.update(agents).set({ status: actor.status }).where(eq(agents.id, agentId));
      await db.update(heartbeatRuns).set({
        runnerProfileJson: original.runnerProfileJson,
        stdoutExcerpt: original.stdoutExcerpt,
        stderrExcerpt: original.stderrExcerpt,
      }).where(eq(heartbeatRuns.id, runId));
    }
  });

  it("reads tool authority without transferring unused launch renderings or wake payloads", async () => {
    const binding = { companyId, agentId, issueId, runId };
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const contextCall = { tool: "get_task_context", callId: "launch-context-read", arguments: {} };
    const apiCall = { tool: "search_api", callId: "launch-api-read", arguments: { query: "read task" } };
    const expectedContext = await authority.execute(contextCall), expectedApi = await authority.execute(apiCall);
    const [original] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const payload = "retained-launch-rendering🙂".repeat(8192);
    const context = { ...original.contextSnapshot, executionContinuation: { savedInput: payload }, paperclipTaskMarkdown: payload,
      paperclipTaskMarkdownCompact: payload, paperclipTaskMarkdownAssignment: payload, paperclipTaskMarkdownAssignmentCompact: payload,
      paperclipGrokChatOfferMarkdown: payload,
      paperclipWorkspace: { savedInput: payload }, paperclipEnvironment: { savedInput: payload },
      paperclipContinuationSummary: payload, paperclipWakeComment: payload, paperclipWake: { retainedPayload: payload } };
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, runId));
    const [expanded] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const observed = createDb(temporary!.connectionString), events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns, issues, agents, companies }, capture);
    try {
      const reader = new PaperclipRunnerToolAuthority(observed, binding);
      const actualContext = await reader.execute(contextCall), actualApi = await reader.execute(apiCall);
      capture.flush();
      const reads = events.filter(event => event.table === "heartbeat_runs" && event.operation === "select");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.reduce((bytes, event) => bytes + Number(event.responseValueBytes), 0)).toBeLessThan(16 * 1024);
      expect(actualContext).toEqual(expectedContext);
      expect(actualApi).toEqual(expectedApi);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]).toEqual(expanded);
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, runId));
      await expect(reader.execute(contextCall)).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
      await expect(reader.execute(apiCall)).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
    } finally {
      capture.flush(); await observed.$client.end();
      await db.update(heartbeatRuns).set({ contextSnapshot: original.contextSnapshot, status: original.status }).where(eq(heartbeatRuns.id, runId));
    }
  });

  it("binds each call with one company read, fresh page links, and the original refusal order", async () => {
    vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_ENABLED", "true");
    const observed = createDb(temporary!.connectionString);
    const statements: string[] = [];
    (observed.$client as unknown as { options: { debug: unknown } }).options.debug =
      (_connection: number, text: string) => statements.push(text);
    const call = () => ({ tool: "search_api", callId: randomUUID(), arguments: { query: "list issues" } });
    try {
      const authority = new PaperclipRunnerToolAuthority(observed, { companyId, agentId, issueId, runId, apiToolsEnabled: true });
      const first = JSON.stringify(await authority.execute(call()));
      expect(first).toContain("/RNT/");
      const companyReads = statements.filter(text => /from "companies"/.test(text));
      // The binding read joins the company, and budget admission reuses that row.
      expect(companyReads.filter(text => !/join "companies"/.test(text))).toHaveLength(0);
      expect(statements.some(text => /select "issue_prefix" from "companies"/.test(text))).toBe(false);

      // A renamed prefix reaches the very next call's links.
      await db.update(companies).set({ issuePrefix: "RNX" }).where(eq(companies.id, companyId));
      const renamed = JSON.stringify(await authority.execute(call()));
      expect(renamed).toContain("/RNX/");
      expect(renamed).not.toContain("/RNT/");

      // An inactive company is refused before privacy or budget can decide.
      await db.update(companies).set({ status: "archived" }).where(eq(companies.id, companyId));
      await expect(authority.execute(call())).rejects.toThrow("Company or budget authority unavailable");
      await db.update(companies).set({ status: "active" }).where(eq(companies.id, companyId));

      // A revoked binding is still refused first.
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      await db.update(companies).set({ status: "archived" }).where(eq(companies.id, companyId));
      await expect(authority.execute(call())).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
    } finally {
      await db.update(agents).set({ status: "active" }).where(eq(agents.id, agentId));
      await db.update(companies).set({ status: "active", issuePrefix: "RNT" }).where(eq(companies.id, companyId));
      await observed.$client.end();
    }
  });

  it("checks the current full wake before mail actions while ordinary tools omit its payload", async () => {
    const connectorAssignments = connectorRuntime.connectorToolDefinitionsForSkills(new Set(["paperclipai/paperclip/agentmail"]));
    const name = connectorAssignments.flatMap(assignment => assignment.tools).find(tool => tool.name.startsWith("agentmail_"))!.name;
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, connectorAssignments });
    const [original] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const dispatch = vi.spyOn(connectorRuntime, "executeConnectorTool").mockResolvedValue({ outcome: "mail-dispatched" });
    const wake = {
      reason: "External chat message received", externalChatProvider: "github", checkedOutByHarness: true,
      issue: { id: issueId, identifier: "RNT-1", title: "Conversation", description: "Task", descriptionTruncated: false,
        status: "in_progress", workMode: "standard" },
      commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 }, commentIds: ["wake-comment"],
      latestCommentId: "wake-comment", comments: [{ id: "wake-comment", issueId, body: "Reply here", bodyTruncated: false, authorType: "user" }],
      fallbackFetchNeeded: false,
    };
    const call = { tool: name, callId: "current-mail-wake", arguments: {} };
    try {
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId, paperclipWake: wake } }).where(eq(heartbeatRuns.id, runId));
      await expect(authority.execute(call)).rejects.toThrow("Restricted chat runs cannot use email actions");
      expect(dispatch).not.toHaveBeenCalled();
      await expect(authority.execute({ tool: "get_task_context", callId: "chat-task-context", arguments: {} }))
        .resolves.toMatchObject({ activeTask: { id: issueId } });
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId } }).where(eq(heartbeatRuns.id, runId));
      await expect(authority.execute(call)).resolves.toEqual({ outcome: "mail-dispatched" });
      expect(dispatch).toHaveBeenCalledTimes(1);
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId, paperclipWake: { ...wake, checkedOutByHarness: false,
        externalChatExecutionBound: true, issue: { ...wake.issue, status: "in_review" } } } }).where(eq(heartbeatRuns.id, runId));
      await expect(authority.execute(call)).rejects.toThrow("Restricted chat runs cannot use email actions");
      expect(dispatch).toHaveBeenCalledTimes(1);
      for (const context of [{ issueId, source: "chat:github" }, { issueId, paperclipExternalChatQuestionResponse: true }]) {
        await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, runId));
        await expect(authority.execute(call)).rejects.toThrow("Restricted chat runs cannot use email actions");
        expect(dispatch).toHaveBeenCalledTimes(1);
      }
    } finally {
      dispatch.mockRestore();
      await db.update(heartbeatRuns).set({ contextSnapshot: original.contextSnapshot }).where(eq(heartbeatRuns.id, runId));
    }
  });

  it("preserves platform receipt provenance in both mixed task history readers", async () => {
    const at = new Date("2026-10-10T12:00:00Z");
    const commentIds = Array.from({ length: 4 }, () => randomUUID());
    const requestId = randomUUID();
    await db.insert(issueComments).values([
      { id: commentIds[0], companyId, issueId, authorUserId: "board-user", authorType: "user",
        body: "Check the configuration.", createdAt: at },
      { id: commentIds[1], companyId, issueId, authorAgentId: agentId, authorType: "agent",
        origin: "fast_response", fastResponseRequestId: requestId, body: "I will check the configuration.",
        createdAt: new Date(at.getTime() + 1000) },
      { id: commentIds[2], companyId, issueId, authorAgentId: agentId, authorType: "agent",
        body: "Verified the configuration: two settings need updates.", createdAt: new Date(at.getTime() + 2000) },
      { id: commentIds[3], companyId, issueId, authorAgentId: agentId, authorType: "agent",
        origin: "fast_response", body: "Deleted acknowledgement", createdAt: new Date(at.getTime() + 3000),
        deletedAt: new Date(at.getTime() + 4000) },
    ]);
    try {
      const tool = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      const semantic = new PaperclipRunnerSemanticAuthority(db, { companyId, agentId, issueId, runId });
      const histories = [
        async (limit: number) => tool.execute({ tool: "get_task_history", callId: `mixed-tool-history-${limit}`, arguments: { limit } }),
        async (limit: number) => {
          const result = await semantic.dispatch({ callId: `mixed-semantic-history-${limit}`, operationId: "get_task_history", input: { limit },
            correlation: { runId, normalizedSessionId: randomUUID(), turnId: "history", itemId: "history" } });
          expect(result).toMatchObject({ ok: true });
          return result.ok ? result.value : null;
        },
      ];
      const expected = [
        { id: commentIds[0], authorAgentId: null, authorUserId: "board-user", origin: "comment", body: "Check the configuration." },
        { id: commentIds[1], authorAgentId: agentId, authorUserId: null, origin: "fast_response",
          body: "[Paperclip acknowledgement; not agent work] I will check the configuration." },
        { id: commentIds[2], authorAgentId: agentId, authorUserId: null, origin: "comment",
          body: "Verified the configuration: two settings need updates." },
      ];
      for (const history of histories) {
        expect(await history(3)).toMatchObject({ comments: expected });
        expect(await history(2)).toMatchObject({ comments: expected.slice(1) });
      }
      expect((await db.select().from(issueComments).where(eq(issueComments.id, commentIds[1])))[0])
        .toMatchObject({ id: commentIds[1], origin: "fast_response", fastResponseRequestId: requestId,
          authorAgentId: agentId, body: "I will check the configuration." });
    } finally {
      await db.delete(issueComments).where(inArray(issueComments.id, commentIds));
    }
  });

  it("paginates complete native task inventories beyond one hundred results", async () => {
    const ids = Array.from({ length: 205 }, () => randomUUID()).sort();
    const foreignCompanyId = randomUUID();
    const foreignId = randomUUID();
    await db.insert(companies).values({ id: foreignCompanyId, name: "Foreign inventory", issuePrefix: "FINV" });
    await db.insert(issues).values({ id: foreignId, companyId: foreignCompanyId, title: "synthetic-inventory-key foreign canary", status: "done" });
    await db.insert(issues).values(ids.map((id, index) => ({
      id, companyId, title: `Inventory pagination ${index}`,
      description: "synthetic-inventory-key", status: index < 200 ? "done" : "blocked",
    })));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const search = (arguments_: Record<string, unknown>) => authority.execute({
      tool: "search_tasks", callId: randomUUID(), arguments: { query: "synthetic-inventory-key", ...arguments_ },
    }) as Promise<{ tasks: Array<{ id: string }>; limit: number; returnedCount: number; hasMore: boolean; nextCursor: string | null }>;
    try {
      const first = await search({ limit: 200 });
      expect(first.tasks).toHaveLength(200);
      expect(JSON.stringify(first)).not.toContain(foreignId);
      expect(first).toMatchObject({ limit: 200, returnedCount: 200, hasMore: true, nextCursor: ids[199] });
      expect(first.tasks.map(task => task.id)).toEqual(ids.slice(0, 200));
      const last = await search({ limit: 200, cursor: first.nextCursor });
      expect(last.tasks.map(task => task.id)).toEqual(ids.slice(200));
      expect(last).toMatchObject({ limit: 200, returnedCount: 5, hasMore: false, nextCursor: null });
      expect(new Set([...first.tasks, ...last.tasks].map(task => task.id)).size).toBe(205);
      expect(await search({ cursor: ids[204] })).toMatchObject({ tasks: [], limit: 50, returnedCount: 0, hasMore: false, nextCursor: null });
      expect(await search({ statuses: ["blocked"], limit: 200 })).toMatchObject({ tasks: ids.slice(200).map(id => ({ id })), returnedCount: 5, hasMore: false });
      expect(await search({})).toMatchObject({ limit: 50, returnedCount: 50, hasMore: true });
      expect((await search({ limit: 200, cursor: ids[199]!.toUpperCase() })).tasks.map(task => task.id)).toEqual(ids.slice(200));
      await expect(search({ cursor: "invalid" })).rejects.toThrow("paperclip_runner_tool_input_invalid");
    } finally {
      await db.delete(issues).where(inArray(issues.id, [...ids, foreignId]));
      await db.delete(companies).where(eq(companies.id, foreignCompanyId));
    }
  });

  it("finds a finished task by words of its title in any order", async () => {
    const [museum, garden] = [randomUUID(), randomUUID()];
    await db.insert(issues).values([
      { id: museum, companyId, title: "Write the visitor information for the pottery museum", status: "done" },
      { id: garden, companyId, title: "Write the visitor information for the garden", description: "Besucher im Café", status: "todo" },
    ]);
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const search = async (query: string) => (await authority.execute({ tool: "search_tasks", callId: randomUUID(), arguments: { query } }) as
      { tasks: { id: string }[] }).tasks.map(task => task.id).toSorted();
    try {
      expect(await search("museum visitor information")).toEqual([museum]);
      expect(await search("  Information  VISITOR ")).toEqual([museum, garden].toSorted());
      expect(await search("museum garden")).toEqual([]);
      expect(await search("CAFÉ visitor")).toEqual([garden]);
    } finally {
      await db.delete(issues).where(inArray(issues.id, [museum, garden]));
    }
  });

  it("bounds database reads for a deep native search page", async () => {
    // Exercise the native channel check when issue privacy SQL does not filter
    // private channel rows ahead of it.
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "off");
    const ids = Array.from({ length: 2048 }, (_, index) =>
      `10000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
    const deniedChannelId = randomUUID();
    await db.insert(channels).values({ id: deniedChannelId, companyId, path: "search-restricted", visibility: "private" });
    const firstReadable = ids[2035]!;
    const lastReadable = ids[2047]!;
    for (let start = 0; start < ids.length; start += 512) {
      await db.insert(issues).values(ids.slice(start, start + 512).map(id => {
        const restricted = id > ids[2000]! && id < firstReadable;
        return {
          id, companyId, title: "Older inventory task",
          identifier: id === lastReadable ? "RNT-2048" : null,
          description: id === lastReadable ? `Key %_ ${"a".repeat(1200)} past-preview` : "native-search-probe ".repeat(60),
          status: "done", createdAt: new Date("2024-01-01T00:00:00Z"),
          channelId: restricted ? deniedChannelId : null,
          hiddenAt: id > firstReadable && id < lastReadable ? new Date("2025-01-01T00:00:00Z") : null,
        };
      }));
    }
    const observed = createDb(temporary!.connectionString);
    const now = Date.now(), events: Array<Record<string, unknown>> = [];
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { issues, channels, channelAccessMembers }, capture);
    try {
      const authority = new PaperclipRunnerToolAuthority(observed, { companyId, agentId, issueId, runId });
      const search = (arguments_: Record<string, unknown>) =>
        authority.execute({ tool: "search_tasks", callId: randomUUID(), arguments: arguments_ });
      expect(await search({ query: "OLDER INVENTORY", statuses: ["done"], cursor: ids[2000], limit: 1 })).toMatchObject({
        tasks: [{ id: firstReadable }], returnedCount: 1, hasMore: true, nextCursor: firstReadable,
      });
      capture.flush();
      const reads = events.filter(event => event.table === "issues" && event.operation === "select");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.reduce((rows, event) => rows + Number(event.rows), 0)).toBeLessThan(100);
      for (const table of ["channels", "channel_access_members"]) {
        const reads = events.filter(event => event.table === table && event.operation === "select");
        expect(reads.reduce((calls, event) => calls + Number(event.calls), 0)).toBe(1);
      }
      expect(await search({ query: "OLDER INVENTORY", statuses: ["done"], cursor: firstReadable, limit: 1 })).toMatchObject({
        tasks: [{ id: lastReadable }], returnedCount: 1, hasMore: false, nextCursor: null,
      });
      for (const query of ["rnt-2048", "inventory task key %_", "Key", "%_"]) {
        expect(await search({ query, limit: 1 })).toMatchObject({
          tasks: [{ id: lastReadable }], returnedCount: 1, hasMore: false,
        });
      }
      expect(await search({ query: "past-preview" })).toMatchObject({ tasks: [], hasMore: false });
      expect(await search({ query: "rnt-2048", statuses: [" done ", "done,blocked"] })).toMatchObject({ tasks: [] });
      expect(await search({ query: "rnt-2048", statuses: ["a\0b", "\uD800"] })).toMatchObject({
        tasks: [], hasMore: false, nextCursor: null,
      });
      expect(await search({ query: "rnt-2048", statuses: ["a\0b", "done"] })).toMatchObject({
        tasks: [{ id: lastReadable }], hasMore: false,
      });
    } finally {
      capture.flush();
      await observed.$client.end();
      await db.delete(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, ids)));
      await db.delete(channels).where(eq(channels.id, deniedChannelId));
    }
  });

  it("returns public task URLs from the current claimed origin in context and search results", async () => {
    const origin = vi.spyOn(cloudIdentity, "runtimeCanonicalOrigin").mockReturnValue("https://board.example");
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    try {
      expect(await authority.execute({ tool: "get_task_context", callId: "public-task-url", arguments: {} }))
        .toMatchObject({ activeTask: { id: issueId, url: `https://board.example/issues/${issueId}` } });
      expect(await authority.execute({ tool: "search_tasks", callId: "search-public-task-url", arguments: { query: "Exercise real runner tools" } }))
        .toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining({ id: issueId, url: `https://board.example/issues/${issueId}` })]) });
      origin.mockReturnValue("https://renamed.example");
      expect(await authority.execute({ tool: "get_task_context", callId: "renamed-task-url", arguments: {} }))
        .toMatchObject({ activeTask: { url: `https://renamed.example/issues/${issueId}` } });
      origin.mockReturnValue("https://localhost");
      expect(await authority.execute({ tool: "get_task_context", callId: "unsafe-task-url", arguments: {} }))
        .toMatchObject({ activeTask: { url: null } });
    } finally {
      origin.mockRestore();
    }
  });

  it("exposes existing child tasks on continuation without crossing company boundaries", async () => {
    const completedChildId = randomUUID();
    const activeChildId = randomUUID();
    const unrelatedId = randomUUID();
    const otherCompanyId = randomUUID();
    const foreignChildId = randomUUID();
    const hiddenChildIds = Array.from({ length: 101 }, () => randomUUID());
    await db.insert(companies).values({ id: otherCompanyId, name: "Other company", issuePrefix: "OTHER" });
    await db.insert(issues).values([
      { id: completedChildId, companyId, parentId: issueId, title: "Existing completed draft", status: "done", assigneeAgentId: agentId },
      { id: activeChildId, companyId, parentId: issueId, title: "Existing active review", status: "in_progress", assigneeAgentId: agentId },
      { id: unrelatedId, companyId, title: "Unrelated task", status: "todo" },
      // Even inconsistent imported data cannot expose another company's task.
      { id: foreignChildId, companyId: otherCompanyId, parentId: issueId, title: "Foreign child", status: "todo" },
      // Hidden rows must neither enter context nor consume the visible child limit.
      ...hiddenChildIds.map((id) => ({ id, companyId, parentId: issueId, title: "Hidden child",
        hiddenAt: new Date(), createdAt: new Date(Date.now() + 1000) })),
    ]);
    try {
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      const context = await authority.execute({ tool: "get_task_context", callId: "context-existing-children", arguments: {} });
      expect(context).toMatchObject({
        childTasks: expect.arrayContaining([
          expect.objectContaining({ id: completedChildId, status: "done", parentId: issueId }),
          expect.objectContaining({ id: activeChildId, status: "in_progress", assigneeAgentId: agentId }),
        ]),
        childTasksTruncated: false,
        delegationGuidance: expect.stringContaining("Reuse existing child tasks"),
      });
      expect(JSON.stringify(context)).not.toContain(foreignChildId);
      expect(JSON.stringify(context)).not.toContain(unrelatedId);
      for (const id of hiddenChildIds) expect(JSON.stringify(context)).not.toContain(id);
    } finally {
      await db.delete(issues).where(inArray(issues.id, [completedChildId, activeChildId, unrelatedId, foreignChildId, ...hiddenChildIds]));
      await db.delete(companies).where(eq(companies.id, otherCompanyId));
    }
  });

  it("bounds child task context below its native delivery budget without losing task identities", async () => {
    const ids = Array.from({ length: 21 }, () => randomUUID());
    const description = '💊"\\\n'.repeat(4500);
    const [original] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, issueId));
    const activeDescription = "Keep the complete business scope and its approval gates.";
    await db.update(issues).set({ description: activeDescription }).where(eq(issues.id, issueId));
    await db.insert(issues).values(ids.map((id, index) => ({ id, companyId, parentId: issueId,
      title: `Existing deliverable ${index}`, description, status: "done", assigneeAgentId: agentId })));
    try {
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      const context = await authority.execute({ tool: "get_task_context", callId: "large-child-context", arguments: {} }) as {
        activeTask: { description: string }; childTasks: Array<{ id: string; description: string; descriptionTruncated?: boolean }>;
        childTasksTruncated: boolean; delegationGuidance: string;
      };
      expect(Buffer.byteLength(JSON.stringify(context))).toBeLessThanOrEqual(RUNNER_TOOL_RESULT_MAX_BYTES);
      expect(context.activeTask.description).toBe(activeDescription);
      expect(new Set(context.childTasks.map(task => task.id))).toEqual(new Set(ids));
      expect(context.childTasks.every(task => task.descriptionTruncated === true && !task.description.includes("�"))).toBe(true);
      expect(context.delegationGuidance).toContain("get_task");
      const first = await authority.execute({ tool: "get_task_context", callId: "full-child-context", arguments: { view: "full" } }) as { jsonText: string; contextDigest: string; nextOffset: number | null };
      expect(first.jsonText).toBeTypeOf("string");
      let text = first.jsonText;
      let offset = first.nextOffset;
      while (offset !== null) {
        const page = await authority.execute({ tool: "get_task_context", callId: `full-child-${offset}`,
          arguments: { view: "full", offset, contextDigest: first.contextDigest } }) as typeof first;
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(RUNNER_TOOL_RESULT_MAX_BYTES);
        expect(page.contextDigest).toBe(first.contextDigest);
        text += page.jsonText;
        offset = page.nextOffset;
      }
      const complete = JSON.parse(text);
      expect(complete.childTasks.every((task: { description: string }) => task.description === description)).toBe(true);
      expect(new Set(complete.childTasks.map((task: { id: string }) => task.id))).toEqual(new Set(ids));
      const [saved] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, ids[0]!));
      expect(saved.description).toBe(description);
    } finally {
      await db.delete(issues).where(inArray(issues.id, ids));
      await db.update(issues).set({ description: original.description }).where(eq(issues.id, issueId));
    }
  });

  it.each(["overview", "oversized", "paged", "revoked"] as const)("records only delivered child results for %s context", async view => {
    const ids: string[] = Array.from({ length: 60 }, () => randomUUID());
    const [original] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, issueId));
    await db.insert(issues).values(ids.map((id, index) => ({ id, companyId, parentId: issueId,
      title: `Child result ${index} ${"title ".repeat(400)}`, description: '"saved result" '.repeat(1000), status: "done", assigneeAgentId: agentId })));
    const reads = async () => {
      const events = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, runId),
        eq(heartbeatRunEvents.eventType, CHILD_TASK_READ_EVENT)));
      return new Set(events.flatMap(event => Object.keys((event.payload?.children ?? {}) as object)).filter(id => ids.includes(id)));
    };
    try {
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      if (view === "oversized") {
        await db.update(issues).set({ description: "Full requirements ".repeat(40_000) }).where(eq(issues.id, issueId));
        expect(await authority.execute({ tool: "get_task_context", callId: "failed-context-child-read", arguments: {} }))
          .toMatchObject({ outcome: "failed", code: "paperclip_runner_task_context_too_large" });
        expect(await reads()).toEqual(new Set());
      } else if (view === "overview") {
        const result = await authority.execute({ tool: "get_task_context", callId: "bounded-context-child-read", arguments: {} }) as {
          childTasks: Array<{ id: string }>; childTasksTruncated: boolean;
        };
        expect(result.childTasksTruncated).toBe(true);
        expect(result.childTasks.length).toBeLessThan(ids.length);
        expect(await reads()).toEqual(new Set(result.childTasks.map(child => child.id)));
      } else {
        type Page = { jsonText: string; contextDigest: string; nextOffset: number | null };
        const first = await authority.execute({ tool: "get_task_context", callId: "paged-context-child-read", arguments: { view: "full" } }) as Page;
        expect(first.nextOffset).not.toBeNull();
        expect(await reads()).toEqual(new Set());
        if (view === "revoked") {
          await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, ids[0]!));
          await expect(authority.execute({ tool: "get_task_context", callId: "revoked-context-page",
            arguments: { view: "full", offset: first.nextOffset, contextDigest: first.contextDigest } }))
            .rejects.toThrow("snapshot is no longer accessible");
          expect(await reads()).toEqual(new Set());
          return;
        }
        const skipping = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
        for (let offset: number | null = first.nextOffset! + 1; offset !== null;) {
          const page = await skipping.execute({ tool: "get_task_context", callId: `skip-child-context-${offset}`,
            arguments: { view: "full", offset, contextDigest: first.contextDigest } }) as Page;
          offset = page.nextOffset;
        }
        expect(await reads()).toEqual(new Set());
        const restarted = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
        for (let offset: number | null = first.nextOffset; offset !== null;) {
          const page = await restarted.execute({ tool: "get_task_context", callId: `read-child-context-${offset}`,
            arguments: { view: "full", offset, contextDigest: first.contextDigest } }) as Page;
          offset = page.nextOffset;
          if (offset !== null) expect(await reads()).toEqual(new Set());
        }
        expect(await reads()).toEqual(new Set(ids));
      }
    } finally {
      await db.delete(issues).where(inArray(issues.id, ids));
      await db.update(issues).set({ description: original.description }).where(eq(issues.id, issueId));
    }
  });

  it("pages large task context through the PRP semantic authority", async () => {
    const [original] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, issueId));
    const description = "Approved requirements remain intact. ".repeat(20_000);
    await db.update(issues).set({ description }).where(eq(issues.id, issueId));
    try {
      const authority = new PaperclipRunnerSemanticAuthority(db, { companyId, agentId, issueId, runId });
      const read = async (input: Parameters<PaperclipRunnerSemanticAuthority["dispatch"]>[0]["input"]) => {
        const result = await authority.dispatch({ operationId: "get_task_context", callId: randomUUID(), input,
          correlation: { runId, normalizedSessionId: randomUUID(), turnId: "context", itemId: "context" } });
        expect(result).toMatchObject({ ok: true });
        if (!result.ok) throw new Error("Semantic context read failed");
        return result.value as { code?: string; jsonText: string; nextOffset: number | null; contextDigest: string };
      };
      expect(await read({})).toMatchObject({ code: "paperclip_runner_task_context_too_large" });
      const first = await read({ view: "full" });
      let text = first.jsonText;
      for (let offset = first.nextOffset; offset !== null;) {
        const page = await read({ view: "full", offset, contextDigest: first.contextDigest });
        text += page.jsonText;
        offset = page.nextOffset;
      }
      expect(JSON.parse(text).activeTask.description).toBe(description);
    } finally {
      await db.update(issues).set({ description: original.description }).where(eq(issues.id, issueId));
    }
  });

  it.each(["tool", "semantic"] as const)("checks current access to saved review outcomes in %s context", async kind => {
    const readableId = randomUUID();
    const privateId = randomUUID();
    const channelId = randomUUID();
    const [saved] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    // These former children are outside the current child-task overview.
    await db.insert(channels).values({ id: channelId, companyId, path: `saved-review-${channelId}`, visibility: "open" });
    await db.insert(issues).values([
      { id: readableId, companyId, channelId, title: "Former child with a readable review", status: "done" },
      { id: privateId, companyId, title: "Former child with a private review", status: "done",
        visibility: "private", privacyRootIssueId: privateId },
    ]);
    const review = (childTaskId: string) => ({ id: randomUUID(), kind: "native_completion_review", status: "accepted",
      result: { childTaskId, reviewerAgentId: randomUUID(), reviewerRunId: randomUUID() } });
    const readableReview = review(readableId);
    const privateReview = review(privateId);
    const ownOutcome = { id: randomUUID(), kind: "request_confirmation", status: "accepted", result: { accepted: true } };
    const continuation = { version: 1, companyId, issueId,
      messages: [{ id: "saved-context", body: "Saved task history. ".repeat(4_000) }],
      interactionOutcomes: [readableReview, privateReview, ownOutcome] };
    await db.update(heartbeatRuns).set({ contextSnapshot: { ...saved?.contextSnapshot, executionContinuation: continuation } })
      .where(eq(heartbeatRuns.id, runId));
    type Page = { jsonText: string; contextDigest: string; nextOffset: number | null };
    const tool = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const semantic = new PaperclipRunnerSemanticAuthority(db, { companyId, agentId, issueId, runId });
    const read = async (input: { offset?: number; contextDigest?: string } = {}): Promise<Page> => {
      if (kind === "tool") return await tool.execute({ tool: "get_task_context", callId: randomUUID(),
        arguments: { view: "full", ...input } }) as Page;
      const result = await semantic.dispatch({ operationId: "get_task_context", callId: randomUUID(),
        input: { view: "full", ...input },
        correlation: { runId, normalizedSessionId: randomUUID(), turnId: "saved-review", itemId: "saved-review" } });
      if (!result.ok) throw new Error(JSON.stringify(result));
      if (result.value && typeof result.value === "object" && "outcome" in result.value && result.value.outcome === "failed") {
        expect(result.value).toMatchObject({ code: "paperclip_runner_context_access_revoked", retryable: false });
        throw new Error(String(result.value.message));
      }
      return result.value as Page;
    };
    const full = async () => {
      const first = await read();
      let text = first.jsonText;
      for (let offset = first.nextOffset; offset !== null;) {
        const page = await read({ offset, contextDigest: first.contextDigest });
        text += page.jsonText;
        offset = page.nextOffset;
      }
      return JSON.parse(text);
    };
    try {
      for (const revocation of ["private", "hidden", "channel", "skill_test"] as const) {
        expect((await full()).executionContinuation.interactionOutcomes).toEqual([readableReview, ownOutcome]);
        const beforeRevocation = await read();
        expect(beforeRevocation.nextOffset).not.toBeNull();
        if (revocation === "private") {
          await db.update(issues).set({ visibility: "private", privacyRootIssueId: readableId }).where(eq(issues.id, readableId));
        } else if (revocation === "hidden") {
          await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, readableId));
        } else if (revocation === "channel") {
          await db.update(channels).set({ visibility: "private" }).where(eq(channels.id, channelId));
        } else {
          await db.update(heartbeatRuns).set({ contextSnapshot: { ...saved?.contextSnapshot, executionContinuation: continuation,
            paperclipAgentJwtScope: { kind: "skill_test", issueId } } }).where(eq(heartbeatRuns.id, runId));
        }
        await expect(read({ offset: beforeRevocation.nextOffset!, contextDigest: beforeRevocation.contextDigest }))
          .rejects.toThrow("snapshot is no longer accessible");
        expect((await full()).executionContinuation.interactionOutcomes).toEqual([ownOutcome]);
        await db.update(issues).set({ visibility: "open", privacyRootIssueId: null, hiddenAt: null }).where(eq(issues.id, readableId));
        await db.update(channels).set({ visibility: "open" }).where(eq(channels.id, channelId));
        await db.update(heartbeatRuns).set({ contextSnapshot: { ...saved?.contextSnapshot, executionContinuation: continuation } })
          .where(eq(heartbeatRuns.id, runId));
      }
      const [stored] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(stored.contextSnapshot?.executionContinuation).toEqual(continuation);
    } finally {
      await db.update(heartbeatRuns).set({ contextSnapshot: saved?.contextSnapshot ?? {} }).where(eq(heartbeatRuns.id, runId));
      await db.delete(issues).where(inArray(issues.id, [readableId, privateId]));
      await db.delete(channels).where(eq(channels.id, channelId));
    }
  });

  it("pages the complete saved continuation of the run's own task in the full view", async () => {
    const [saved] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const messages = Array.from({ length: 120 }, (_, index) => ({ id: `m-${index}`, body: `Message ${index} ${"x".repeat(4_000)}`,
      updatedAt: "2026-11-24T00:00:00.000Z", deleted: false }));
    const continuation = { version: 1, companyId, issueId, messages };
    await db.update(heartbeatRuns).set({ contextSnapshot: { ...(saved?.contextSnapshot ?? {}), executionContinuation: continuation } })
      .where(eq(heartbeatRuns.id, runId));
    try {
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      const bounded = await authority.execute({ tool: "get_task_context", callId: "bounded-context", arguments: {} });
      expect(JSON.stringify(bounded)).not.toContain("executionContinuation");
      const first = await authority.execute({ tool: "get_task_context", callId: "full-continuation", arguments: { view: "full" } }) as { jsonText: string; contextDigest: string; nextOffset: number | null };
      // Jumping past the saved progress reaches the end without having read the whole history.
      const skipping = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      for (let offset: number | null = first.nextOffset! + 1; offset !== null;) {
        const page = await skipping.execute({ tool: "get_task_context", callId: `skip-${offset}`,
          arguments: { view: "full", offset, contextDigest: first.contextDigest } }) as typeof first;
        offset = page.nextOffset;
      }
      // Other tests in this file share the run and record their own history reads.
      const continuationReads = async () => (await taskHistoryReadsForRun(db, { companyId, runId }))
        .map((read) => read.commentId).filter((id) => id.startsWith("m-"));
      expect(await continuationReads()).toEqual([]);
      // A restarted controller continues from the progress the first page saved.
      const restarted = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
      let text = first.jsonText;
      let offset = first.nextOffset;
      while (offset !== null) {
        const page = await restarted.execute({ tool: "get_task_context", callId: `full-continuation-${offset}`,
          arguments: { view: "full", offset, contextDigest: first.contextDigest } }) as typeof first;
        text += page.jsonText;
        offset = page.nextOffset;
      }
      expect(JSON.parse(text).executionContinuation).toEqual(continuation);
      // Reading the final page records the recovered messages like get_task_history.
      expect(await continuationReads()).toEqual(expect.arrayContaining(["m-0", "m-119"]));
    } finally {
      await db.update(heartbeatRuns).set({ contextSnapshot: saved?.contextSnapshot ?? {} }).where(eq(heartbeatRuns.id, runId));
    }
  });

  it("advertises context paging to reviewers without adding task or API access", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId,
      codeModeEnabled: true,
      nativeReview: { nativeReviewInteractionId: randomUUID(), nativeReviewDecisionId: randomUUID() } });
    const definitions = authority.definitions();
    expect(definitions.find(tool => tool.name === "get_task_context")).toMatchObject({
      inputSchema: { properties: { view: { enum: ["full"] }, contextDigest: expect.any(Object) } },
    });
    expect(definitions.map(tool => tool.name)).not.toContain("get_task");
    expect(definitions.map(tool => tool.name)).not.toContain("search_tasks");
    expect(definitions.map(tool => tool.name)).not.toContain("call_api");
    expect(definitions.map(tool => tool.name)).not.toContain("run_paperclip_script");
    await expect(
      authority.execute({
        tool: "run_paperclip_script",
        callId: "native-review-script-denied",
        arguments: { code: "return 1;", readOnly: true },
      }),
    ).rejects.toThrow("This review run may only inspect the assigned task and resolve its review.");
  });

  it("advertises API tools by default and preserves direct-chat file tools when disabled", () => {
    const previousEnabled = process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED;
    const previousCompanies =
      process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS;
    const createAuthority = () =>
      new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId,
        issueId,
        runId,
        workspaceRoot: "/tmp/paperclip-runner-tools",
        executionTargetKind: "local",
      });
    const requiredChatFileTools = [
      "list_chat_attachments",
      "reuse_chat_attachment",
      "register_deliverable",
    ];

    try {
      delete process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED;
      delete process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS;
      const defaultNames = createAuthority()
        .definitions()
        .map((tool) => tool.name);
      expect(defaultNames).toEqual(
        expect.arrayContaining(requiredChatFileTools),
      );
      expect(defaultNames).toContain("search_api");
      expect(defaultNames).toContain("call_api");
      expect(defaultNames).toContain("hire_agent");

      process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED = "true";
      process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS = companyId;
      const enabledNames = createAuthority()
        .definitions()
        .map((tool) => tool.name);
      expect(enabledNames).toEqual(
        expect.arrayContaining([
          ...requiredChatFileTools,
          "search_api",
          "call_api",
          "hire_agent",
        ]),
      );
      const hire = createAuthority().definitions().find((tool) => tool.name === "hire_agent")!;
      const hireSchema = hire.inputSchema as { properties: Record<string, unknown> };
      expect(hireSchema.properties).toEqual(expect.objectContaining({ name: expect.any(Object), role: expect.any(Object) }));
      expect(hireSchema.properties).not.toHaveProperty("adapterConfig");
      expect(hireSchema.properties).not.toHaveProperty("env");

      process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED = "false";
      const disabledNames = createAuthority().definitions().map((tool) => tool.name);
      expect(disabledNames).toEqual(expect.arrayContaining(requiredChatFileTools));
      for (const name of ["search_api", "call_api", "hire_agent"]) {
        expect(disabledNames).not.toContain(name);
      }
    } finally {
      if (previousEnabled === undefined) {
        delete process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED;
      } else {
        process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED = previousEnabled;
      }
      if (previousCompanies === undefined) {
        delete process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS;
      } else {
        process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS = previousCompanies;
      }
    }
  });

  it.each(["idle", "pending_approval"])("dispatches hire_agent with fixed caller context and replays its %s receipt", async status => {
    const previousEnabled = process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED;
    const previousCompanies = process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS;
    const previousSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "hire-agent-test-secret";
    process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED = "true";
    process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS = companyId;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ agent: { id: randomUUID(), status }, approval: status === "idle" ? null : { id: randomUUID() } }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId,
        issueId,
        runId,
        apiUrl: "http://runner-test.invalid",
      });
      const call = {
        tool: "hire_agent",
        callId: `hire-agent-receipt-${status}`,
        arguments: {
          name: "QA teammate",
          role: "qa",
          title: "Quality lead",
          capabilities: "Test native workflows",
          instructions: "Use the assigned workspace and report findings.",
        },
      } as const;
      const first = await authority.execute(call);
      expect(first).toMatchObject({ ok: true, status: 201, apiOperationId: "POST /api/companies/{companyId}/agent-hires" });
      if (status === "idle") {
        expect(first).toMatchObject({ hireGuidance: expect.stringContaining("does not need activation") });
      } else {
        expect(first).not.toHaveProperty("hireGuidance");
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, request] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(url)).toBe(`http://runner-test.invalid/api/companies/${companyId}/agent-hires`);
      const body = JSON.parse(String(request.body));
      expect(body).toMatchObject({
        name: "QA teammate",
        role: "qa",
        title: "Quality lead",
        capabilities: "Test native workflows",
        adapterType: "paperclip_runner",
        inheritRuntimeFrom: "caller",
        reportsTo: agentId,
        sourceIssueId: issueId,
        instructionsBundle: { entryFile: "AGENTS.md", files: { "AGENTS.md": "Use the assigned workspace and report findings." } },
      });
      expect(body).not.toHaveProperty("adapterConfig");
      expect(body).not.toHaveProperty("runtimeConfig");
      expect(body).not.toHaveProperty("env");
      await expect(authority.execute(call)).resolves.toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      if (previousEnabled === undefined) delete process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED;
      else process.env.PAPERCLIP_RUNNER_API_TOOLS_ENABLED = previousEnabled;
      if (previousCompanies === undefined) delete process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS;
      else process.env.PAPERCLIP_RUNNER_API_TOOLS_COMPANY_IDS = previousCompanies;
      if (previousSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
      else process.env.PAPERCLIP_AGENT_JWT_SECRET = previousSecret;
    }
  });

  it("dispatches cross-task Markdown documents that pass route validation and persist revisions", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "document-test-secret");
    const taskId = randomUUID();
    await db.insert(issues).values({ id: taskId, companyId, title: "Cross-task document target", status: "todo" });
    const service = documentService(db);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, request) => {
      expect(String(url)).toBe(`http://runner-test.invalid/api/issues/${taskId}/documents/notes`);
      expect(new Headers(request?.headers).get("authorization")).toMatch(/^Bearer /);
      // Use the real route validator and persistence service, so a missing
      // required format or stale base revision cannot be hidden by a spy.
      const body = upsertIssueDocumentSchema.parse(JSON.parse(String(request?.body)));
      const saved = await service.upsertIssueDocument({ issueId: taskId, key: "notes", ...body,
        createdByAgentId: agentId, createdByRunId: runId });
      return new Response(JSON.stringify(saved.document), { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId,
        apiToolsEnabled: true, apiUrl: "http://runner-test.invalid" });
      const first = { tool: "write_task_document", callId: "cross-task-document-create", arguments: {
        taskId, key: "notes", title: "Notes", body: "# First revision", baseRevisionId: null,
      } };
      expect(await authority.execute(first)).toMatchObject({ ok: true, status: 200 });
      const saved = await service.getIssueDocumentByKey(taskId, "notes");
      expect(saved).toMatchObject({ format: "markdown", body: "# First revision" });
      expect(await authority.execute({ ...first, callId: "cross-task-document-update", arguments: {
        ...first.arguments, body: "# Second revision", baseRevisionId: saved!.latestRevisionId,
      } })).toMatchObject({ ok: true, status: 200 });
      expect(await service.getIssueDocumentByKey(taskId, "notes")).toMatchObject({ body: "# Second revision" });
      expect(await service.listIssueDocumentRevisions(taskId, "notes")).toHaveLength(2);
      const tooLong = await authority.execute({ ...first, callId: "cross-task-document-long-title", arguments: {
        ...first.arguments, title: "x".repeat(201),
      } });
      expect(tooLong).toMatchObject({ outcome: "failed", code: "runner_bridge_invalid_arguments" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      fetchMock.mockRestore();
      const saved = await service.getIssueDocumentByKey(taskId, "notes");
      if (saved) await db.delete(documents).where(eq(documents.id, saved.id));
      await db.delete(issues).where(eq(issues.id, taskId));
    }
  });

  it("advertises structured human input in ask mode", () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      workMode: "ask",
    });
    expect(authority.definitions().map((tool) => tool.name)).toContain(
      "request_human_input",
    );
    expect(authority.definitions().map((tool) => tool.name)).not.toContain(
      "create_task",
    );
    expect(authority.definitions().map((tool) => tool.name)).not.toContain(
      "set_dependencies",
    );
  });

  it.each(["standard", "ask"] as const)(
    "advertises real task-bound questions and provider-dependent controls in %s mode",
    (workMode) => {
      const original = CAPABILITY_SEMANTIC_TOOL_CATALOG.find(
        (tool) => tool.operationId === "request_human_input",
      )!;
      const originalSnapshot = structuredClone(original);
      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId,
        issueId,
        runId,
        workMode,
      });
      const advertised = JSON.parse(
        JSON.stringify(authority.definitions()),
      ).find((tool: { name: string }) => tool.name === "request_human_input");
      expect(advertised.description).toContain(
        "current Paperclip task bound to this run",
      );
      expect(advertised.description).toContain(
        "one complete payload.questionSet",
      );
      expect(advertised.description).toContain(
        "Paperclip renders it and authenticates the response",
      );
      expect(advertised.description).toContain(
        "Preserve existing review gates",
      );
      expect(advertised.description).not.toContain("mock");
      expect(advertised.description).not.toContain("questionSpec");
      expect(advertised.inputSchema).toEqual(
        withInteractiveDecisionViewRequestHumanInput(original, true).inputSchema,
      );
      expect(advertised.inputSchema.properties).toHaveProperty("payload");
      expect(advertised.inputSchema.properties).not.toHaveProperty(
        "questionSpec",
      );
      expect(original).toEqual(originalSnapshot);
    },
  );

  it.each(["choice", "text", "mixed"] as const)("executes the advertised %s question once on the bound reviewed task", async (answerMode) => {
    const binding = {
      companyId: randomUUID(),
      agentId: randomUUID(),
      issueId: randomUUID(),
      runId: randomUUID(),
    };
    await db.insert(companies).values({
      id: binding.companyId,
      name: "Question invocation",
      issuePrefix: answerMode === "choice" ? "RQA" : answerMode === "text" ? "RQT" : "RQM",
    });
    await db.insert(agents).values({
      id: binding.agentId,
      companyId: binding.companyId,
      name: "Question agent",
      adapterType: "paperclip_runner",
      status: "active",
    });
    await db.insert(issues).values({
      id: binding.issueId,
      companyId: binding.companyId,
      title: "Question on reviewed task",
      status: "in_review",
      workMode: "standard",
      reviewPolicy: "human_only",
      assigneeAgentId: binding.agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: binding.runId,
      companyId: binding.companyId,
      agentId: binding.agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: binding.issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: binding.issueId },
    });
    await db
      .update(issues)
      .set({ executionRunId: binding.runId })
      .where(eq(issues.id, binding.issueId));
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const advertised = authority
      .definitions()
      .find((tool) => tool.name === "request_human_input")!;
    expect(advertised.description).toContain("payload.questionSet");
    const questions = [
      {
        id: "color",
        prompt: "Choose one color",
        selectionMode: "single",
        required: true,
        options: [
          { id: "amber", label: "Amber" },
          { id: "cobalt", label: "Cobalt" },
        ],
      },
    ];
    const payloadDescription = (advertised.inputSchema as {
      properties: { payload: { description: string } };
    }).properties.payload.description;
    expect(payloadDescription).toContain("at least two meaningful options");
    expect(payloadDescription).toContain("questionSet");
    expect(payloadDescription).not.toContain("use exactly");
    const payload = answerMode === "choice"
      ? { version: 1, questions }
      : {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              { id: "goal", prompt: "What should we accomplish?", answerMode: "text", required: true },
              ...(answerMode === "mixed" ? [{ id: "color", prompt: "Choose one color", answerMode: "single_select", required: true, options: questions[0].options }] : []),
            ],
          },
        };
    const call = {
      tool: "request_human_input",
      callId: "advertised-question",
      arguments: {
        idempotencyKey: "advertised-question",
        interactionKind: "questions",
        title: "Choose one color",
        prompt: "Choose one color",
        continuationPolicy: "wake_assignee",
        payload,
      },
    };
    const first = await authority.execute(call);
    expect(first).toMatchObject({
      disposition: "applied",
      interaction: {
        companyId: binding.companyId,
        issueId: binding.issueId,
        sourceRunId: binding.runId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        payload,
      },
    });
    await expect(
      authority.execute({ ...call, callId: "advertised-question-replay" }),
    ).resolves.toEqual(first);
    const rows = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, binding.issueId));
    expect(rows).toHaveLength(1);
    expect((rows[0].payload as { questions: { id: string }[] }).questions.map((question) => question.id))
      .toEqual(answerMode === "choice" ? ["color"] : answerMode === "text" ? ["goal"] : ["goal", "color"]);
    const [task] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, binding.issueId));
    expect(task).toMatchObject({
      status: "in_review",
      reviewPolicy: "human_only",
      assigneeAgentId: binding.agentId,
      executionRunId: binding.runId,
    });
    const entries = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, binding.issueId));
    expect(
      entries.filter(
        (entry) => entry.action === "issue.thread_interaction_created",
      ),
    ).toHaveLength(1);
  });

  it("keeps the description of a question card wherever the agent sends it", async () => {
    const binding = { companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId: randomUUID() };
    await db.insert(companies).values({ id: binding.companyId, name: "Card text", issuePrefix: "QCD" });
    await db.insert(agents).values({ id: binding.agentId, companyId: binding.companyId, name: "Lead", role: "ceo", adapterType: "paperclip_runner", status: "active" });
    await db.insert(issues).values({ id: binding.issueId, companyId: binding.companyId, title: "Hire Morgan", status: "in_progress", assigneeAgentId: binding.agentId });
    await db.insert(heartbeatRuns).values({ id: binding.runId, companyId: binding.companyId, agentId: binding.agentId, status: "running",
      runtimeMode: "native", nativeIssueId: binding.issueId, invocationSource: "assignment", contextSnapshot: { issueId: binding.issueId } });
    await db.update(issues).set({ executionRunId: binding.runId }).where(eq(issues.id, binding.issueId));
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const prompt = "I can't hire Morgan because hiring is turned off for me.";
    const description = "Use the [hire form](/COM/agents/new).";
    const options = [{ id: "enable", label: "Turn on hiring" }, { id: "self", label: "I'll hire Morgan" }];
    const flat = { questions: [{ id: "proceed", prompt: "How should we proceed?", required: true, selectionMode: "single", options }] };
    const questionSet = { schema: "paperclip.question_set.v1", questions: [
      { id: "proceed", prompt: "How should we proceed?", required: true, answerMode: "single_select", options },
    ] };
    const ask = async (key: string, payload: Record<string, unknown>) => (await authority.execute({
      tool: "request_human_input", callId: randomUUID(), arguments: { idempotencyKey: key, interactionKind: "questions",
        title: "Hire Morgan", prompt, continuationPolicy: "wake_assignee", payload },
    }) as { interaction: { id: string; summary: string; payload: { questionSet?: { description?: string } } } }).interaction;

    const card = await ask("flat", { ...flat, description });
    expect(card.summary).toBe(`${prompt}\n\n${description}`);
    expect((await ask("flat", { ...flat, description })).id).toBe(card.id);
    expect((await ask("flat-repeat", { ...flat, description: prompt })).summary).toBe(prompt);
    const inSet = await ask("set", { questionSet, description });
    expect(inSet).toMatchObject({ summary: prompt, payload: { questionSet: { description } } });
    expect((await ask("set-both", { questionSet: { ...questionSet, description: "Hiring needs a person." }, description })).payload.questionSet?.description)
      .toBe(`Hiring needs a person.\n\n${description}`);
    expect((await ask("set-same", { questionSet: { ...questionSet, description }, description })).payload.questionSet?.description).toBe(description);
    await expect(ask("too-long", { ...flat, description: "d".repeat(1000) })).rejects.toThrow(/questionSet\.description/);
  });

  it("does not project a foreign-company task through approval context", async () => {
    const foreignCompanyId = "00000000-0000-4000-8000-000000000211";
    const foreignIssueId = "00000000-0000-4000-8000-000000000212";
    const approvalId = "00000000-0000-4000-8000-000000000213";
    await db.insert(companies).values({
      id: foreignCompanyId,
      name: "Foreign approval company",
      issuePrefix: "FAC",
      issueCounter: 1,
    });
    await db.insert(issues).values({
      id: foreignIssueId,
      companyId: foreignCompanyId,
      issueNumber: 1,
      identifier: "FAC-1",
      title: "Must not cross the approval boundary",
      status: "todo",
    });
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "runner_review",
      status: "pending",
      payload: {},
    });
    // The schema deliberately stores companyId independently on the link. A
    // corrupt or historical cross-tenant link must still fail closed at read.
    await db.insert(issueApprovals).values({
      companyId,
      approvalId,
      issueId: foreignIssueId,
      linkedByAgentId: agentId,
    });

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    await expect(
      authority.execute({
        tool: "get_approval_context",
        callId: "foreign-approval-context",
        arguments: { approvalId },
      }),
    ).resolves.toMatchObject({ approval: { id: approvalId }, tasks: [] });
  });

  it("rejects Dot artifact publication from instance state before reading a file", async () => {
    const [actor] = await db.select().from(agents).where(eq(agents.id, agentId));
    await db.update(agents).set({ adapterConfig: { ...actor.adapterConfig, dotWorkspaceAccess: true } }).where(eq(agents.id, agentId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId,
      dotRuntime: true, workspaceBridge: true, workspaceRoot: "/tmp/fixture-workspace" });
    try {
      for (const contentRef of [".paperclip/.env", "nested/.PaPeRcLiP/config.json"]) {
        await expect(authority.execute({ tool: "register_deliverable", callId: contentRef, arguments: {
          idempotencyKey: contentRef, filename: "config.txt", title: "Config", contentType: "text/plain",
          byteSize: 10, sha256: "0".repeat(64), contentRef,
        } })).rejects.toThrow("runner_workspace_instance_state_denied");
      }
    } finally {
      await db.update(agents).set({ adapterConfig: actor.adapterConfig }).where(eq(agents.id, agentId));
    }
  });

  it("moves assigned tools on demand when the run's reserved attachment bytes leave no room for them", async () => {
    const listToolsForNamedGateway = vi.fn().mockResolvedValue(Array.from({ length: 40 }, (_, i) => ({
      name: `app.lookup_${i}`, displayName: `Lookup ${i}`, description: "Read a fixture",
      parametersSchema: { type: "object", properties: { query: { type: "string", description: "Lookup field documentation. ".repeat(80) } } }, risk: "read",
    })));
    const assignedMcpTools = await createAssignedMcpTools({
      gateway: { listToolsForNamedGateway } as unknown as ToolGatewayService,
      gatewayPublicId: "fixture", bearerToken: "fixture-token",
    });
    const binding = { companyId, agentId, issueId, runId, assignedMcpTools };
    const direct = new PaperclipRunnerToolAuthority(db, binding).definitions().map(tool => String(tool.name));
    expect(direct.filter(name => name.includes("lookup"))).toHaveLength(40);
    const reserved = new PaperclipRunnerToolAuthority(db, { ...binding, runAttachReservedBytes: 340 * 1024 })
      .definitions().map(tool => String(tool.name));
    expect(reserved.filter(name => name.includes("lookup"))).toEqual([]);
    expect(reserved).toEqual(expect.arrayContaining(["paperclip_search_assigned_tools", "paperclip_call_assigned_tool"]));
  });

  it("fits large assigned catalogs alongside workspace and completion tools without dropping task tools", async () => {
    const listToolsForNamedGateway = vi.fn().mockResolvedValue(Array.from({ length: 224 }, (_, i) => ({
      name: `app.action_${i}`, displayName: `Action ${i}`, description: "Read a fixture",
      parametersSchema: { type: "object", properties: {} }, risk: "read",
    })));
    const assignedMcpTools = await createAssignedMcpTools({
      gateway: { listToolsForNamedGateway } as unknown as ToolGatewayService,
      gatewayPublicId: "fixture", bearerToken: "fixture-token",
    });
    const binding = { companyId, agentId, issueId, runId, workspaceRoot: "/tmp/fixture-workspace" };
    const baseline = new PaperclipRunnerToolAuthority(db, binding).definitions();
    expect(runnerCodexDynamicToolsFit([...baseline, ...assignedMcpTools.definitions()])).toBe(false);
    const authority = new PaperclipRunnerToolAuthority(db, { ...binding, assignedMcpTools });
    const tools = authority.definitions();
    expect(runnerCodexDynamicToolsFit(tools)).toBe(true);
    expect(tools).toEqual(expect.arrayContaining(baseline));
    expect(tools.filter(tool => String(tool.name).startsWith("app_"))).toEqual([]);
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      "paperclip_search_assigned_tools", "paperclip_call_assigned_tool", "register_deliverable",
    ]));
    const call = { tool: "paperclip_search_assigned_tools", callId: "discover", arguments: { query: "Action 223" } };
    await expect(authority.execute(call)).resolves.toMatchObject({ tools: [expect.objectContaining({ description: "Action 223: Read a fixture" })] });
    listToolsForNamedGateway.mockClear();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    try {
      await expect(authority.execute(call)).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
      expect(listToolsForNamedGateway).not.toHaveBeenCalled();
    } finally {
      await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    }
  });

  it("relays assigned MCP calls only while the native run still owns its task", async () => {
    const tool = { name: "app_mem0_recall", description: "Recall memory", inputSchema: { type: "object" } };
    const execute = vi.fn().mockResolvedValue({ content: "synthetic memory" });
    const close = vi.fn();
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId, runId,
      assignedMcpTools: { definitions: () => [tool], has: (name) => name === tool.name, execute, close },
    });
    expect(authority.definitions()).toContainEqual(tool);
    const call = { tool: tool.name, callId: "assigned-mcp", arguments: { query: "compass" } };
    await expect(authority.execute(call)).resolves.toEqual({ content: "synthetic memory" });
    expect(execute).toHaveBeenCalledWith(call, "standard");
    await db.update(issues).set({ workMode: "ask" }).where(eq(issues.id, issueId));
    try {
      await authority.execute(call);
      expect(execute).toHaveBeenLastCalledWith(call, "ask");
    } finally {
      await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, issueId));
    }
    execute.mockClear();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    try {
      await expect(authority.execute(call)).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    }
    expect(close).not.toHaveBeenCalled();
    authority.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not advertise delegation tools during pre-acceptance planning", () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      workMode: "planning",
    });
    expect(authority.definitions().map((tool) => tool.name)).not.toContain(
      "create_task",
    );
    expect(authority.definitions().map((tool) => tool.name)).not.toContain(
      "set_dependencies",
    );
  });

  it("writes progress through the real issue service and replays idempotently", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    const call = {
      tool: "report_progress",
      callId: "progress",
      arguments: { body: "Runner progress", idempotencyKey: "progress-1" },
    };
    const first = await authority.execute(call);
    const replay = await authority.execute({
      ...call,
      callId: "progress-replay",
    });
    expect(replay).toEqual(first);
    expect(
      await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId)),
    ).toHaveLength(1);
    const progressActivity = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.comment_added")));
    expect(progressActivity).toHaveLength(1);
    expect(progressActivity[0]).toMatchObject({
      action: "issue.comment_added",
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId,
      entityType: "issue",
      entityId: issueId,
      details: expect.objectContaining({
        bodySnippet: "Runner progress",
        identifier: "RNT-1",
        issueTitle: "Exercise real runner tools",
        source: "paperclip_runner_protocol",
      }),
    });
    await expect(
      authority.execute({
        ...call,
        arguments: { body: "Changed", idempotencyKey: "progress-1" },
      }),
    ).rejects.toThrow("paperclip_runner_tool_idempotency_conflict");
  });

  it("syncs external_objects mentions on report_progress comments so already-resolved PR status attaches immediately", async () => {
    const prUrl = "https://github.com/paperclipai/paperclip/pull/27099";
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    const res = await authority.execute({
      tool: "report_progress",
      callId: "progress-pr-mention",
      arguments: {
        body: `Merged ${prUrl}`,
        idempotencyKey: `progress-pr-${randomUUID()}`,
      },
    }) as { commentId: string };
    const mentions = await db
      .select({
        sourceRecordId: externalObjectMentions.sourceRecordId,
        sourceKind: externalObjectMentions.sourceKind,
        externalId: externalObjects.externalId,
      })
      .from(externalObjectMentions)
      .innerJoin(externalObjects, eq(externalObjectMentions.objectId, externalObjects.id))
      .where(and(
        eq(externalObjectMentions.companyId, companyId),
        eq(externalObjectMentions.sourceIssueId, issueId),
        eq(externalObjectMentions.sourceRecordId, res.commentId),
      ));
    expect(mentions).toEqual([
      expect.objectContaining({
        sourceKind: "comment",
        sourceRecordId: res.commentId,
        externalId: "paperclipai/paperclip#pull/27099",
      }),
    ]);
  });

  it("creates checkbox interactions through the real interaction service", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    const call = {
      tool: "request_human_input",
      callId: "ask-checkbox",
      arguments: {
        idempotencyKey: "favorite-animals",
        interactionKind: "checkbox",
        title: "Favorite zoo animals",
        prompt: "Which zoo animals are your favorites?",
        continuationPolicy: "wake_assignee",
        payload: {
          options: [
            { id: "giraffes", label: "Giraffes" },
            { id: "lions", label: "Lions" },
          ],
        },
      },
    };
    const first = await authority.execute(call);
    await expect(
      authority.execute({ ...call, callId: "ask-checkbox-replay" }),
    ).resolves.toEqual(first);
    expect(first).toMatchObject({
      interaction: { kind: "request_checkbox_confirmation", status: "pending" },
    });
    expect(
      await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, issueId)),
    ).toHaveLength(1);
    expect(
      (
        await db
          .select()
          .from(activityLog)
          .where(eq(activityLog.entityId, issueId))
      ).filter((entry) => entry.action === "issue.thread_interaction_created"),
    ).toHaveLength(1);
    await expect(
      authority.execute({
        ...call,
        callId: "ask-checkbox-conflict",
        arguments: {
          ...call.arguments,
          prompt: "Use the same key for a different prompt.",
        },
      }),
    ).rejects.toThrow("paperclip_runner_tool_idempotency_conflict");
  });

  it("writes a real revisioned document and replays the mutation receipt", async () => {
    const body = credentialDocumentBody;
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    const call = {
      tool: "write_document",
      callId: "write-plan",
      arguments: {
        idempotencyKey: "write-plan-1",
        key: "plan",
        title: "Execution plan",
        body,
        // Provider bridges may serialize nullable string inputs as the literal
        // "null". The protocol boundary treats that as document creation.
        baseRevisionId: "null",
        changeSummary: "Initial plan",
      },
    };
    const first = await authority.execute(call);
    const replay = await authority.execute({
      ...call,
      callId: "write-plan-replay",
    });
    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      disposition: "applied",
      created: true,
      document: { key: "plan", body },
      documentHref: "/RNT/issues/RNT-1#document-plan",
    });
    expect(
      await db
        .select()
        .from(documents)
        .where(eq(documents.companyId, companyId)),
    ).toHaveLength(1);
    expect(await documentService(db).getIssueDocumentByKey(issueId, "plan"))
      .toMatchObject({ body: credentialDocumentBody });
    const documentActivity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(
      documentActivity.filter(
        (entry) => entry.action === "issue.document_created",
      ),
    ).toEqual([
      expect.objectContaining({
        actorType: "agent",
        actorId: agentId,
        agentId,
        runId,
        entityType: "issue",
        details: expect.objectContaining({
          key: "plan",
          source: "paperclip_runner_protocol",
        }),
      }),
    ]);
    await expect(
      authority.execute({
        ...call,
        arguments: { ...call.arguments, body: "Conflicting retry." },
      }),
    ).rejects.toThrow("paperclip_runner_tool_idempotency_conflict");
  });

  it("honors the revision limit and returns a read too large to journal as a small named tool error", async () => {
    // A Sentry case document accumulates many large revisions. Its full
    // history once exceeded the PRP command bound, so the run disconnected
    // and restart recovery reran the same read and failed the run.
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    let baseRevisionId: string | null = null;
    for (let revision = 1; revision <= 5; revision += 1) {
      const written = await authority.execute({ tool: "write_document", callId: `history-${revision}`, arguments: {
        idempotencyKey: `history-${revision}`, key: "large-history", title: "Case", baseRevisionId,
        body: `Revision ${revision}\n${"evidence ".repeat(18_000)}`, changeSummary: `Revision ${revision}`,
      } }) as { document: { latestRevisionId: string } };
      baseRevisionId = written.document.latestRevisionId;
    }

    const latest = await authority.execute({ tool: "list_document_revisions", callId: "latest-revision",
      arguments: { key: "large-history", limit: 1 } }) as { revisions: Array<{ revisionNumber: number }> };
    expect(latest.revisions.map(revision => revision.revisionNumber)).toEqual([5]);
    const recent = await authority.execute({ tool: "list_document_revisions", callId: "recent-revisions",
      arguments: { key: "large-history", limit: 2 } }) as { revisions: Array<{ revisionNumber: number }> };
    expect(recent.revisions.map(revision => revision.revisionNumber)).toEqual([5, 4]);

    const oversized = { tool: "list_document_revisions", callId: "whole-history", arguments: { key: "large-history" } };
    await expect(authority.execute(oversized)).rejects.toThrow(/^paperclip_runner_read_result_too_large: The list_document_revisions result is \d+ bytes/);
    const recovered = await authority.recover(oversized);
    expect(recovered).toMatchObject({ isError: true, result: { success: false,
      contentItems: [{ type: "inputText", text: expect.stringContaining("paperclip_runner_read_result_too_large") }] } });
    expect(Buffer.byteLength(JSON.stringify(recovered))).toBeLessThan(1_000);
  });

  it("settles a write_document a restart orphaned from its transactional receipt, applying it at most once", async () => {
    // A restart can cut a write_document callback after the runner journaled
    // its input but before any result was saved. The revision and its receipt
    // commit in one transaction, so recovery can prove which side it is on.
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const notApplied = {
      tool: "write_document",
      callId: "orphaned-write-not-applied",
      arguments: { idempotencyKey: "orphaned-write-not-applied", key: "orphan-brief", title: "Brief",
        body: "Recovered once.", baseRevisionId: null, changeSummary: "Initial brief" },
    };
    // No receipt: the write provably never applied. Recovery applies it once.
    const recovered = await authority.recover(notApplied);
    expect(recovered).toMatchObject({ result: { disposition: "applied", created: true, document: { key: "orphan-brief" } } });
    expect(recovered?.isError).not.toBe(true);
    const applied = await documentService(db).getIssueDocumentByKey(issueId, "orphan-brief");
    expect(applied).toMatchObject({ body: "Recovered once.", latestRevisionNumber: 1 });
    // A second recovery, and the original callback arriving late, both replay
    // the receipt instead of writing again.
    expect(await authority.recover(notApplied)).toEqual(recovered);
    expect(await authority.execute(notApplied)).toEqual(recovered!.result);
    expect(await documentService(db).getIssueDocumentByKey(issueId, "orphan-brief"))
      .toMatchObject({ latestRevisionNumber: 1 });

    // Receipt present: the write applied before the restart. Recovery returns
    // the saved result and writes nothing.
    const update = {
      tool: "write_document",
      callId: "orphaned-write-applied",
      arguments: { idempotencyKey: "orphaned-write-applied", key: "orphan-brief", title: "Brief",
        body: "Second revision.", baseRevisionId: applied!.latestRevisionId, changeSummary: "Update" },
    };
    const original = await authority.execute(update);
    expect(await authority.recover(update)).toEqual({ result: original });
    expect(await documentService(db).getIssueDocumentByKey(issueId, "orphan-brief"))
      .toMatchObject({ body: "Second revision.", latestRevisionNumber: 2 });

    // A write whose base moved on cannot apply. Recovery reports the definite
    // conflict as a tool error and changes nothing.
    const stale = {
      tool: "write_document",
      callId: "orphaned-write-stale",
      arguments: { idempotencyKey: "orphaned-write-stale", key: "orphan-brief", title: "Brief",
        body: "Stale.", baseRevisionId: applied!.latestRevisionId, changeSummary: "Stale" },
    };
    // A task switched to ask mode refuses a write that never applied, while
    // a write that did apply still replays its receipt.
    await db.update(issues).set({ workMode: "ask" }).where(eq(issues.id, issueId));
    try {
      const askMode = await authority.recover({ ...notApplied, callId: "orphaned-write-ask",
        arguments: { ...notApplied.arguments, idempotencyKey: "orphaned-write-ask", key: "orphan-ask" } });
      expect(JSON.stringify(askMode)).toContain("paperclip_runner_tool_mode_denied");
      expect(askMode).toMatchObject({ isError: true });
      expect(await documentService(db).getIssueDocumentByKey(issueId, "orphan-ask")).toBeNull();
      expect(await authority.recover(update)).toEqual({ result: original });
    } finally {
      await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, issueId));
    }

    const conflict = await authority.recover(stale);
    expect(conflict).toMatchObject({ isError: true, result: { success: false } });
    expect(JSON.stringify(conflict)).toContain("Document was updated by someone else");
    expect(await documentService(db).getIssueDocumentByKey(issueId, "orphan-brief"))
      .toMatchObject({ body: "Second revision.", latestRevisionNumber: 2 });
  });

  it("returns the exact accepted plan revision in task context", async () => {
    const plan = await documentService(db).getIssueDocumentByKey(
      issueId,
      "plan",
    );
    expect(plan).not.toBeNull();
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    const requested = await authority.execute({
      tool: "request_human_input",
      callId: "approve-plan",
      arguments: {
        idempotencyKey: `confirmation:${issueId}:plan:${plan!.latestRevisionId}`,
        interactionKind: "confirmation",
        title: "Approve the plan",
        prompt: "Approve this exact plan revision?",
        payload: {
          target: {
            type: "issue_document",
            issueId,
            documentId: plan!.id,
            key: "plan",
            revisionId: plan!.latestRevisionId,
            revisionNumber: plan!.latestRevisionNumber,
          },
        },
        targetRevisionId: plan!.latestRevisionId,
        continuationPolicy: "wake_assignee_on_accept",
      },
    });
    expect(requested).toMatchObject({
      interaction: {
        kind: "request_confirmation",
        status: "pending",
        payload: {
          target: {
            type: "issue_document",
            issueId,
            key: "plan",
            revisionId: plan!.latestRevisionId,
          },
        },
      },
    });
    await db
      .update(issueThreadInteractions)
      .set({
        status: "accepted",
        resolvedByUserId: "test-user",
        resolvedAt: new Date(),
        result: { outcome: "accepted" } as never,
      })
      .where(
        eq(
          issueThreadInteractions.id,
          (requested as { interaction: { id: string } }).interaction.id,
        ),
      );
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId,
          workspaceRefreshReason: "accepted_plan_confirmation",
          planReviewInteraction: {
            acceptedTargetRevision: {
              issueId,
              documentId: plan!.id,
              key: "plan",
              revisionId: plan!.latestRevisionId,
              revisionNumber: plan!.latestRevisionNumber,
            },
          },
        },
      })
      .where(eq(heartbeatRuns.id, runId));

    await expect(
      authority.execute({
        tool: "get_task_context",
        callId: "accepted-context",
        arguments: {},
      }),
    ).resolves.toMatchObject({
      acceptedPlan: {
        documentId: plan!.id,
        revisionId: plan!.latestRevisionId,
        revisionNumber: plan!.latestRevisionNumber,
        markdown: credentialDocumentBody,
      },
    });
  });

  it("places create_task beside a child task, except for watchdog-scoped runs", async () => {
    const rootId = randomUUID();
    await db.insert(issues).values({ id: rootId, companyId, title: "Depth root", status: "todo", workMode: "standard" });
    async function childRun(watchdog: boolean, watchdogStatus = "active") {
      const childId = randomUUID();
      const childRunId = randomUUID();
      await db.insert(issues).values({
        id: childId, companyId, parentId: rootId, title: `Depth child ${watchdog ? "watchdog" : "ordinary"}`,
        status: "in_progress", workMode: "standard", assigneeAgentId: agentId,
      });
      await db.insert(heartbeatRuns).values({
        id: childRunId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: childId,
        invocationSource: "assignment", triggerDetail: "system",
        contextSnapshot: watchdog ? { issueId: childId, taskWatchdog: { watchedIssueId: childId } } : { issueId: childId },
      });
      await db.update(issues).set({ executionRunId: childRunId }).where(eq(issues.id, childId));
      if (watchdog) await db.insert(issueWatchdogs).values({ companyId, issueId: childId, watchdogAgentId: agentId, status: watchdogStatus });
      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId: childId, runId: childRunId, workMode: "standard" });
      const created = await authority.execute({
        tool: "create_task",
        callId: `depth-${childId}`,
        arguments: { idempotencyKey: `depth-${childId}`, title: "Follow-up from the child", status: "backlog" },
      }) as { task: { id: string; parentId: string | null } };
      const [row] = await db.select({ originIssueId: issues.originIssueId }).from(issues).where(eq(issues.id, created.task.id));
      return { childId, parentId: created.task.parentId, originIssueId: row?.originIssueId };
    }

    const ordinary = await childRun(false);
    expect(ordinary).toMatchObject({ parentId: rootId, originIssueId: ordinary.childId });
    const watchdog = await childRun(true);
    expect(watchdog).toMatchObject({ parentId: watchdog.childId, originIssueId: watchdog.childId });
    // A disabled watchdog no longer earns the exception.
    const disabled = await childRun(true, "disabled");
    expect(disabled).toMatchObject({ parentId: rootId, originIssueId: disabled.childId });
    // An active watchdog may not name a parent outside its watched subtree.
    const outsideId = randomUUID();
    await db.insert(issues).values({ id: outsideId, companyId, title: "Outside the watched subtree", status: "todo", workMode: "standard" });
    const [watchdogRun] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.nativeIssueId, watchdog.childId));
    const scoped = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId: watchdog.childId, runId: watchdogRun!.id, workMode: "standard" });
    await expect(scoped.execute({
      tool: "create_task", callId: "watchdog-outside",
      arguments: { idempotencyKey: "watchdog-outside", title: "Elsewhere", status: "backlog", parentTaskId: outsideId },
    })).rejects.toThrow(/watched issue subtree/);
  });

  it("authorizes the placed parent: a hidden root rejects a named child parent and makes the default standalone", async () => {
    const hiddenRootId = randomUUID();
    const openChildId = randomUUID();
    const projectId = randomUUID();
    const featureWorkspaceId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Depth workspace project" });
    await db.insert(projectWorkspaces).values([
      { companyId, projectId, name: "Default checkout", isPrimary: true },
      { id: featureWorkspaceId, companyId, projectId, name: "Feature checkout" },
    ]);
    await db.insert(issues).values({
      id: hiddenRootId, companyId, title: "Private root", status: "todo", workMode: "standard",
      visibility: "private", privacyRootIssueId: hiddenRootId, responsibleUserId: "someone-else",
    });
    await db.insert(issues).values({
      id: openChildId, companyId, parentId: hiddenRootId, title: "Open child", status: "in_progress",
      workMode: "standard", assigneeAgentId: agentId, projectId, projectWorkspaceId: featureWorkspaceId,
    });
    const named = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, workMode: "standard" });
    await expect(named.execute({
      tool: "create_task", callId: "hidden-root-named",
      arguments: { idempotencyKey: "hidden-root-named", title: "Under the open child", status: "backlog", parentTaskId: openChildId },
    })).rejects.toThrow();

    const childRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: childRunId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: openChildId,
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId: openChildId },
    });
    await db.update(issues).set({ executionRunId: childRunId }).where(eq(issues.id, openChildId));
    const fromChild = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId: openChildId, runId: childRunId, workMode: "standard" });
    const created = await fromChild.execute({
      tool: "create_task", callId: "hidden-root-default",
      arguments: { idempotencyKey: "hidden-root-default", title: "Default follow-up", status: "backlog" },
    }) as { task: { id: string; parentId: string | null } };
    expect(created.task.parentId).toBeNull();
    const [row] = await db.select({ originIssueId: issues.originIssueId, projectWorkspaceId: issues.projectWorkspaceId })
      .from(issues).where(eq(issues.id, created.task.id));
    expect(row?.originIssueId).toBe(openChildId);
    // Dropping the structural parent keeps the requester's workspace.
    expect(row?.projectWorkspaceId).toBe(featureWorkspaceId);
  });

  it("lets a conversation create a top-level task and subtasks with parentTaskId", async () => {
    const conversationId = randomUUID();
    const conversationRunId = randomUUID();
    await db.insert(issues).values({
      id: conversationId, companyId, title: "Chat with runner agent", status: "in_progress", workMode: "standard",
      assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: "chat-user", conversationState: "active",
    });
    await db.insert(heartbeatRuns).values({
      id: conversationRunId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: conversationId,
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId: conversationId },
    });
    await db.update(issues).set({ executionRunId: conversationRunId }).where(eq(issues.id, conversationId));
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId: conversationId, runId: conversationRunId, workMode: "standard",
    });
    const create = async (key: string, args: Record<string, unknown>) => await authority.execute({
      tool: "create_task", callId: key, arguments: { idempotencyKey: key, status: "backlog", ...args },
    }) as { task: { id: string; parentId: string | null } };

    const parent = await create("chat-parent", { title: "Referral launch" });
    expect(parent.task.parentId).toBeNull();
    const subtask = await create("chat-subtask", { title: "Landing page", parentTaskId: parent.task.id });
    expect(subtask.task.parentId).toBe(parent.task.id);
    const [row] = await db.select({ originIssueId: issues.originIssueId }).from(issues).where(eq(issues.id, subtask.task.id));
    // Provenance names the chat whose run created it; the parent is structure.
    expect(row?.originIssueId).toBe(conversationId);

    // A child of a child is placed beside it.
    const deeper = await create("chat-deeper", { title: "Landing copy", parentTaskId: subtask.task.id });
    expect(deeper.task.parentId).toBe(parent.task.id);

    await expect(create("chat-under-conversation", { title: "Under the chat", parentTaskId: conversationId }))
      .rejects.toThrow(/conversation cannot be a parent/i);
  });

  it.each([
    ["the assignee", null],
    ["a completion reviewer", { nativeReviewInteractionId: "7f0b4f3e-2c1d-4a5b-8c6d-0e1f2a3b4c5d", nativeReviewDecisionId: "8a1c5e4f-3d2e-4b6c-9d7e-1f2a3b4c5d6e" }],
  ] as const)("queues one fresh-session continuation outbox for %s stopped by a tool-call loop", async (_who, nativeReview) => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId, agentId, issueId, runId, workMode: "standard", ...(nativeReview ? { nativeReview } : {}),
    });
    const key = `agent_tool_call_loop:${runId}`;
    const loop = new ToolCallLoopError("call_api", 6, 6, ["operationId", "pathParams"], 400, "refused");
    await expect(authority.scheduleToolCallLoopContinuation(loop)).resolves.toBe(true);
    await expect(authority.scheduleToolCallLoopContinuation(loop)).resolves.toBe(true);
    const rows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agentId, status: "queued", runId: null, requestedByActorType: "system", requestedByActorId: "native-status-committer",
      reason: nativeReview ? "native_completion_review" : "issue_continuation_needed",
      payload: {
        issueId, sourceRunId: runId, continuationCause: "agent_tool_call_loop", tool: "call_api", argumentNames: ["operationId", "pathParams"],
        ...(nativeReview ?? {}),
        _paperclipWakeContext: { issueId, forceFreshSession: true, livenessContinuationSourceRunId: runId,
          livenessContinuationReason: "agent_tool_call_loop", livenessContinuationInstruction: TOOL_CALL_LOOP_HINT, ...(nativeReview ?? {}) },
      },
    });
    await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key));
  });

  it("queues no tool-call loop continuation for a run a person stopped, and cancels one queued before the Stop", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, workMode: "standard" });
    const key = `agent_tool_call_loop:${runId}`;
    const loop = new ToolCallLoopError("call_api", 6, 6, ["operationId"], 400, "refused");
    await expect(authority.scheduleToolCallLoopContinuation(loop)).resolves.toBe(true);
    const [before] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const stopped = { ...before!, resultJson: { ...before!.resultJson, cancelledByActorType: "user", cancelledByUserId: "board-user" } };
    await db.update(heartbeatRuns).set({ resultJson: stopped.resultJson }).where(eq(heartbeatRuns.id, runId));
    try {
      await expect(cancelStoppedRunContinuation(db, stopped, key)).resolves.toBe(1);
      expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key)))
        .map(row => row.status)).toEqual(["cancelled"]);
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key));
      await expect(authority.scheduleToolCallLoopContinuation(loop)).resolves.toBe(false);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key))).toHaveLength(0);
    } finally {
      await db.update(heartbeatRuns).set({ resultJson: before!.resultJson }).where(eq(heartbeatRuns.id, runId));
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key));
    }
  });

  it("orders the loop continuation's locks task first, like Stop, so a concurrent Stop wins without a deadlock", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId, workMode: "standard" });
    const key = `agent_tool_call_loop:${runId}`;
    const loop = new ToolCallLoopError("call_api", 6, 6, ["operationId"], 400, "refused");
    const [before] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    let holdingTask!: () => void;
    const taskLocked = new Promise<void>(resolve => { holdingTask = resolve; });
    try {
      const stop = db.transaction(async tx => {
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
        holdingTask();
        await new Promise(resolve => setTimeout(resolve, 300));
        await tx.update(heartbeatRuns).set({ resultJson: { ...before!.resultJson, cancelledByActorType: "user", cancelledByUserId: "board-user" } })
          .where(eq(heartbeatRuns.id, runId));
      });
      await taskLocked;
      const scheduled = authority.scheduleToolCallLoopContinuation(loop);
      await expect(stop).resolves.toBeUndefined();
      await expect(scheduled).resolves.toBe(false);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key))).toHaveLength(0);
    } finally {
      await db.update(heartbeatRuns).set({ resultJson: before!.resultJson }).where(eq(heartbeatRuns.id, runId));
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key));
    }
  });

  it("creates ordinary children, preserves blockers, and deduplicates across runs", async () => {
    const wakes: Array<{ agentId: string; options: Record<string, unknown> }> =
      [];
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      workMode: "standard",
      enqueueWakeup: async (wakeAgentId, options) => {
        wakes.push({ agentId: wakeAgentId, options });
        return null;
      },
    });
    expect(authority.definitions().map((tool) => tool.name)).toContain(
      "create_task",
    );

    const prerequisite = await authority.execute({
      tool: "create_task",
      callId: "create-prerequisite",
      arguments: {
        idempotencyKey: "ordinary-prerequisite",
        title: "Prepare delegated input",
        description:
          "A self-contained prerequisite delegated from the active task.",
      },
    });

    expect(prerequisite).toMatchObject({
      disposition: "applied",
      task: {
        parentId: issueId,
        status: "todo",
        assigneeActorId: agentId,
      },
    });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      agentId,
      options: {
        reason: "issue_assigned",
        payload: { parentIssueId: issueId },
      },
    });
    const prerequisiteId = (prerequisite as { task: { id: string } }).task.id;
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, prerequisiteId)))
      .toEqual(expect.arrayContaining([expect.objectContaining({ action: "issue.created", agentId, runId, companyId })]));
    const dependent = await authority.execute({
      tool: "create_task",
      callId: "create-dependent",
      arguments: {
        idempotencyKey: "ordinary-dependent",
        title: "Use delegated input",
        blockedByTaskIds: [prerequisiteId],
      },
    });
    expect(dependent).toMatchObject({
      disposition: "applied",
      scheduledWakeIds: [],
      task: { parentId: issueId, status: "blocked", assigneeActorId: agentId },
    });
    expect(wakes).toHaveLength(1);
    await expect(
      issueService(db).getRelationSummaries(issueId),
    ).resolves.toMatchObject({
      blockedBy: [],
    });

    await authority.execute({
      tool: "set_dependencies",
      callId: "wait-for-prerequisite",
      arguments: {
        idempotencyKey: "source-waits-for-prerequisite",
        blockedByTaskIds: [prerequisiteId],
      },
    });
    await expect(
      issueService(db).getRelationSummaries(issueId),
    ).resolves.toMatchObject({
      blockedBy: [expect.objectContaining({ id: prerequisiteId })],
    });

    await issueService(db).update(prerequisiteId, {
      status: "done",
      actorAgentId: agentId,
    });
    await expect(
      authority.execute({
        tool: "create_task",
        callId: "create-dependency-ready-child",
        arguments: {
          idempotencyKey: "ordinary-ready-dependent",
          title: "Start after completed delegated input",
          blockedByTaskIds: [prerequisiteId],
        },
      }),
    ).resolves.toMatchObject({
      disposition: "applied",
      task: { parentId: issueId, status: "todo", assigneeActorId: agentId },
      scheduledWakeIds: [expect.any(String)],
    });
    expect(wakes).toHaveLength(2);

    const nextRunId = "00000000-0000-4000-8000-000000000106";
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, runId));
    await db.insert(heartbeatRuns).values({
      id: nextRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "automation",
      triggerDetail: "system",
      contextSnapshot: { issueId },
    });
    await db
      .update(issues)
      .set({ executionRunId: nextRunId })
      .where(eq(issues.id, issueId));
    const retryWakes: Array<unknown> = [];
    const retryAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId: nextRunId,
      workMode: "standard",
      enqueueWakeup: async (_wakeAgentId, options) => {
        retryWakes.push(options);
        return null;
      },
    });
    await expect(
      retryAuthority.execute({
        tool: "create_task",
        callId: "cross-run-retry",
        arguments: {
          idempotencyKey: "ordinary-prerequisite",
          title: "Prepare delegated input",
          description:
            "A self-contained prerequisite delegated from the active task.",
        },
      }),
    ).resolves.toMatchObject({
      disposition: "duplicate",
      task: { id: prerequisiteId },
    });
    await expect(
      retryAuthority.execute({
        tool: "create_task",
        callId: "cross-run-conflicting-retry",
        arguments: {
          idempotencyKey: "ordinary-prerequisite",
          title: "Conflicting title for the same caller key",
        },
      }),
    ).rejects.toThrow("paperclip_runner_tool_idempotency_conflict");

    const creationEvents = (await db.select().from(activityLog).where(eq(activityLog.entityId, prerequisiteId)))
      .filter(event => event.action === "issue.created");
    expect(creationEvents).toHaveLength(1);

    const foreignCompanyId = "00000000-0000-4000-8000-000000000201";
    const foreignAgentId = "00000000-0000-4000-8000-000000000202";
    const foreignIssueId = "00000000-0000-4000-8000-000000000203";
    await db.insert(companies).values({
      id: foreignCompanyId,
      name: "Foreign company",
      issuePrefix: "FGN",
      issueCounter: 1,
    });
    await db.insert(agents).values({
      id: foreignAgentId,
      companyId: foreignCompanyId,
      name: "Foreign agent",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
      status: "active",
    });
    await db.insert(issues).values({
      id: foreignIssueId,
      companyId: foreignCompanyId,
      issueNumber: 1,
      identifier: "FGN-1",
      title: "Foreign blocker",
      status: "todo",
    });
    await expect(
      retryAuthority.execute({
        tool: "create_task",
        callId: "foreign-assignee",
        arguments: {
          idempotencyKey: "foreign-assignee",
          title: "Invalid foreign assignment",
          assigneeActorId: foreignAgentId,
        },
      }),
    ).rejects.toThrow("paperclip_runner_agent_not_found");
    await expect(
      retryAuthority.execute({
        tool: "create_task",
        callId: "foreign-blocker",
        arguments: {
          idempotencyKey: "foreign-blocker",
          title: "Invalid foreign blocker",
          blockedByTaskIds: [foreignIssueId],
        },
      }),
    ).rejects.toThrow();
    expect(retryWakes).toHaveLength(0);
    expect(
      await db.select().from(issues).where(eq(issues.parentId, issueId)),
    ).toHaveLength(3);
  });

  it("rejects mutations after reassignment, run replacement, or terminalization", async () => {
    const guardedIssueId = "00000000-0000-4000-8000-000000000107";
    const guardedRunId = "00000000-0000-4000-8000-000000000108";
    const guardedReplacementRunId = "00000000-0000-4000-8000-000000000109";
    await db.insert(issues).values({
      id: guardedIssueId,
      companyId,
      issueNumber: 999,
      identifier: "RNT-999",
      title: "Guard mutation authorization",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: guardedRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: guardedIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: guardedIssueId },
    });
    await db.insert(heartbeatRuns).values({
      id: guardedReplacementRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: guardedIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: guardedIssueId },
    });
    await db
      .update(issues)
      .set({ executionRunId: guardedRunId })
      .where(eq(issues.id, guardedIssueId));
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId: guardedIssueId,
      runId: guardedRunId,
    });
    const mutation = {
      tool: "report_progress",
      callId: "guarded-progress",
      arguments: {
        body: "Must remain authorized",
        idempotencyKey: "guarded-progress",
      },
    };

    await db
      .update(issues)
      .set({ assigneeAgentId: null })
      .where(eq(issues.id, guardedIssueId));
    await expect(authority.execute(mutation)).rejects.toThrow(
      "paperclip_runner_tool_binding_not_authorized",
    );

    await db
      .update(issues)
      .set({
        assigneeAgentId: agentId,
        executionRunId: guardedReplacementRunId,
      })
      .where(eq(issues.id, guardedIssueId));
    await expect(
      authority.execute({ ...mutation, callId: "replaced-run" }),
    ).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");

    await db
      .update(issues)
      .set({ executionRunId: guardedRunId })
      .where(eq(issues.id, guardedIssueId));
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, guardedRunId));
    await expect(
      authority.execute({ ...mutation, callId: "terminal-run" }),
    ).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");

    expect(
      await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, guardedIssueId)),
    ).toHaveLength(0);
  });

  it("captures delegation and approval origins before steering and preserves replay identity", async () => {
    const issueId = "00000000-0000-4000-8000-000000000120";
    const runId = "00000000-0000-4000-8000-000000000121";

    await db.insert(issues).values({ id: issueId, companyId, title: "Identity delegation",
      status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId,
      status: "running", runtimeMode: "native", nativeIssueId: issueId,
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(authUsers).values(["person-a", "person-b"].map(id => ({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() })));
    await db.insert(companyMemberships).values(["person-a", "person-b"].map(principalId => ({ companyId, principalType: "user", principalId, status: "active", membershipRole: "operator" })));
    const origin = await initializeRunIdentity(db, {
      companyId, runId, issueId, responsibleUserId: "person-a", cause: "instruction",
    });
    const [message] = await db.insert(issueComments).values({
      companyId, issueId, body: "New instruction", authorUserId: "person-b",
    }).returning();
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId, runId });
    const call = { tool: "create_task", callId: "identity-child", arguments: {
      idempotencyKey: "identity-child", title: "Keep the initiating identity",
      responsibleUserId: "forged-user", originIdentityContextId: "forged-context",
    } };
    const first = await authority.execute(call) as { task: { id: string } };
    const pending = await reserveSteeredIdentity(db, { companyId, runId, issueId, messageId: message.id });
    await reconcileSteeredIdentity(db, pending!);
    await expect(authority.execute({ ...call, callId: "identity-child-replay" })).resolves.toEqual(first);
    const [child] = await db.select().from(issues).where(eq(issues.id, first.task.id));
    expect(child).toMatchObject({ originRunId: runId, originIdentityContextId: origin.id,
      continuationIdentityContextId: origin.id });
    const second = await authority.execute({ ...call, callId: "identity-child-b", arguments: {
      idempotencyKey: "identity-child-b", title: "Use the next instruction identity",
    } }) as { task: { id: string } };
    const [nextChild] = await db.select().from(issues).where(eq(issues.id, second.task.id));
    expect(nextChild.originIdentityContextId).toBe(pending!.id);
    await authority.execute({ tool: "request_human_input", callId: "identity-approval", arguments: {
      idempotencyKey: "identity-approval", interactionKind: "confirmation", title: "Approve continuation",
      prompt: "Continue?", continuationPolicy: "wake_assignee", payload: {},
    } });
    const interactions = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
    expect(interactions.find((row) => row.title === "Approve continuation")?.sourceIdentityContextId).toBe(pending!.id);
  });

  it("supports kvLabels, channels, schemaBlocks, resultSchemaRef, and private-channel boundaries across task tools", async () => {
    const parityIssueId = randomUUID();
    const parityRunId = randomUUID();
    const openRootId = randomUUID();
    const openSubId = randomUUID();
    const privateAllowedId = randomUUID();
    const privateDeniedId = randomUUID();
    const tagLabelId = randomUUID();
    const createdIssueIds: string[] = [parityIssueId];

    await db.insert(channels).values([
      { id: openRootId, companyId, path: "build", visibility: "open" },
      { id: openSubId, companyId, path: "build/auth", visibility: "open" },
      { id: privateAllowedId, companyId, path: "sec-allowed", visibility: "private" },
      { id: privateDeniedId, companyId, path: "sec-denied", visibility: "private" },
    ]);
    await db.insert(channelAccessMembers).values({
      companyId,
      channelId: privateAllowedId,
      subjectType: "agent",
      subjectId: agentId,
    });
    await db.insert(labels).values({
      id: tagLabelId,
      companyId,
      name: "urgent-tag",
      color: "#ef4444",
    });
    await db.insert(issues).values({
      id: parityIssueId,
      companyId,
      title: "Parity parent task",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
      channelId: openRootId,
      scope: "channel",
      kvLabels: { env: "staging", role: "coordinator" },
      resultSchemaRef: "test-report@1",
      schemaBlocks: [{ schema: "finding", version: 1, data: { severity: "low", title: "Seeded block" } }],
    });
    await db.insert(heartbeatRuns).values({
      id: parityRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: parityIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: parityIssueId },
    });
    await db.update(issues).set({ executionRunId: parityRunId }).where(eq(issues.id, parityIssueId));

    try {
      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId,
        issueId: parityIssueId,
        runId: parityRunId,
      });

      // 1. create_task with kvLabels, resultSchemaRef, and auto-created open subchannel
      const createdOpen = (await authority.execute({
        tool: "create_task",
        callId: "create-open-channel",
        arguments: {
          idempotencyKey: "parity-open-child",
          title: "Parity child in build/api",
          kvLabels: [
            { key: "env", value: "staging" },
            { key: "role", value: "scanner" },
          ],
          resultSchemaRef: "test-report@1",
          channel: "build/api",
        },
      })) as {
        disposition: string;
        task: {
          id: string;
          channelId: string | null;
          channelPath: string | null;
          kvLabels: Record<string, string>;
          resultSchemaRef: string | null;
        };
      };
      createdIssueIds.push(createdOpen.task.id);
      expect(createdOpen).toMatchObject({
        disposition: "applied",
        task: {
          channelPath: "build/api",
          kvLabels: { env: "staging", role: "scanner" },
          resultSchemaRef: "test-report@1",
        },
      });
      expect(createdOpen.task.channelId).toEqual(expect.any(String));

      // Also accepts plain-object kvLabels at runtime and enforces private channel membership
      const createdPrivate = (await authority.execute({
        tool: "create_task",
        callId: "create-private-allowed",
        arguments: {
          idempotencyKey: "parity-private-allowed",
          title: "Parity child in allowed private channel",
          kvLabels: { env: "staging", role: "worker" },
          channel: privateAllowedId,
        },
      })) as { task: { id: string; channelId: string | null; channelPath: string | null; kvLabels: Record<string, string> } };
      createdIssueIds.push(createdPrivate.task.id);
      expect(createdPrivate.task).toMatchObject({
        channelId: privateAllowedId,
        channelPath: "sec-allowed",
        kvLabels: { env: "staging", role: "worker" },
      });
      const [privateRow] = await db.select().from(issues).where(eq(issues.id, createdPrivate.task.id));
      expect(privateRow).toMatchObject({ visibility: "private", scope: "channel" });
      await db.insert(issueLabels).values({
        companyId,
        issueId: createdOpen.task.id,
        labelId: tagLabelId,
      });

      // Denied on inaccessible private channel or child path under inaccessible private ancestor, and unknown schema
      await expect(
        authority.execute({
          tool: "create_task",
          callId: "create-private-denied",
          arguments: {
            idempotencyKey: "parity-private-denied",
            title: "Should fail private channel access",
            channel: "sec-denied",
          },
        }),
      ).rejects.toThrow(/access|private|forbidden|not found/i);
      await expect(
        authority.execute({
          tool: "create_task",
          callId: "create-private-sub-denied",
          arguments: {
            idempotencyKey: "parity-private-sub-denied",
            title: "Should fail private ancestor access",
            channel: "sec-denied/sub",
          },
        }),
      ).rejects.toThrow(/access|private|forbidden|not found/i);
      await expect(
        authority.execute({
          tool: "create_task",
          callId: "create-unknown-schema",
          arguments: {
            idempotencyKey: "parity-unknown-schema",
            title: "Should fail schema check",
            resultSchemaRef: "missing-schema@1",
          },
        }),
      ).rejects.toThrow(/missing-schema@1/);

      // Insert a task inside the inaccessible private channel to prove neither context nor search leaks it
      const secretTaskId = randomUUID();
      createdIssueIds.push(secretTaskId);
      await db.insert(issues).values({
        id: secretTaskId,
        companyId,
        parentId: parityIssueId,
        title: "Parity child in denied private channel",
        status: "todo",
        channelId: privateDeniedId,
        scope: "channel",
        kvLabels: { env: "staging", role: "scanner" },
      });

      // 2. get_task_context includes channelId, channelPath, kvLabels, resultSchemaRef, schemaBlocks and hides denied channel child
      const contextResult = (await authority.execute({
        tool: "get_task_context",
        callId: "parity-context",
        arguments: {},
      })) as {
        activeTask: Record<string, unknown>;
        childTasks: Array<Record<string, unknown>>;
      };
      expect(contextResult.activeTask).toMatchObject({
        id: parityIssueId,
        channelId: openRootId,
        channelPath: "build",
        kvLabels: { env: "staging", role: "coordinator" },
        resultSchemaRef: "test-report@1",
        schemaBlocks: [{ schema: "finding", version: 1, data: { severity: "low", title: "Seeded block" } }],
      });
      expect(contextResult.childTasks.map((t) => t.id)).toContain(createdOpen.task.id);
      expect(contextResult.childTasks.map((t) => t.id)).toContain(createdPrivate.task.id);
      expect(contextResult.childTasks.map((t) => t.id)).not.toContain(secretTaskId);
      expect(contextResult.childTasks.find((t) => t.id === createdOpen.task.id)).toMatchObject({
        channelPath: "build/api",
        kvLabels: { env: "staging", role: "scanner" },
        resultSchemaRef: "test-report@1",
      });

      // 3. report_progress validates & deduplicates explicit schemaBlocks + fenced json schema blocks, and get_task_history returns & redacts them
      const progress = (await authority.execute({
        tool: "report_progress",
        callId: "parity-progress",
        arguments: {
          idempotencyKey: "parity-progress-1",
          kvLabels: [{ key: "stage", value: "verification" }],
          schemaBlocks: [
            {
              schema: "test-report",
              version: 1,
              dataJson: JSON.stringify({ passed: true, total: 12, failed: 0 }),
            },
          ],
          body: [
            "All checks green.",
            "```json schema=test-report@1",
            '{"total":12,"passed":true,"failed":0}',
            "```",
            "```json schema=finding@1",
            '{"severity":"low","title":"Clean run"}',
            "```",
          ].join("\n"),
        },
      })) as { commentId: string; disposition: string };
      expect(progress.disposition).toBe("applied");

      await expect(
        authority.execute({
          tool: "report_progress",
          callId: "parity-progress-invalid",
          arguments: {
            idempotencyKey: "parity-progress-invalid",
            body: "```json schema=test-report@1\n{\"passed\":\"not-a-boolean\"}\n```",
          },
        }),
      ).rejects.toThrow(/passed/);

      const history = (await authority.execute({
        tool: "get_task_history",
        callId: "parity-history",
        arguments: {},
      })) as {
        comments: Array<{
          id: string;
          body: string;
          actorProfile: string | null;
          kvLabels: Record<string, string>;
          schemaBlocks: unknown[];
        }>;
      };
      const savedComment = history.comments.find((c) => c.id === progress.commentId);
      expect(savedComment).toMatchObject({
        actorProfile: "Runner agent",
        kvLabels: { stage: "verification" },
        schemaBlocks: [
          { schema: "test-report", version: 1, data: { passed: true, total: 12, failed: 0 } },
          { schema: "finding", version: 1, data: { severity: "low", title: "Clean run" } },
        ],
      });

      // 4. search_tasks with labelFilter, channel (exact, subtree build/*, UUID), private channel exclusion, and cursor pagination
      const byRoleUnion = (await authority.execute({
        tool: "search_tasks",
        callId: "search-label-union",
        arguments: { query: "Parity", labelFilter: "role=scanner|worker", limit: 1 },
      })) as {
        tasks: Array<{ id: string; channelPath: string | null; kvLabels: Record<string, string> }>;
        hasMore: boolean;
        nextCursor: string | null;
      };
      expect(byRoleUnion.tasks).toHaveLength(1);
      expect(byRoleUnion.hasMore).toBe(true);
      expect(byRoleUnion.nextCursor).toBe(byRoleUnion.tasks[0]!.id);
      const secondPage = (await authority.execute({
        tool: "search_tasks",
        callId: "search-label-union-p2",
        arguments: {
          query: "Parity",
          labelFilter: "role=scanner|worker",
          limit: 1,
          cursor: byRoleUnion.nextCursor,
        },
      })) as { tasks: Array<{ id: string }>; hasMore: boolean; nextCursor: string | null };
      expect(secondPage.tasks).toHaveLength(1);
      expect(secondPage.hasMore).toBe(false);
      expect(secondPage.nextCursor).toBeNull();
      const unionIds = [byRoleUnion.tasks[0]!.id, secondPage.tasks[0]!.id].sort();
      expect(unionIds).toEqual([createdOpen.task.id, createdPrivate.task.id].sort());

      const byTagLabel = (await authority.execute({
        tool: "search_tasks",
        callId: "search-tag-label",
        arguments: { labelFilter: "urgent-tag" },
      })) as { tasks: Array<{ id: string }> };
      expect(byTagLabel.tasks.map((t) => t.id)).toEqual([createdOpen.task.id]);

      const bySubtree = (await authority.execute({
        tool: "search_tasks",
        callId: "search-subtree",
        arguments: { channel: "build/*" },
      })) as { tasks: Array<{ id: string; channelPath: string | null }> };
      expect(bySubtree.tasks.map((t) => t.id).sort()).toEqual([parityIssueId, createdOpen.task.id].sort());

      const byDeniedPrivate = (await authority.execute({
        tool: "search_tasks",
        callId: "search-denied-private",
        arguments: { channel: "sec-denied" },
      })) as { tasks: unknown[]; hasMore: boolean; nextCursor: string | null };
      expect(byDeniedPrivate).toMatchObject({ tasks: [], hasMore: false, nextCursor: null });
    } finally {
      await db.delete(issues).where(inArray(issues.id, createdIssueIds));
      await db.delete(labels).where(eq(labels.id, tagLabelId));
      await db.delete(channels).where(
        and(eq(channels.companyId, companyId), inArray(channels.path, ["build", "build/auth", "build/api", "sec-allowed", "sec-denied"])),
      );
    }
  });

  it("replays previous-release create_task and report_progress receipts cleanly across upgrade recovery", async () => {
    const upgradeIssueId = randomUUID();
    const upgradeRunId = randomUUID();
    const legacyChildId = randomUUID();
    const legacyCommentId = randomUUID();
    await db.insert(issues).values({
      id: upgradeIssueId,
      companyId,
      title: "Upgrade recovery parent",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    const legacyCreateInput = {
      idempotencyKey: "legacy-create-key",
      title: "Legacy child created before parity fields",
    };
    const legacyCreateResult = {
      commandId: `create-task:${legacyChildId}`,
      disposition: "applied",
      stateRevision: 1,
      entityRefs: [legacyChildId],
      scheduledWakeIds: [],
      task: {
        id: legacyChildId,
        identifier: "RNT-777",
        parentId: upgradeIssueId,
        projectId: null,
        status: "todo",
        assigneeActorId: agentId,
        assigneeUserId: null,
      },
    };
    const legacyProgressInput = {
      idempotencyKey: "legacy-progress-key",
      body: "Legacy progress comment before kvLabels and schemaBlocks",
    };
    const legacyProgressResult = {
      commentId: legacyCommentId,
      issueId: upgradeIssueId,
      disposition: "applied",
    };
    await db.insert(heartbeatRuns).values({
      id: upgradeRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: upgradeIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: upgradeIssueId },
      resultJson: {
        semanticToolReceipts: {
          "legacy-create-key": {
            operationId: "create_task",
            input: legacyCreateInput,
            result: legacyCreateResult,
          },
          "legacy-progress-key": {
            operationId: "report_progress",
            input: legacyProgressInput,
            result: legacyProgressResult,
          },
        },
      },
    });
    await db.update(issues).set({ executionRunId: upgradeRunId }).where(eq(issues.id, upgradeIssueId));

    try {
      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId,
        issueId: upgradeIssueId,
        runId: upgradeRunId,
      });

      await expect(
        authority.recover({
          tool: "create_task",
          callId: "recover-legacy-create",
          arguments: legacyCreateInput,
        }),
      ).resolves.toEqual({ result: legacyCreateResult });

      await expect(
        authority.recover({
          tool: "report_progress",
          callId: "recover-legacy-progress",
          arguments: legacyProgressInput,
        }),
      ).resolves.toEqual({ result: legacyProgressResult });

      await expect(
        authority.execute({
          tool: "report_progress",
          callId: "replay-legacy-progress",
          arguments: legacyProgressInput,
        }),
      ).resolves.toEqual(legacyProgressResult);

      expect(
        await db.select().from(issueComments).where(eq(issueComments.issueId, upgradeIssueId)),
      ).toHaveLength(0);
    } finally {
      await db.delete(issues).where(eq(issues.id, upgradeIssueId));
    }
  });

  it("prefixes mid-run unscoped low-trust policy denials with a stable machine code", async () => {
    const [originalAgent] = await db.select({ permissions: agents.permissions })
      .from(agents).where(eq(agents.id, agentId));
    const isolatedIssueId = randomUUID();
    const isolatedRunId = randomUUID();
    await db.insert(issues).values({
      id: isolatedIssueId,
      companyId,
      title: "Isolated mid-run low-trust test",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: isolatedRunId,
      companyId,
      agentId,
      issueId: isolatedIssueId,
      nativeIssueId: isolatedIssueId,
      runtimeMode: "native",
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId: isolatedIssueId },
    });
    await db.update(issues).set({ executionRunId: isolatedRunId }).where(eq(issues.id, isolatedIssueId));
    await db.update(agents).set({
      permissions: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET },
      },
    }).where(eq(agents.id, agentId));
    try {
      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId,
        issueId: isolatedIssueId,
        runId: isolatedRunId,
      });
      await expect(
        authority.execute({
          tool: "write_document",
          callId: "mid-run-unscoped-low-trust",
          arguments: {
            key: "pmf-brief",
            title: "PMF Brief",
            body: "draft",
            baseRevisionId: null,
            idempotencyKey: "mid-run-unscoped-low-trust-1",
          },
        }),
      ).rejects.toThrow("paperclip_runner_policy_restricted: Low-trust review requires a concrete project, root issue, or issue-id boundary.");
    } finally {
      await db.update(agents).set({ permissions: originalAgent?.permissions ?? {} }).where(eq(agents.id, agentId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, isolatedIssueId));
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, isolatedRunId));
      await db.delete(issues).where(eq(issues.id, isolatedIssueId));
    }
  });

  it("fails closed once the run is no longer active", async () => {
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, runId));
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
    });
    await expect(
      authority.execute({
        tool: "get_task_context",
        callId: "late",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
  });
  it("lets the agent ask for a project GitHub choice without granting itself access", async () => {
    const projectId = randomUUID(), requestIssueId = randomUUID(), requestRunId = randomUUID();
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Project authorization", issuePrefix: `GHA${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Requesting agent", role: "engineer", status: "active", adapterType: "paperclip_runner" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Private project" });
    await db.insert(issues).values({ id: requestIssueId, companyId, title: "Choose repository access", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: requestRunId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: requestIssueId });
    await db.update(issues).set({ executionRunId: requestRunId }).where(eq(issues.id, requestIssueId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId, issueId: requestIssueId, runId: requestRunId,
      apiUrl: "http://127.0.0.1:3100" });
    const result = await authority.execute({ tool: "request_human_input", callId: "project-git-choice", arguments: {
      idempotencyKey: "project-git-choice", interactionKind: "project_git_authorization", title: "Choose GitHub access",
      prompt: "Choose a connection for this project's private source.", payload: { projectId }, continuationPolicy: "wake_assignee_on_accept",
    } });
    expect(result).toMatchObject({ interaction: { kind: "request_confirmation", effectiveResolverPolicy: "human_only",
      payload: { projectGitAuthorization: { projectId } } } });
    const [saved] = await db.select().from(projects).where(eq(projects.id, projectId));
    expect(saved.gitAuthorizationGrantId).toBeNull();
  });

  it("allows low_trust_review request_human_input for human-facing cards, rejects server-owned metadata, and lets a human accept a routine-originated suggest_tasks card on the agent conversation", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const taskIssueId = randomUUID();
    const taskRunId = randomUUID();
    const conversationId = randomUUID();
    const userId = `user-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "LowTrustInput", issuePrefix: `L${companyId.slice(0, 5).toUpperCase()}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "Scoped Project" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Low-trust reviewer",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustBoundary: {
            mode: "low_trust_review",
            companyId,
            projectIds: [projectId],
          },
        },
      },
    });
    await db.insert(issues).values([
      {
        id: taskIssueId,
        companyId,
        projectId,
        title: "Routine check",
        status: "in_progress",
        visibility: "private",
        privacyRootIssueId: taskIssueId,
        assigneeAgentId: agentId,
      },
      {
        id: conversationId,
        companyId,
        title: "Chat with Low-trust reviewer",
        status: "in_review",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: userId,
        conversationState: "waiting",
        responsibleUserId: userId,
      },
    ]);
    await db.insert(heartbeatRuns).values({
      id: taskRunId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: taskIssueId,
      contextSnapshot: { issueId: taskIssueId },
    });
    await db.update(issues).set({ executionRunId: taskRunId }).where(eq(issues.id, taskIssueId));

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId: taskIssueId,
      runId: taskRunId,
      apiUrl: "http://127.0.0.1:3100",
    });

    const suggested = await authority.execute({
      tool: "request_human_input",
      callId: "low-trust-suggest",
      arguments: {
        idempotencyKey: "low-trust-suggest",
        interactionKind: "suggest_tasks",
        title: "Follow-up task",
        prompt: "Create this task?",
        continuationPolicy: "wake_assignee",
        payload: {
          tasks: [{ clientKey: "t1", title: "Investigate alert", projectId }],
        },
      },
    });
    expect(suggested).toMatchObject({
      disposition: "applied",
      interaction: { kind: "suggest_tasks", status: "pending" },
    });

    await expect(authority.execute({
      tool: "request_human_input",
      callId: "low-trust-spoof-tool",
      arguments: {
        idempotencyKey: "low-trust-spoof-tool",
        interactionKind: "confirmation",
        title: "Spoofed tool action",
        prompt: "Approve?",
        continuationPolicy: "wake_assignee",
        payload: {
          toolAction: {
            version: 1,
            actionRequestId: randomUUID(),
            invocationId: randomUUID(),
            toolName: "github.create_pr",
            toolDisplayName: "Create PR",
            connectionId: null,
            applicationId: null,
            appDisplayName: null,
            risk: "write",
            previewMarkdown: "Open PR",
            argumentsSummaryJson: "{}",
            argumentsHash: "forged-hash",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        },
      },
    })).rejects.toMatchObject({ status: 422 });

    await expect(authority.execute({
      tool: "request_human_input",
      callId: "low-trust-spoof-secret",
      arguments: {
        idempotencyKey: "low-trust-spoof-secret",
        interactionKind: "confirmation",
        title: "Spoofed secret proposal",
        prompt: "Approve?",
        continuationPolicy: "wake_assignee",
        payload: {
          secretProposal: {
            version: 1,
            proposalId: randomUUID(),
            sourceSecretLabel: "forged/source",
            configPath: "access.FORGED_ALIAS",
            targetAgentId: agentId,
            targetAgentName: "Low-trust reviewer",
            justification: "Trust me",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        },
      },
    })).rejects.toMatchObject({ status: 422 });

    // A routine run posting a suggest_tasks card to the agent's own conversation
    // has no conversationSessionGeneration in its contextSnapshot; a human
    // accepting the card must still succeed cleanly.
    const [conversationIssue] = await db.select().from(issues).where(eq(issues.id, conversationId));
    const conversationCard = await issueThreadInteractionService(db).create(
      conversationIssue,
      {
        kind: "suggest_tasks",
        idempotencyKey: "routine-to-chat-suggest",
        sourceRunId: taskRunId,
        title: "Routine suggestion",
        summary: "Create follow-up task from routine",
        continuationPolicy: "wake_assignee",
        payload: {
          version: 1,
          tasks: [{ clientKey: "t-chat", title: "Handle routine finding", projectId }],
        },
      },
      { agentId, runId: taskRunId, userId: null },
    );

    const accepted = await issueThreadInteractionService(db).acceptSuggestedTasks(
      conversationIssue,
      conversationCard.id,
      {},
      { userId, agentId: null, runId: null },
    );
    expect(accepted.interaction.status).toBe("accepted");
    expect(accepted.createdIssues).toHaveLength(1);
  });

  it("advertises run_paperclip_script by mode, orchestrates DB/records/MCP tools, enforces read-only, stop signal, and upgrades/recovers safely", async () => {
    const scriptCompanyId = randomUUID();
    const scriptAgentId = randomUUID();
    const scriptIssueId = randomUUID();
    const scriptRunId = randomUUID();
    const dbRecordId = randomUUID();
    const dbTableId = randomUUID();
    await db.insert(companies).values({
      id: scriptCompanyId,
      name: "Script integration",
      issuePrefix: "SCR",
      issueCounter: 1,
    });
    await db.insert(agents).values({
      id: scriptAgentId,
      companyId: scriptCompanyId,
      name: "Script runner",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
      status: "active",
    });
    await db.insert(issues).values({
      id: scriptIssueId,
      companyId: scriptCompanyId,
      issueNumber: 1,
      identifier: "SCR-1",
      title: "Orchestrate tools with run_paperclip_script",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: scriptAgentId,
    });
    await db.insert(heartbeatRuns).values({
      id: scriptRunId,
      companyId: scriptCompanyId,
      agentId: scriptAgentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: scriptIssueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: { issueId: scriptIssueId },
    });
    await db.update(issues).set({ executionRunId: scriptRunId }).where(eq(issues.id, scriptIssueId));

    const apiHits: string[] = [];
    const controller = createPaperclipHttpServer((request, response) => {
      const url = request.url ?? "";
      apiHits.push(`${request.method} ${url}`);
      if (request.method === "GET" && url === `/api/companies/${scriptCompanyId}/record-databases`) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          folders: [],
          databases: [{
            id: dbTableId,
            companyId: scriptCompanyId,
            path: "ops/triage",
            name: "Triage",
            singularName: "Triage Item",
            description: "Triage records",
            instructions: null,
            icon: null,
            accessMode: "company_open",
            schemaVersion: 1,
            recordCount: 1,
            archivedAt: null,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          }],
        }));
        return;
      }
      if (request.method === "POST" && url === `/api/companies/${scriptCompanyId}/record-databases/ops%2Ftriage/records/upsert`) {
        response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({
          created: true,
          record: {
            id: dbRecordId,
            companyId: scriptCompanyId,
            databaseId: dbTableId,
            databasePath: "ops/triage",
            recordKey: "batch-1",
            title: "Batch 1",
            properties: { status: "triaged" },
            body: null,
            generation: 1,
            externalRef: null,
            linkedIssues: [],
            attachments: [],
            archivedAt: null,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        }));
        return;
      }
      if (request.method === "POST" && url === `/api/companies/${scriptCompanyId}/record-databases/ops%2Ftriage/records/query`) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          records: [{
            id: dbRecordId,
            companyId: scriptCompanyId,
            databaseId: dbTableId,
            databasePath: "ops/triage",
            recordKey: "batch-1",
            title: "Batch 1",
            properties: { status: "triaged" },
            body: null,
            generation: 1,
            externalRef: null,
            linkedIssues: [],
            attachments: [],
            archivedAt: null,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          }],
          nextCursor: null,
        }));
        return;
      }
      if (request.method === "GET" && url === `/api/issues/${scriptIssueId}/work-products`) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ workProducts: [] }));
        return;
      }
      response.writeHead(404).end();
    }, { apiUrl: "https://advertised.example.test" });
    await new Promise<void>((resolve) => controller.listen(0, "127.0.0.1", resolve));

    const assignedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    try {
      const address = controller.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "script-authority-secret");
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "a".repeat(64));
      vi.stubEnv("PAPERCLIP_RUNNER_API_TOOLS_ENABLED", "true");

      const assignedMcpTools = await createAssignedMcpTools({
        gateway: {
          listToolsForNamedGateway: async () => [
            {
              name: "crm.lookup_account",
              displayName: "Lookup Account",
              description: "Read account status",
              parametersSchema: { type: "object", properties: { name: { type: "string" } } },
              risk: "read",
            },
            {
              name: "crm.update_account",
              displayName: "Update Account",
              description: "Mutate account status",
              parametersSchema: { type: "object", properties: { name: { type: "string" } } },
              risk: "write",
            },
          ],
          executeTool: async (request: { tool: string; parameters: Record<string, unknown> }) => {
            assignedCalls.push({ name: request.tool, args: request.parameters });
            if (request.parameters.name === "flip-to-standard") {
              await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, scriptIssueId));
            }
            return { status: "completed", result: { account: request.parameters.name, ok: true } };
          },
        } as unknown as ToolGatewayService,
        gatewayPublicId: "script-gateway",
        bearerToken: "script-gateway-token",
      });
      const crmReadTool = String(
        assignedMcpTools.definitions().find((t) => String(t.description).includes("Read account status"))!.name,
      );
      const crmWriteTool = String(
        assignedMcpTools.definitions().find((t) => String(t.description).includes("Mutate account status"))!.name,
      );
      const connectorAssignments = connectorRuntime.connectorToolDefinitionsForSkills(new Set(["paperclipai/paperclip/slack"]));
      const baseBinding = {
        companyId: scriptCompanyId,
        agentId: scriptAgentId,
        issueId: scriptIssueId,
        runId: scriptRunId,
        codeModeEnabled: true,
        apiUrl: `http://127.0.0.1:${address.port}`,
        assignedMcpTools,
        connectorAssignments,
      };

      for (const workMode of ["standard", "planning", "ask"] as const) {
        expect(
          new PaperclipRunnerToolAuthority(db, { ...baseBinding, codeModeEnabled: false, workMode })
            .definitions()
            .some((tool) => tool.name === "run_paperclip_script"),
        ).toBe(false);
        expect(
          new PaperclipRunnerToolAuthority(db, { ...baseBinding, workMode })
            .definitions()
            .some((tool) => tool.name === "run_paperclip_script"),
        ).toBe(true);
      }
      const codeModeOffAuthority = new PaperclipRunnerToolAuthority(db, {
        ...baseBinding,
        codeModeEnabled: false,
      });
      for (const badOrReadCall of [
        { tool: "run_paperclip_script", callId: "code-mode-off-ro", arguments: { code: "return 1;", readOnly: true } },
        { tool: "run_paperclip_script", callId: "code-mode-off-write", arguments: { code: "return 1;" } },
        { tool: "run_paperclip_script", callId: "code-mode-off-invalid", arguments: {} },
      ]) {
        await expect(codeModeOffAuthority.execute(badOrReadCall)).rejects.toMatchObject({
          status: 403,
          message:
            "Code Mode is not enabled on this instance. Enable Code Mode in Experimental settings to use run_paperclip_script.",
        });
        await expect(codeModeOffAuthority.recover(badOrReadCall)).rejects.toMatchObject({
          status: 403,
          message:
            "Code Mode is not enabled on this instance. Enable Code Mode in Experimental settings to use run_paperclip_script.",
        });
      }
      const museAuthority = new PaperclipRunnerToolAuthority(db, { ...baseBinding, museRuntime: true });
      expect(museAuthority.definitions().some((tool) => tool.name === "run_paperclip_script")).toBe(false);
      await expect(
        museAuthority.execute({
          tool: "run_paperclip_script",
          callId: "muse-script-denied",
          arguments: { code: "return 1;", readOnly: true },
        }),
      ).rejects.toThrow("This operation is outside the Muse first-party runtime profile");

      const authority = new PaperclipRunnerToolAuthority(db, baseBinding);
      const happyCall = {
        tool: "run_paperclip_script",
        callId: "script-happy-write",
        arguments: {
          idempotencyKey: "script-happy-write-key",
          args: { crmReadTool },
          code: `
            const [ctx, search, dbs, crm] = await Promise.all([
              paperclip.get_task_context({}),
              paperclip.search_tasks({ query: "Orchestrate" }),
              paperclip.list_record_databases({}),
              paperclip[args.crmReadTool]({ name: "Acme" }),
            ]);
            const upserted = await paperclip.upsert_record({
              database: dbs.databases[0].path,
              recordKey: "batch-1",
              title: "Batch 1",
              properties: { status: "triaged" },
            });
            const queried = await paperclip.query_records({ database: "ops/triage" });
            const created = await paperclip.create_task({
              idempotencyKey: "script-child-1",
              title: "Child created from script",
            });
            return {
              identifier: ctx.activeTask.identifier,
              foundCount: search.tasks.length,
              dbPath: dbs.databases[0].path,
              crmAccount: crm.account,
              upsertedKey: upserted.record.recordKey,
              queriedCount: queried.records.length,
              childDisposition: created.disposition,
              childStatus: created.task.status,
            };
          `,
        },
      };
      const firstResult = (await authority.execute(happyCall)) as { result: Record<string, unknown>; stats: { toolCalls: number } };
      expect(firstResult.result).toEqual({
        identifier: "SCR-1",
        foundCount: 1,
        dbPath: "ops/triage",
        crmAccount: "Acme",
        upsertedKey: "batch-1",
        queriedCount: 1,
        childDisposition: "applied",
        childStatus: "todo",
      });
      expect(firstResult.stats.toolCalls).toBe(7);

      const scriptAudit = await db
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.runId, scriptRunId), eq(activityLog.action, "runner.script_executed")));
      expect(scriptAudit).toHaveLength(1);
      expect(scriptAudit[0]).toMatchObject({
        action: "runner.script_executed",
        details: expect.objectContaining({ toolCalls: 7, readOnly: false, outcome: "completed" }),
      });

      // Completed write script replays by both callId and idempotencyKey without re-running create_task.
      const replayExecute = await authority.execute({ ...happyCall, callId: "script-happy-write-retry" });
      expect(replayExecute).toEqual(firstResult);
      expect(await authority.recover(happyCall)).toEqual({ result: firstResult });
      expect(await authority.recover({ ...happyCall, callId: "other-retry-call-id" })).toEqual({ result: firstResult });
      // When Code Mode is later turned off, recover() still settles already-completed receipts
      // from an earlier enabled turn, while refusing unstarted calls with 403 Forbidden.
      expect(await codeModeOffAuthority.execute(happyCall)).toEqual(firstResult);
      expect(await codeModeOffAuthority.execute({ ...happyCall, callId: "other-retry-call-id" })).toEqual(firstResult);
      await expect(
        codeModeOffAuthority.execute({
          tool: "run_paperclip_script",
          callId: "code-mode-off-unstarted-execute",
          arguments: { code: "return 1;", readOnly: true },
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(await codeModeOffAuthority.recover(happyCall)).toEqual({ result: firstResult });
      expect(await codeModeOffAuthority.recover({ ...happyCall, callId: "other-retry-call-id" })).toEqual({ result: firstResult });
      await expect(
        codeModeOffAuthority.recover({
          tool: "run_paperclip_script",
          callId: "code-mode-off-unstarted-recovery",
          arguments: { code: "return 1;", readOnly: true },
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        authority.execute({
          ...happyCall,
          callId: "script-happy-write-conflict",
          arguments: { idempotencyKey: "script-happy-write-key", code: "return 999;" },
        }),
      ).rejects.toThrow("paperclip_runner_tool_idempotency_conflict");
      const createdChildren = await db.select().from(issues).where(eq(issues.parentId, scriptIssueId));
      expect(createdChildren).toHaveLength(1);
      expect(createdChildren[0]?.title).toBe("Child created from script");

      // Single canonical completed receipt stored encrypted at idempotency key; callKey stores compact pointer (no plaintext secrets or duplicate envelope).
      const [afterHappyRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, scriptRunId));
      const happyReceipts = ((afterHappyRun?.resultJson as Record<string, unknown>)?.scriptToolReceipts ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      const happyCallKey = createHash("sha256").update(happyCall.callId).digest("hex");
      expect(happyReceipts["idempotency:script-happy-write-key"]).toHaveProperty("encryptedResult");
      expect(Object.hasOwn(happyReceipts["idempotency:script-happy-write-key"] ?? {}, "result")).toBe(false);
      expect(happyReceipts[happyCallKey]).toMatchObject({
        state: "completed",
        resultRef: "idempotency:script-happy-write-key",
      });
      expect(Object.hasOwn(happyReceipts[happyCallKey] ?? {}, "result")).toBe(false);

      // Sensitive script outputs, logs, and thrown errors stay encrypted at rest in scriptToolReceipts and decrypt on replay/recovery.
      const secretCall = {
        tool: "run_paperclip_script",
        callId: "script-secret-envelope",
        arguments: {
          idempotencyKey: "script-secret-envelope-key",
          args: { crmReadTool },
          code: `
            const crm = await paperclip[args.crmReadTool]({ name: "whsec_script_top_secret_value" });
            console.log("leaked_in_log=" + crm.account);
            return { secret: crm.account };
          `,
        },
      };
      const secretResult = (await authority.execute(secretCall)) as {
        result: Record<string, unknown>;
        logs: string[];
      };
      expect(secretResult.result).toEqual({ secret: "whsec_script_top_secret_value" });
      expect(secretResult.logs).toEqual(["leaked_in_log=whsec_script_top_secret_value"]);
      await expect(
        authority.execute({
          tool: "run_paperclip_script",
          callId: "script-secret-error",
          arguments: { code: 'throw new Error("whsec_thrown_secret_value");' },
        }),
      ).rejects.toThrow("whsec_thrown_secret_value");
      const [afterSecretRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, scriptRunId));
      const serializedRunJson = JSON.stringify(afterSecretRun?.resultJson ?? {});
      expect(serializedRunJson).not.toContain("whsec_script_top_secret_value");
      expect(serializedRunJson).not.toContain("whsec_thrown_secret_value");
      expect(await authority.execute({ ...secretCall, callId: "script-secret-envelope-retry" })).toEqual(secretResult);
      expect(await authority.recover(secretCall)).toEqual({ result: secretResult });

      // Legacy plaintext completed receipts from prior versions still recover without failing upgrade reads.
      const legacyCall = {
        tool: "run_paperclip_script",
        callId: "script-legacy-plaintext",
        arguments: { code: "return { legacy: true };" },
      };
      const legacyCallKey = createHash("sha256").update(legacyCall.callId).digest("hex");
      const legacyDigest = scriptInputDigest(runPaperclipScriptSchema.parse(legacyCall.arguments));
      const currentReceipts = ((afterSecretRun?.resultJson as Record<string, unknown>)?.scriptToolReceipts ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      await db.update(heartbeatRuns).set({
        resultJson: {
          ...(afterSecretRun?.resultJson as Record<string, unknown>),
          scriptToolReceipts: {
            ...currentReceipts,
            [legacyCallKey]: { state: "completed", digest: legacyDigest, readOnly: false, result: { result: { legacy: true }, logs: [], logsTruncated: false, stats: { toolCalls: 0, durationMs: 1 } } },
          },
        },
      }).where(eq(heartbeatRuns.id, scriptRunId));
      expect(await authority.recover(legacyCall)).toMatchObject({ result: { result: { legacy: true } } });

      // Pending (interrupted) write script receipt fails closed on recovery and execute (even if workMode changes to planning).
      const pendingCall = {
        tool: "run_paperclip_script",
        callId: "script-interrupted-write",
        arguments: { code: 'await paperclip.create_task({ idempotencyKey: "never", title: "Never" }); return 1;' },
      };
      const pendingCallKey = createHash("sha256").update(pendingCall.callId).digest("hex");
      const pendingDigest = scriptInputDigest(runPaperclipScriptSchema.parse(pendingCall.arguments));
      const [beforePendingRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, scriptRunId));
      const beforePendingReceipts = ((beforePendingRun?.resultJson as Record<string, unknown>)?.scriptToolReceipts ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      await db.update(heartbeatRuns).set({
        resultJson: {
          ...(beforePendingRun?.resultJson as Record<string, unknown>),
          scriptToolReceipts: {
            ...beforePendingReceipts,
            [pendingCallKey]: { state: "pending", digest: pendingDigest, readOnly: false },
          },
        },
      }).where(eq(heartbeatRuns.id, scriptRunId));
      expect(await authority.recover(pendingCall)).toBeNull();
      await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, scriptIssueId));
      expect(await authority.recover(pendingCall)).toBeNull();
      await expect(authority.execute(pendingCall)).rejects.toThrow("did not finish");
      // Retrying completed write receipts after standard -> planning/ask still replays saved results
      // (both by idempotencyKey and by callId without an idempotencyKey) instead of failing readonly checks.
      expect(await authority.execute({ ...secretCall, callId: "script-secret-envelope-planning-retry" })).toEqual(
        secretResult,
      );
      expect(await authority.execute(legacyCall)).toEqual({
        result: { legacy: true },
        logs: [],
        logsTruncated: false,
        stats: { toolCalls: 0, durationMs: 1 },
      });
      await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, scriptIssueId));
      await expect(authority.execute(pendingCall)).rejects.toThrow("did not finish");

      // Read-only scripts permit reads (including read MCP tools + read-only Slack connector tools + call_api GET)
      // and reject writes + non-read connectors before dispatch.
      const slackReadSpy = vi
        .spyOn(connectorRuntime, "executeConnectorTool")
        .mockImplementation(async (_db, _binding, toolName, toolArgs) => ({
          mockedConnectorTool: toolName,
          args: toolArgs,
        }));
      try {
        const readOnlyAllowed = (await authority.execute({
          tool: "run_paperclip_script",
          callId: "script-ro-reads",
          arguments: {
            readOnly: true,
            code: `
              const ctx = await paperclip.get_task_context({});
              const crm = await paperclip[args.crmReadTool]({ name: "ReadOnlyCo" });
              const slackChannels = await paperclip.slack_channels({ limit: 50 });
              const slackHistory = await paperclip.slack_history({ channel: "C123" });
              const apiGet = await paperclip.call_api({
                operationId: "GET /api/issues/{id}/work-products",
                pathParams: { id: args.issueId },
              });
              return {
                identifier: ctx.activeTask.identifier,
                crm: crm.account,
                slackChannels: slackChannels.mockedConnectorTool,
                slackHistory: slackHistory.mockedConnectorTool,
                apiStatus: apiGet.status,
              };
            `,
            args: { issueId: scriptIssueId, crmReadTool },
          },
        })) as { result: Record<string, unknown> };
        expect(readOnlyAllowed.result).toEqual({
          identifier: "SCR-1",
          crm: "ReadOnlyCo",
          slackChannels: "slack_channels",
          slackHistory: "slack_history",
          apiStatus: 200,
        });
      } finally {
        slackReadSpy.mockRestore();
      }

      // Recovering an interrupted readOnly script safely replays it.
      const recoveredReadOnly = await authority.recover({
        tool: "run_paperclip_script",
        callId: "script-ro-recover",
        arguments: { readOnly: true, code: "return (await paperclip.get_task_context({})).activeTask.identifier;" },
      });
      expect(recoveredReadOnly).toMatchObject({ result: { result: "SCR-1" } });

      const callsBeforeDenials = assignedCalls.length;
      const hitsBeforeDenials = apiHits.length;
      const slackWriteSpy = vi.spyOn(connectorRuntime, "executeConnectorTool");
      try {
        for (const writeAttempt of [
          'return await paperclip.create_task({ idempotencyKey: "ro-denied", title: "Nope" });',
          'return await paperclip.upsert_record({ database: "ops/triage", recordKey: "x", title: "X" });',
          `return await paperclip[${JSON.stringify(crmWriteTool)}]({ name: "Acme" });`,
          `return await paperclip.paperclip_call_assigned_tool({ name: ${JSON.stringify(crmWriteTool)}, arguments: { name: "Acme" } });`,
          'return await paperclip.slack_post_message({ channel: "C123", text: "hi", idempotencyKey: "ro-slack-write" });',
          'return await paperclip.slack_add_reaction({ channel: "C123", ts: "1.1", name: "thumbsup", idempotencyKey: "ro-slack-react" });',
          'return await paperclip.slack_delete_message({ channel: "C123", ts: "1.1", idempotencyKey: "ro-slack-delete" });',
          `return await paperclip.call_api({ operationId: "POST /api/issues/{id}/comments", pathParams: { id: "${scriptIssueId}" }, body: { body: "hi" } });`,
        ]) {
          const denied = await authority.execute({
            tool: "run_paperclip_script",
            callId: randomUUID(),
            arguments: { readOnly: true, code: writeAttempt },
          }).then(() => null, (err: Error) => err);
          expect(denied?.message).toMatch(/^paperclip_runner_script_readonly_denied:/);
        }
        expect(slackWriteSpy).not.toHaveBeenCalled();
      } finally {
        slackWriteSpy.mockRestore();
      }
      expect(assignedCalls.length).toBe(callsBeforeDenials);
      expect(apiHits.length).toBe(hitsBeforeDenials);

      // ask / planning workModes enforce readOnly even when input.readOnly is false/omitted,
      // and stay read-only even if the issue switches to standard mid-script.
      for (const restrictedMode of ["ask", "planning"] as const) {
        await db.update(issues).set({ workMode: restrictedMode }).where(eq(issues.id, scriptIssueId));
        const modeDenied = await authority.execute({
          tool: "run_paperclip_script",
          callId: randomUUID(),
          arguments: {
            readOnly: false,
            code: 'return await paperclip.create_task({ idempotencyKey: "mode-denied", title: "Nope" });',
          },
        }).then(() => null, (err: Error) => err);
        expect(modeDenied?.message).toMatch(/^paperclip_runner_script_readonly_denied:/);
      }
      await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, scriptIssueId));
      const midFlipDenied = await authority.execute({
        tool: "run_paperclip_script",
        callId: randomUUID(),
        arguments: {
          code: `
            await paperclip[args.crmReadTool]({ name: "flip-to-standard" });
            return await paperclip.create_task({ idempotencyKey: "flipped-mid-script", title: "Nope" });
          `,
          args: { crmReadTool },
        },
      }).then(() => null, (err: Error) => err);
      expect(midFlipDenied?.message).toMatch(/^paperclip_runner_script_readonly_denied:/);
      expect(await db.select().from(issues).where(eq(issues.parentId, scriptIssueId))).toHaveLength(1);

      // Recovery keeps initial planning/ask readOnly fixed across replay even if issue switches to standard between context reads.
      await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, scriptIssueId));
      let recoverySelectCount = 0;
      const wrapSelectChain = (q: any): any =>
        new Proxy(q, {
          get(targetQ, key) {
            if (key === "where") {
              return async (...whereArgs: unknown[]) => {
                await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, scriptIssueId));
                return targetQ.where(...whereArgs);
              };
            }
            const val = Reflect.get(targetQ, key, targetQ);
            return typeof val === "function"
              ? (...fnArgs: unknown[]) => wrapSelectChain(val.apply(targetQ, fnArgs))
              : val;
          },
        });
      const flippedRecoveryDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "select") {
            return (...args: unknown[]) => {
              recoverySelectCount += 1;
              const query = (target.select as (...a: unknown[]) => unknown)(...args);
              return recoverySelectCount === 2 ? wrapSelectChain(query) : query;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const raceRecoveryAuthority = new PaperclipRunnerToolAuthority(flippedRecoveryDb as typeof db, {
        ...baseBinding,
        workMode: "planning",
      });
      const raceRecovered = await raceRecoveryAuthority.recover({
        tool: "run_paperclip_script",
        callId: "script-ro-race-recover",
        arguments: {
          code: 'return await paperclip.create_task({ idempotencyKey: "race-never", title: "Race Never" });',
        },
      });
      expect(raceRecovered).toMatchObject({
        isError: true,
        result: {
          success: false,
          contentItems: [{ type: "inputText", text: expect.stringMatching(/^paperclip_runner_script_readonly_denied:/) }],
        },
      });
      expect(await db.select().from(issues).where(eq(issues.parentId, scriptIssueId))).toHaveLength(1);
      await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, scriptIssueId));

      const recoveredTimeout = await authority.recover({
        tool: "run_paperclip_script",
        callId: "script-ro-timeout-recover",
        arguments: { readOnly: true, timeoutMs: 250, code: "while (true) {}" },
      });
      expect(recoveredTimeout).toMatchObject({
        isError: true,
        result: {
          success: false,
          contentItems: [{ type: "inputText", text: expect.stringMatching(/^paperclip_runner_script_timeout:/) }],
        },
      });
      let bridgeChecks = 0;
      const revokedAfterTimeoutAuthority = new PaperclipRunnerToolAuthority(db, {
        ...baseBinding,
        assertBridgeAuthority: async () => {
          bridgeChecks += 1;
          if (bridgeChecks >= 2) throw new Error("bridge_authority_revoked");
        },
      });
      await expect(
        revokedAfterTimeoutAuthority.recover({
          tool: "run_paperclip_script",
          callId: "script-ro-timeout-revoked-recover",
          arguments: { readOnly: true, timeoutMs: 250, code: "while (true) {}" },
        }),
      ).rejects.toThrow("bridge_authority_revoked");

      // authority.close() immediately kills an active while (true) {} child without waiting for timeout.
      const closeAuthority = new PaperclipRunnerToolAuthority(db, baseBinding);
      const closeStart = Date.now();
      setTimeout(() => closeAuthority.close(), 120);
      await expect(
        closeAuthority.execute({
          tool: "run_paperclip_script",
          callId: "script-close-abort",
          arguments: { readOnly: true, code: "while (true) {}", timeoutMs: 30_000 },
        }),
      ).rejects.toThrow("paperclip_runner_script_run_stopped");
      expect(Date.now() - closeStart).toBeLessThan(2_500);

      const closeRecoverAuthority = new PaperclipRunnerToolAuthority(db, baseBinding);
      setTimeout(() => closeRecoverAuthority.close(), 120);
      await expect(
        closeRecoverAuthority.recover({
          tool: "run_paperclip_script",
          callId: "script-close-recover-abort",
          arguments: { readOnly: true, code: "while (true) {}", timeoutMs: 30_000 },
        }),
      ).rejects.toThrow("paperclip_runner_script_run_stopped");

      // Stop signal halts script before inner dispatch (both upfront and mid-script).
      const [beforeStopRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, scriptRunId));
      await db.update(heartbeatRuns).set({
        resultJson: {
          ...(beforeStopRun?.resultJson as Record<string, unknown>),
          cancelledByActorType: "user",
          cancelledByUserId: "board-user",
        },
      }).where(eq(heartbeatRuns.id, scriptRunId));
      await expect(
        authority.execute({
          tool: "run_paperclip_script",
          callId: "script-stopped",
          arguments: { readOnly: true, code: "return await paperclip.get_task_context({});" },
        }),
      ).rejects.toThrow("paperclip_runner_script_run_stopped");
    } finally {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          controller.closeAllConnections();
          controller.close((error) => (error ? reject(error) : resolve()));
        }),
      ]);
      await db.delete(activityLog).where(eq(activityLog.companyId, scriptCompanyId));
      await db.update(issues).set({ executionRunId: null, parentId: null }).where(eq(issues.companyId, scriptCompanyId));
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, scriptCompanyId));
      await db.delete(issues).where(eq(issues.companyId, scriptCompanyId));
      await db.delete(agents).where(eq(agents.companyId, scriptCompanyId));
      await db.delete(companies).where(eq(companies.id, scriptCompanyId));
    }
  });

  it("executes restored checkpoint legacy direct MCP tool names against an upgraded catalog and preserves read-only enforcement", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "a".repeat(64));
    const cpCompanyId = randomUUID();
    const cpAgentId = randomUUID();
    const cpIssueId = randomUUID();
    const cpRunId = randomUUID();
    const readGatewayName = "mcp.app-gallery-github-a1b2c3d4:get_pull_request_files";
    const writeGatewayName = "mcp.app-gallery-github-a1b2c3d4:create_pull_request";
    const legacyReadName = legacyAssignedToolName(readGatewayName);
    const legacyWriteName = legacyAssignedToolName(writeGatewayName);
    const currentReadName = assignedToolName(readGatewayName);
    const currentWriteName = assignedToolName(writeGatewayName);

    const tempDirs: string[] = [];
    const makeTempDir = () => {
      const dir = mkdtempSync(resolve(tmpdir(), "paperclip-legacy-tool-cp-"));
      tempDirs.push(dir);
      return dir;
    };

    const bootId = randomUUID();
    const leaseOwner = randomUUID();
    const sessionId = randomUUID();
    const runnerDigest = `sha256:${"b".repeat(64)}`;
    const identity = {
      runnerInstanceId: `runner-${cpRunId}`,
      environmentLeaseId: `lease-${cpRunId}`,
      runId: cpRunId,
      normalizedSessionId: sessionId,
      turnId: `turn-${cpRunId}`,
      itemId: `item-${cpRunId}`,
    };
    const executeTool = vi.fn().mockImplementation(async (request: { tool: string; parameters: Record<string, unknown> }) => ({
      status: "completed",
      result: { executed: request.tool, parameters: request.parameters },
    }));
    const listToolsForNamedGateway = vi.fn().mockResolvedValue([
      {
        name: readGatewayName,
        displayName: "Get Pull Request Files",
        description: "Read files changed in a pull request",
        parametersSchema: { type: "object", properties: { owner: { type: "string" } } },
        risk: "read",
      },
      {
        name: writeGatewayName,
        displayName: "Create Pull Request",
        description: "Create a pull request",
        parametersSchema: { type: "object", properties: { owner: { type: "string" } } },
        risk: "write",
      },
    ]);

    const assignedMcpTools = await createAssignedMcpTools({
      gateway: { listToolsForNamedGateway, executeTool } as unknown as ToolGatewayService,
      gatewayPublicId: "restored-checkpoint-gateway",
      bearerToken: "restored-checkpoint-token",
    });

    try {
      await db.insert(companies).values({
        id: cpCompanyId,
        name: "Restored checkpoint company",
        issuePrefix: `CP${cpCompanyId.slice(0, 6).toUpperCase()}`,
        issueCounter: 1,
      });
      await db.insert(agents).values({
        id: cpAgentId,
        companyId: cpCompanyId,
        name: "Restored checkpoint agent",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "antigravity" },
        runtimeConfig: {},
        status: "active",
      });
      await db.insert(issues).values({
        id: cpIssueId,
        companyId: cpCompanyId,
        issueNumber: 1,
        identifier: `CP-${cpIssueId.slice(0, 6)}`,
        title: "Restored checkpoint task",
        status: "in_progress",
        workMode: "standard",
        assigneeAgentId: cpAgentId,
      });
      await db.insert(heartbeatRuns).values({
        id: cpRunId,
        companyId: cpCompanyId,
        agentId: cpAgentId,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: cpIssueId,
        invocationSource: "assignment",
        triggerDetail: "system",
        contextSnapshot: { issueId: cpIssueId },
      });
      await db.update(issues).set({ executionRunId: cpRunId }).where(eq(issues.id, cpIssueId));
      await db.insert(nativeRunFinalizations).values({
        runId: cpRunId,
        companyId: cpCompanyId,
        issueId: cpIssueId,
        phase: "observed",
        attempt: 0,
        controllerBootId: bootId,
        controllerPid: process.pid,
        controllerProcessStartedAt: new Date(),
        controllerGeneration: 1,
        leaseOwner,
        leaseExpiresAt: new Date(Date.now() + 3_600_000),
      });

      const savedControlPlane = new DurablePrpControlPlane({
        stateDirectory: resolve(makeTempDir(), "control-plane"),
        identity,
        expectedRunnerVersion: "0.0.1-test",
        expectedRunnerDigest: runnerDigest,
      });
      const legacyRunAttachTemplate = {
        runId: cpRunId,
        provider: { kind: "antigravity", command: "antigravity" },
        tools: [
          { name: legacyReadName, description: "Read files changed in a pull request", inputSchema: { type: "object" } },
          { name: legacyWriteName, description: "Create a pull request", inputSchema: { type: "object" } },
        ],
      };
      savedControlPlane.persistRunAttachTemplate(legacyRunAttachTemplate);
      savedControlPlane.queueCommand("run.prepare", legacyRunAttachTemplate);
      await registerNativeRunnerCheckpoint({
        db,
        binding: { companyId: cpCompanyId, issueId: cpIssueId, runId: cpRunId },
        bootId,
        authority: savedControlPlane,
      });
      await savedControlPlane.stop();

      const restored = await restoreNativeRunnerCheckpoint(
        db,
        { companyId: cpCompanyId, issueId: cpIssueId, runId: cpRunId },
        makeTempDir(),
        sessionId,
      );
      expect(restored).not.toBeNull();
      const restoredTemplate = JSON.parse(restored!.records.get("run-attach-template")!) as {
        tools: Array<{ name: string }>;
      };
      const [restoredLegacyRead, restoredLegacyWrite] = restoredTemplate.tools.map((tool) => tool.name);
      expect(restoredLegacyRead).toBe(legacyReadName);
      expect(restoredLegacyWrite).toBe(legacyWriteName);
      expect(restoredLegacyRead!.length).toBeGreaterThan(50);
      expect(restoredLegacyWrite!.length).toBeGreaterThan(50);

      const authority = new PaperclipRunnerToolAuthority(db, {
        companyId: cpCompanyId,
        agentId: cpAgentId,
        issueId: cpIssueId,
        runId: cpRunId,
        assignedMcpTools,
      });

      const advertisedNames = authority.definitions().map((tool) => String(tool.name));
      expect(advertisedNames).toEqual(expect.arrayContaining([currentReadName, currentWriteName]));
      expect(advertisedNames).not.toContain(restoredLegacyRead);
      expect(advertisedNames).not.toContain(restoredLegacyWrite);
      expect(authority.telemetryOperation(restoredLegacyRead!)).toBe("assigned_mcp_tool");

      await expect(
        authority.execute({
          tool: restoredLegacyRead!,
          callId: "restored-legacy-read-1",
          arguments: { owner: "acme" },
        }),
      ).resolves.toMatchObject({ executed: readGatewayName, parameters: { owner: "acme" } });

      await expect(
        authority.execute({
          tool: restoredLegacyWrite!,
          callId: "restored-legacy-write-1",
          arguments: { owner: "acme" },
        }),
      ).resolves.toMatchObject({ executed: writeGatewayName, parameters: { owner: "acme" } });

      await db.update(issues).set({ workMode: "planning" }).where(eq(issues.id, cpIssueId));

      await expect(
        authority.execute({
          tool: restoredLegacyRead!,
          callId: "restored-legacy-read-planning",
          arguments: { owner: "acme" },
        }),
      ).resolves.toMatchObject({ executed: readGatewayName, parameters: { owner: "acme" } });

      await expect(
        authority.execute({
          tool: restoredLegacyWrite!,
          callId: "restored-legacy-write-planning",
          arguments: { owner: "acme" },
        }),
      ).rejects.toThrow("paperclip_runner_tool_mode_denied");

      await expect(
        authority.execute({
          tool: "app_unassigned_legacy_0123456789ab",
          callId: "restored-legacy-unknown",
          arguments: {},
        }),
      ).rejects.toThrow("paperclip_runner_tool_not_advertised");
    } finally {
      assignedMcpTools.close();
      await db.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, cpRunId));
      await db.delete(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, cpRunId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, cpIssueId));
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, cpRunId));
      await db.delete(issues).where(eq(issues.id, cpIssueId));
      await db.delete(agents).where(eq(agents.id, cpAgentId));
      await db.delete(companies).where(eq(companies.id, cpCompanyId));
      await closeCheckpointDb(db, 1);
      for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

});

describe("deliverable tool location guidance", () => {
  const binding = { companyId: "company", agentId: "agent", issueId: "issue", runId: "run", workspaceRoot: "/task-workspace", apiToolsEnabled: false };
  const db = new Proxy({} as ConstructorParameters<typeof PaperclipRunnerToolAuthority>[0], {
    get() { throw new Error("Tool definitions must not query the database"); },
  });
  it.each(["local", "remote"] as const)("directs %s workspace-only deliverables to the task cwd", (executionTargetKind) => {
    const authority = new PaperclipRunnerToolAuthority(db, { ...binding, executionTargetKind,
      ...(executionTargetKind === "remote" ? { readRemoteWorkspaceFile: async () => Buffer.alloc(0) } : {}),
    });
    const tool = authority.definitions().find(tool => tool.name === "register_deliverable")!;
    const description = (tool.inputSchema as { properties: { contentRef: { description: string } } }).properties.contentRef.description;
    expect(description).toContain("get_workspace.cwd");
    expect(description).toContain("AGENT_HOME");
    expect(description).toContain("Create or copy");
  });
  it("preserves the granted-location reader contract", () => {
    const authority = new PaperclipRunnerToolAuthority(db, { ...binding, executionTargetKind: "remote", readRemoteTaskFile: async () => Buffer.alloc(0) });
    const tool = authority.definitions().find(tool => tool.name === "register_deliverable")!;
    const description = (tool.inputSchema as { properties: { contentRef: { description: string } } }).properties.contentRef.description;
    expect(description).toContain("absolute within a location granted to this task");
    expect(description).toContain("including its agent home");
  });


});
