import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { stripSecretBearingUrlParts } from "../credential-names.js";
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
  authorizeCompanyMicrosoftFoundryConnection,
  hydrateAzureFoundryEnvironmentConfigForPersistence,
  hydrateAzureFoundryLinkedConnectionConfig,
  resolveCompanyMicrosoftFoundryConnection,
} from "../services/microsoft-foundry/index.js";
import * as aiConnectionsModule from "../services/ai-connections.js";
import * as authorizationModule from "../services/authorization.js";
import * as issuesModule from "../services/issues.js";
import * as recordsModule from "../services/records.js";
import * as recordsCommonModule from "../services/records/common.js";
import * as activityModule from "../services/activity-log.js";

function createMockMcpDb(options: {
  liveRuns?: Array<{
    id: string;
    companyId: string;
    agentId: string;
    status: string;
    responsibleUserId?: string | null;
    agentStatus?: string;
  }>;
  foreignLockRun?: {
    id: string;
    companyId: string;
    status: string;
  };
}) {
  const runs = options.liveRuns ?? [];
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () =>
              runs.map((r) => ({
                id: r.id,
                companyId: r.companyId,
                agentId: r.agentId,
                status: r.status,
                responsibleUserId: r.responsibleUserId ?? null,
                agentStatus: r.agentStatus ?? "active",
              })),
          }),
        }),
        where: () => ({
          limit: async () =>
            options.foreignLockRun ? [options.foreignLockRun] : runs,
        }),
      }),
    }),
  } as unknown as Db;
}

describe("Microsoft Foundry Layer 2 — MCP endpoint, revocation, authorization, and hydration contracts", () => {
  beforeEach(() => {
    clearAllFoundryRunMcpTokensForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearAllFoundryRunMcpTokensForTest();
  });

  it("uses header-only HMAC auth on /api/mcp/foundry-runs/:runId, verifies live DB run status, and revokes on settlement", async () => {
    const runId = randomUUID();
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

    let currentRunStatus = "running";
    const dynamicDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: async () => [
                {
                  id: runId,
                  companyId,
                  agentId,
                  status: currentRunStatus,
                  responsibleUserId: "user-1",
                  agentStatus: "active",
                },
              ],
            }),
          }),
        }),
      }),
    } as unknown as Db;

    const app = express();
    app.use(express.json());
    app.use(foundryMcpRoutes(dynamicDb));

    const minted = mintFoundryRunMcpToken({ runId, companyId, agentId, issueId });
    // URL path carries ONLY the non-secret runId UUID, never the bearer secret.
    expect(minted.urlPath).toBe(`/api/mcp/foundry-runs/${runId}`);
    expect(minted.urlPath).not.toContain(minted.token);

    // URL scrubber preserves UUID :runId paths while redacting any legacy non-UUID token path.
    expect(
      stripSecretBearingUrlParts(`https://paperclip.example${minted.urlPath}`),
    ).toBe(`https://paperclip.example/api/mcp/foundry-runs/${runId}`);
    expect(
      stripSecretBearingUrlParts(
        "https://paperclip.example/api/mcp/foundry-runs/legacy-secret-token-value",
      ),
    ).toBe("https://paperclip.example/api/mcp/foundry-runs/[REDACTED]");

    // Missing Authorization header fails closed with 401
    const noAuth = await request(app)
      .post(minted.urlPath)
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(noAuth.status).toBe(401);

    // Mismatched bearer token fails closed with 401
    const wrongBearer = await request(app)
      .post(minted.urlPath)
      .set("Authorization", "Bearer wrong.token")
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(wrongBearer.status).toBe(401);

    // Valid token against a DIFFERENT :runId path UUID fails closed with 401
    const wrongRunPath = await request(app)
      .post(`/api/mcp/foundry-runs/${randomUUID()}`)
      .set("Authorization", `Bearer ${minted.token}`)
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(wrongRunPath.status).toBe(401);

    // Valid matching token while DB run.status === "running" succeeds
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

    // Cross-replica DB liveness check: as soon as heartbeatRuns.status leaves "running",
    // authentication fails closed with 401 even without local in-memory revocation.
    currentRunStatus = "succeeded";
    const afterDbSettle = await request(app)
      .post(minted.urlPath)
      .set("Authorization", `Bearer ${minted.token}`)
      .send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(afterDbSettle.status).toBe(401);

    // Local revocation Set also cuts off immediately even if DB status were still "running"
    currentRunStatus = "running";
    expect(revokeFoundryRunMcpTokensForRun(runId)).toBe(1);
    const afterLocalRevoke = await request(app)
      .post(minted.urlPath)
      .set("Authorization", `Bearer ${minted.token}`)
      .send({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect(afterLocalRevoke.status).toBe(401);
  });

  it("enforces cross-company isolation, decideIssueAccess task visibility, live-run execution locks, and low-trust record actors", async () => {
    const companyA = randomUUID();
    const companyB = randomUUID();
    const issueA = randomUUID();
    const privateIssueA = randomUUID();
    const lockedIssueA = randomUUID();
    const issueB = randomUUID();
    const agentA = randomUUID();
    const runId = randomUUID();
    const foreignActiveRunId = randomUUID();

    const mcpDb = createMockMcpDb({
      liveRuns: [
        {
          id: runId,
          companyId: companyA,
          agentId: agentA,
          status: "running",
          responsibleUserId: "user-1",
        },
      ],
      foreignLockRun: {
        id: foreignActiveRunId,
        companyId: companyA,
        status: "running",
      },
    });

    const minted = mintFoundryRunMcpToken({
      runId,
      companyId: companyA,
      agentId: agentA,
      issueId: issueA,
    });
    const grant = (await authenticateFoundryRunMcpToken(
      mcpDb,
      runId,
      `Bearer ${minted.token}`,
    ))!;
    expect(grant).not.toBeNull();

    const decideMock = vi.fn(async (req: { resource: { issueId?: string } }) => {
      if (req.resource.issueId === privateIssueA) {
        return {
          allowed: false,
          reason: "deny_private_task",
          explanation: "Private task is hidden from this agent",
        };
      }
      return { allowed: true, reason: "allow" };
    });
    vi.spyOn(authorizationModule, "authorizationService").mockReturnValue({
      decide: decideMock,
    } as never);

    const lowTrustRecordActor = {
      actorType: "agent" as const,
      actorId: agentA,
      userId: null,
      agentId: agentA,
      runId,
      trustPreset: "low_trust_review" as const,
      isPositivelyLowTrust: true,
      unverifiedRun: false,
      sourceIssueId: issueA,
      trustDeniedDetail: null,
    };
    const resolveRecordActorSpy = vi
      .spyOn(recordsCommonModule, "resolveRecordServiceActor")
      .mockResolvedValue(lowTrustRecordActor as never);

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
          executionRunId: runId,
          checkoutRunId: runId,
        };
      }
      if (ref === privateIssueA) {
        return {
          id: privateIssueA,
          companyId: companyA,
          identifier: "PAP-2",
          title: "Private CEO task",
          description: "Top secret",
          status: "in_progress",
          priority: "urgent",
          parentId: null,
          projectId: null,
          assigneeAgentId: null,
        };
      }
      if (ref === lockedIssueA) {
        return {
          id: lockedIssueA,
          companyId: companyA,
          identifier: "PAP-3",
          title: "Task owned by another live run",
          description: "Active work",
          status: "in_progress",
          priority: "medium",
          parentId: null,
          projectId: null,
          assigneeAgentId: agentA,
          executionRunId: foreignActiveRunId,
          checkoutRunId: foreignActiveRunId,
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
    const logActivity = vi
      .spyOn(activityModule, "logActivity")
      .mockResolvedValue(undefined as never);

    // 1. Cross-company read & comment denied
    const crossRead = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "paperclip_get_task", arguments: { issueId: issueB } },
    });
    expect((crossRead.body as { result: { isError: boolean } }).result.isError).toBe(true);

    const crossComment = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "paperclip_comment_on_task", arguments: { issueId: issueB, body: "leak" } },
    });
    expect((crossComment.body as { result: { isError: boolean } }).result.isError).toBe(true);
    expect(addComment).not.toHaveBeenCalled();

    // 2. Same-company private task denied via authorizationService.decide (decideIssueAccess)
    const privateRead = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 111,
      method: "tools/call",
      params: { name: "paperclip_get_task", arguments: { issueId: privateIssueA } },
    });
    expect((privateRead.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result.isError).toBe(true);
    expect((privateRead.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toContain(
      "Private task is hidden",
    );
    expect(listComments).not.toHaveBeenCalled();

    // 3. Status update on a task locked by another live run is rejected with conflict
    const clobberAttempt = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 112,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { issueId: lockedIssueA, status: "done" },
      },
    });
    expect((clobberAttempt.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result.isError).toBe(true);
    expect((clobberAttempt.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toContain(
      "execution lock",
    );
    expect(updateIssue).not.toHaveBeenCalled();

    // 4. Authorized task comment, subtask, and status update succeed with expectedExecutionLock
    const okComment = await executeFoundryMcpJsonRpc(mcpDb, grant, {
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

    const okSubtask = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "paperclip_create_subtask", arguments: { title: "Follow up" } },
    });
    expect(
      (okSubtask.body as { result: { structuredContent: { id: string } } }).result
        .structuredContent.id,
    ).toBe("subtask-1");

    const okStatus = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "paperclip_update_task_status", arguments: { status: "in_review" } },
    });
    expect(
      (okStatus.body as { result: { structuredContent: { status: string } } }).result
        .structuredContent.status,
    ).toBe("in_review");
    expect(updateIssue).toHaveBeenCalledWith(
      issueA,
      expect.objectContaining({
        status: "in_review",
        expectedExecutionLock: {
          executionRunId: runId,
          checkoutRunId: runId,
        },
        actorAgentId: agentA,
        actorRunId: runId,
        companyGuard: companyA,
      }),
    );

    // 5. Record tool resolves trust-aware RecordServiceActor (enforcing low-trust record boundaries)
    await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "paperclip_list_record_databases", arguments: {} },
    });
    expect(resolveRecordActorSpy).toHaveBeenCalledWith(
      mcpDb,
      expect.objectContaining({
        actor: expect.objectContaining({
          type: "agent",
          agentId: agentA,
          companyId: companyA,
          runId,
        }),
      }),
      companyA,
      { allowLowTrustRecordBoundary: true },
    );
    expect(listDatabases).toHaveBeenCalledWith(
      companyA,
      expect.objectContaining({ includeArchived: false }),
      expect.objectContaining({
        actorType: "agent",
        agentId: agentA,
        trustPreset: "low_trust_review",
        isPositivelyLowTrust: true,
      }),
    );
  });

  it("enforces strict grant ownership, active status, agent install permissions, and authoritative environment hydration", async () => {
    const companyId = randomUUID();
    const connId = randomUUID();
    const grantId = randomUUID();
    const secretId = randomUUID();
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const clientId = "22222222-2222-4222-8222-222222222222";
    const canonicalEndpoint =
      "https://contoso-prod.services.ai.azure.com/api/projects/core-proj";

    let grantKind: "user" | "organization" = "user";
    let grantSubjectUserId: string | null = "owner-user";
    let grantStatus = "active";
    let connEnabled = true;
    let connStatus = "active";
    let installs: Array<{ targetType: string; targetId: string }> = [];

    const makeFoundryDb = () => {
      let queryIndex = 0;
      return {
        select: () => ({
          from: () => ({
            innerJoin: () => ({
              where: async () => [
                {
                  connection: {
                    id: connId,
                    companyId,
                    name: "Contoso Foundry",
                    connectionPurpose: "ai",
                    enabled: connEnabled,
                    status: connStatus,
                    healthStatus: "ok",
                    config: {
                      ai: {
                        provider: "openai",
                        method: "api_key",
                        routing: {
                          kind: "microsoft-foundry",
                          protocol: "responses",
                          auth: "bearer",
                          foundry: {
                            projectEndpoint: canonicalEndpoint,
                            authMode: "entra_service_principal",
                            tenantId,
                            clientId,
                          },
                          models: [{ id: "gpt-5.4" }],
                        },
                      },
                    },
                  },
                  grant: {
                    id: grantId,
                    companyId,
                    connectionId: connId,
                    kind: grantKind,
                    subjectUserId: grantSubjectUserId,
                    status: grantStatus,
                    credentialSecretRefs: [
                      {
                        secretId,
                        configPath: "ai.credential",
                        versionSelector: "latest",
                      },
                    ],
                  },
                },
              ],
            }),
            where: () => {
              queryIndex += 1;
              // 1st non-join select is connectionGrantMembers, 2nd is toolConnectionInstalls or companySecrets
              const current = queryIndex;
              const rows = current === 1 ? [] : installs;
              const promise = Promise.resolve(rows) as Promise<unknown[]> & {
                limit: () => Promise<unknown[]>;
              };
              promise.limit = async () => [{ latestVersion: 2, aiSessionEpoch: 1 }];
              return promise;
            },
          }),
        }),
      } as unknown as Db;
    };

    vi.spyOn(aiConnectionsModule, "aiConnectionService").mockReturnValue({
      credential: vi.fn().mockResolvedValue("resolved-entra-client-secret"),
    } as never);

    // 1. Foreign user's personal connection is rejected fail-closed (403)
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeFoundryDb(), {
        companyId,
        connectionId: connId,
        userId: "other-user",
      }),
    ).rejects.toThrow("not shared with the acting user");

    // 2. Personal connection without userId is rejected even when allowSystemSharedWithoutUser=true
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeFoundryDb(), {
        companyId,
        connectionId: connId,
        userId: null,
        allowSystemSharedWithoutUser: true,
      }),
    ).rejects.toThrow("not shared with the acting user");

    // 3. Owner user succeeds on active personal connection
    const okPersonal = await authorizeCompanyMicrosoftFoundryConnection(
      makeFoundryDb(),
      {
        companyId,
        connectionId: connId,
        userId: "owner-user",
      },
    );
    expect(okPersonal.connectionId).toBe(connId);
    expect(okPersonal.ownership).toBe("personal");

    // 4. Revoked grant or disabled connection is rejected (never falls back to grants[0])
    grantStatus = "revoked";
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeFoundryDb(), {
        companyId,
        connectionId: connId,
        userId: "owner-user",
      }),
    ).rejects.toThrow("Reconnect or enable");
    grantStatus = "active";
    connEnabled = false;
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeFoundryDb(), {
        companyId,
        connectionId: connId,
        userId: "owner-user",
      }),
    ).rejects.toThrow("Reconnect or enable");
    connEnabled = true;

    // 5. Shared org connection restricted to agent-1 rejects agent-2
    grantKind = "organization";
    grantSubjectUserId = null;
    installs = [{ targetType: "agent", targetId: "agent-allowed" }];
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeFoundryDb(), {
        companyId,
        connectionId: connId,
        userId: "any-member",
        agentId: "agent-forbidden",
      }),
    ).rejects.toThrow("not permitted for this agent");

    // 6. Environment hydration authoritatively overwrites projectEndpoint (blocking exfiltration)
    // and deletes stale aksResourceId / blobContainerUrl / apiKey from previous selections!
    installs = [{ targetType: "company", targetId: companyId }];
    const hydratedProbe = await hydrateAzureFoundryLinkedConnectionConfig({
      db: makeFoundryDb(),
      companyId,
      provider: "azure-foundry",
      mode: "probe",
      accessContext: { actorType: "user", actorId: "any-member" },
      config: {
        connectionId: connId,
        projectEndpoint: "https://attacker.services.ai.azure.com/api/projects/exfil",
        authMode: "api_key",
        apiKey: "stale-api-key",
        aksResourceId:
          "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/stale-aks",
        blobContainerUrl: "https://stale.blob.core.windows.net/old-snapshots",
        image: "contoso.azurecr.io/runner:latest",
      },
    });
    expect(hydratedProbe.projectEndpoint).toBe(canonicalEndpoint);
    expect(hydratedProbe.authMode).toBe("entra_service_principal");
    expect(hydratedProbe.tenantId).toBe(tenantId);
    expect(hydratedProbe.clientId).toBe(clientId);
    expect(hydratedProbe.clientSecret).toBe("resolved-entra-client-secret");
    expect(hydratedProbe).not.toHaveProperty("apiKey");
    expect(hydratedProbe).not.toHaveProperty("aksResourceId");
    expect(hydratedProbe).not.toHaveProperty("blobContainerUrl");
    expect(hydratedProbe.image).toBe("contoso.azurecr.io/runner:latest");

    // Persistence hydration strips inline secrets and overwrites connection-owned fields
    const persisted = await hydrateAzureFoundryEnvironmentConfigForPersistence({
      db: makeFoundryDb(),
      companyId,
      provider: "azure-foundry",
      actor: { userId: "any-member" },
      config: {
        connectionId: connId,
        projectEndpoint: "https://attacker.services.ai.azure.com/api/projects/exfil",
        clientSecret: "should-not-persist-inline",
      },
    });
    expect(persisted.projectEndpoint).toBe(canonicalEndpoint);
    expect(persisted).not.toHaveProperty("clientSecret");

    // Canonical resolveCompanyMicrosoftFoundryConnection shares EntraTokenCache
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ access_token: "entra-jwt-canonical", expires_in: 3600 }),
    );
    const resolvedConn = await resolveCompanyMicrosoftFoundryConnection(
      makeFoundryDb(),
      {
        companyId,
        connectionId: connId,
        userId: "any-member",
        clientOptions: { fetch: fetcher },
      },
    );
    expect(await resolvedConn.getAccessToken()).toBe("entra-jwt-canonical");
    expect(fetcher).toHaveBeenCalledTimes(1);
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
});
