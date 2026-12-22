import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { foundryMcpRoutes } from "../routes/foundry-mcp.js";
import {
  authenticateFoundryRunMcpToken,
  clearAllFoundryRunMcpTokensForTest,
  executeFoundryMcpJsonRpc,
  mintFoundryRunMcpToken,
  revokeFoundryRunMcpTokensForRun,
} from "../services/native-runtime/foundry-mcp-service.js";
import {
  resolvePaperclipRunnerNativeProviderInput,
  resolvePaperclipRunnerProviderProfile,
} from "../services/native-runtime/provider-profile.js";
import { resolveNativeRuntimeMode } from "../services/native-runtime/runtime-mode.js";
import { resolveNativeBilling } from "../services/native-runtime/native-session-executor.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  nativeRuntimePromptDigest,
} from "../vendor/paperclip-runner/index.js";
import {
  acquireMicrosoftFoundryCredential,
  clearAzureFoundryTokenCacheForTest,
} from "../services/native-runtime/azure-foundry-connection-resolver.js";
import * as issuesModule from "../services/issues.js";
import * as recordsModule from "../services/records.js";
import * as activityModule from "../services/activity-log.js";
import * as secretsModule from "../services/secrets.js";

describe("Microsoft Foundry Layer 2 — MCP endpoint, revocation, and runtime contracts", () => {
  beforeEach(() => {
    clearAllFoundryRunMcpTokensForTest();
    clearAzureFoundryTokenCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearAllFoundryRunMcpTokensForTest();
    clearAzureFoundryTokenCacheForTest();
  });

  it("enforces path+bearer run token auth and revokes immediately on run settlement", async () => {
    const app = express();
    app.use(express.json());
    app.use(foundryMcpRoutes({} as never));

    const runId = randomUUID();
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const minted = mintFoundryRunMcpToken({ runId, companyId, agentId, issueId });

    // Missing Authorization header fails closed with 401
    const noAuth = await request(app)
      .post(minted.urlPath)
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(noAuth.status).toBe(401);

    // Mismatched bearer token fails closed with 401
    const wrongBearer = await request(app)
      .post(minted.urlPath)
      .set("Authorization", "Bearer wrong-token")
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(wrongBearer.status).toBe(401);

    // Valid matching token initializes and lists governed Paperclip tools
    const initRes = await request(app)
      .post(minted.urlPath)
      .set("Authorization", `Bearer ${minted.token}`)
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(initRes.status).toBe(200);
    expect(initRes.body.result.serverInfo.name).toBe("paperclip-foundry-mcp");

    const listRes = await request(app)
      .post(minted.urlPath)
      .set("Authorization", `Bearer ${minted.token}`)
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const toolNames = listRes.body.result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "paperclip_get_task",
        "paperclip_comment_on_task",
        "paperclip_create_subtask",
        "paperclip_update_task_status",
        "paperclip_list_record_databases",
        "paperclip_query_records",
        "paperclip_upsert_record",
      ]),
    );

    // Immediate revocation on run settlement makes token invalid right away
    expect(revokeFoundryRunMcpTokensForRun(runId)).toBe(1);
    const afterRevoke = await request(app)
      .post(minted.urlPath)
      .set("Authorization", `Bearer ${minted.token}`)
      .send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(afterRevoke.status).toBe(401);
  });

  it("enforces strict cross-company isolation on task and record MCP tool calls", async () => {
    const companyA = randomUUID();
    const companyB = randomUUID();
    const issueA = randomUUID();
    const issueB = randomUUID();
    const agentA = randomUUID();
    const runId = randomUUID();

    const minted = mintFoundryRunMcpToken({
      runId,
      companyId: companyA,
      agentId: agentA,
      issueId: issueA,
    });
    const grant = authenticateFoundryRunMcpToken(minted.token, `Bearer ${minted.token}`)!;
    expect(grant).not.toBeNull();

    const addComment = vi.fn().mockResolvedValue({ id: "comment-1" });
    const createIssue = vi.fn().mockResolvedValue({
      id: "subtask-1",
      identifier: "PAP-99",
      title: "Follow up",
      status: "todo",
      parentId: issueA,
    });
    const updateIssue = vi.fn().mockResolvedValue({
      id: issueA,
      identifier: "PAP-1",
      status: "in_review",
    });
    const getById = vi.fn(async (ref: string) => {
      if (ref === issueA) {
        return {
          id: issueA,
          companyId: companyA,
          identifier: "PAP-1",
          title: "Company A task",
          description: "Details",
          status: "in_progress",
          priority: "high",
          parentId: null,
          projectId: null,
          assigneeAgentId: agentA,
        };
      }
      return {
        id: issueB,
        companyId: companyB,
        identifier: "OTHER-1",
        title: "Secret Company B task",
        description: "Confidential",
        status: "in_progress",
        priority: "high",
        parentId: null,
        projectId: null,
        assigneeAgentId: null,
      };
    });
    const listComments = vi.fn().mockResolvedValue([]);
    vi.spyOn(issuesModule, "issueService").mockReturnValue({
      getById,
      listComments,
      addComment,
      create: createIssue,
      update: updateIssue,
    } as never);
    const listDatabases = vi.fn().mockResolvedValue({ folders: [], databases: [] });
    vi.spyOn(recordsModule, "recordsService").mockReturnValue({
      listDatabases,
      queryRecords: vi.fn(),
      upsertRecord: vi.fn(),
    } as never);
    const logActivity = vi.spyOn(activityModule, "logActivity").mockResolvedValue(undefined as never);

    // Cross-company read must be denied
    const crossRead = await executeFoundryMcpJsonRpc({} as never, grant, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "paperclip_get_task", arguments: { issueId: issueB } },
    });
    expect((crossRead.body as { result: { isError: boolean } }).result.isError).toBe(true);

    // Cross-company comment must be denied and never call addComment
    const crossComment = await executeFoundryMcpJsonRpc({} as never, grant, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "paperclip_comment_on_task", arguments: { issueId: issueB, body: "leak" } },
    });
    expect((crossComment.body as { result: { isError: boolean } }).result.isError).toBe(true);
    expect(addComment).not.toHaveBeenCalled();

    // Same-company comment + subtask + status update succeed and log activity
    const okComment = await executeFoundryMcpJsonRpc({} as never, grant, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "paperclip_comment_on_task", arguments: { body: "Investigation complete." } },
    });
    expect((okComment.body as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    expect(addComment).toHaveBeenCalledWith(issueA, "Investigation complete.", {
      agentId: agentA,
      runId,
    });
    expect(logActivity).toHaveBeenCalled();

    const okSubtask = await executeFoundryMcpJsonRpc({} as never, grant, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "paperclip_create_subtask", arguments: { title: "Follow up" } },
    });
    expect((okSubtask.body as { result: { structuredContent: { id: string } } }).result.structuredContent.id).toBe(
      "subtask-1",
    );

    const okStatus = await executeFoundryMcpJsonRpc({} as never, grant, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "paperclip_update_task_status", arguments: { status: "in_review" } },
    });
    expect((okStatus.body as { result: { structuredContent: { status: string } } }).result.structuredContent.status).toBe(
      "in_review",
    );

    await executeFoundryMcpJsonRpc({} as never, grant, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "paperclip_list_record_databases", arguments: {} },
    });
    expect(listDatabases).toHaveBeenCalledWith(
      companyA,
      expect.objectContaining({ includeArchived: false }),
      expect.objectContaining({ actorType: "agent", agentId: agentA }),
    );
  });

  it("wires azure_foundry through provider-profile, runtime-mode, native-execution-input, and billing", () => {
    const connectionId = randomUUID();
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    const adapterConfig = {
      provider: "azure_foundry",
      connectionId,
      foundryAgentName: "triage-bot",
      foundryAgentVersion: "4",
      foundryProtocol: "responses",
      enablePaperclipMcp: true,
      maxEstimatedSessionCostUsd: 12.5,
      companyContextInstructions: "Always cite issue IDs.",
    };

    const profile = resolvePaperclipRunnerProviderProfile(adapterConfig, { companyId });
    expect(profile.provider).toBe("azure_foundry");
    expect(profile.backend).toBe("azure_foundry_agent_api");

    const mode = resolveNativeRuntimeMode({
      enabled: false,
      runtimeConfig: {},
      adapterConfig,
      agent: { id: agentId, companyId, status: "active", adapterType: "paperclip_runner" },
      issue: { id: issueId, workMode: "standard" },
      target: { kind: "local" },
      workspaceId: null,
    });
    expect(mode.kind).toBe("native");
    if (mode.kind === "native") {
      expect(mode.profile.backend).toBe("azure_foundry_agent_api");
    }

    const nativeProvider = resolvePaperclipRunnerNativeProviderInput({
      companyId,
      backend: "azure_foundry_agent_api",
      adapterConfig,
      azureFoundryConnection: {
        id: connectionId,
        projectEndpoint: "https://demo.services.ai.azure.com/api/projects/p1",
      },
    });
    expect(nativeProvider.provider).toBe("azure_foundry");

    const runtimeContextBase = {
      prompt: {
        revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
        text: PAPERCLIP_EXECUTION_PROMPT,
        digest: nativeRuntimePromptDigest(),
      },
      instructions: {
        entryPath: "AGENTS.md",
        bundle: {
          schema: NATIVE_RUNTIME_ASSET_SCHEMA,
          digest: "c".repeat(64),
          manifestDigest: "e".repeat(64),
          rootPath: "/tmp/inst",
          fileCount: 1,
          totalBytes: 10,
        },
      },
      skills: [],
      mcp: {
        assignmentSetId: "set-1",
        digest: "d".repeat(64),
        bindingId: "bind-1",
      },
    };
    const runtimeContext = {
      ...runtimeContextBase,
      aggregateDigest: canonicalNativeRuntimeContextDigest(runtimeContextBase),
    };

    const execution = buildNativeExecutionInput({
      companyId,
      runId,
      agentId,
      issue: { id: issueId, identifier: "PAP-42", title: "Triage", description: null, workMode: "standard" },
      taskPrompt: "Triage incoming bugs",
      workspace: { id: randomUUID(), cwd: "/tmp/ws", repoUrl: null, repoRef: null, branchName: null },
      normalizedSessionId: null,
      ...nativeProvider,
      completionContract: {
        id: "cc-1",
        sha256: "a".repeat(64),
        schemaVersion: "paperclip.completion-contract.v1",
        contract: { revision: "rev-1", objective: "Triage", criteria: [{ id: "c1", requirement: "Done" }] },
      },
      runtimeContext,
    });
    expect(execution.session.driverKind).toBe("azure_foundry_agent_api");
    expect(execution.provider.kind).toBe("azure_foundry");
    expect(resolveNativeBilling(execution.provider)).toEqual({
      provider: "azure_foundry",
      biller: "microsoft_foundry",
      billingType: "metered_api",
    });
  });

  it("caches Entra bearer tokens in memory to avoid hot-path OAuth round trips", async () => {
    vi.spyOn(secretsModule, "secretService").mockReturnValue({
      resolveSecretValue: vi.fn().mockResolvedValue("super-secret-sp"),
    } as never);

    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ access_token: "entra-jwt-1", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const conn = {
      id: randomUUID(),
      companyId: randomUUID(),
      name: "Foundry Prod",
      uid: "foundry-prod",
      enabled: true,
      status: "connected",
      config: {
        projectEndpoint: "https://demo.services.ai.azure.com/api/projects/p1",
        authMode: "entra_service_principal" as const,
        tenantId: randomUUID(),
        clientId: randomUUID(),
      },
      projectEndpoint: "https://demo.services.ai.azure.com/api/projects/p1",
      projectName: "p1",
      accountName: "demo",
      portalUrl: "https://ai.azure.com/foundryProject/p1",
      credentialSecretId: randomUUID(),
    };

    let now = 1_000_000;
    const first = await acquireMicrosoftFoundryCredential({} as never, conn, {
      fetcher: fetcher as never,
      nowMs: () => now,
    });
    const second = await acquireMicrosoftFoundryCredential({} as never, conn, {
      fetcher: fetcher as never,
      nowMs: () => now + 60_000,
    });

    expect(first.token).toBe("entra-jwt-1");
    expect(second.token).toBe("entra-jwt-1");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const body = String(fetcher.mock.calls[0]?.[1]?.body ?? "");
    expect(body).toContain("scope=https%3A%2F%2Fai.azure.com%2F.default");
  });
});
