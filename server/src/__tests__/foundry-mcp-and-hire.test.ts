import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  agents,
  environmentLeases,
  environments,
  heartbeatRuns,
  sandboxCreationOperations,
  toolConnectionInstalls,
  type Db,
} from "@paperclipai/db";
import {
  azureFoundryRunnerAgentConfigSchema,
  isValidMicrosoftFoundryPortalUrl,
  sanitizeMicrosoftFoundryPortalUrl,
} from "@paperclipai/shared";
import { normalizePaperclipRunnerAdapterConfig } from "@paperclipai/adapter-utils/server-utils";
import { stripSecretBearingUrlParts } from "../credential-names.js";
import { foundryMcpRoutes } from "../routes/foundry-mcp.js";
import { prepareAzureFoundryRuntime } from "../services/native-runtime/azure-foundry-runtime.js";
import { initializeAgentHire } from "../services/agent-hiring.js";
import * as agentFileDurabilityModule from "../services/agent-file-durability.js";
import * as agentIdentityModule from "../services/agent-identity.js";
import * as agentCredentialsModule from "../services/agent-credentials.js";
import {
  applyDeferredFoundryMcpCompletion,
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
import { resolveNativeBlockerOwner } from "../services/native-runtime/blocker-owner.js";
import { nativeBlockerUserId } from "../services/native-runtime/native-blocker-owner.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import {
  NATIVE_RUNTIME_ASSET_SCHEMA,
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  nativeRuntimePromptDigest,
  validatePrpStructuredRunResult,
  type PrpStructuredRunResult,
  type PrpTerminalState,
} from "../vendor/paperclip-runner/index.js";
import {
  authorizeCompanyMicrosoftFoundryConnection,
  FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY,
  hydrateAzureFoundryEnvironmentConfigForPersistence,
  hydrateAzureFoundryLinkedConnectionConfig,
  isLoopbackFoundryEndpointAllowedForTest,
  resolveCompanyMicrosoftFoundryConnection,
  stampPersistedFoundryBindingAuthority,
} from "../services/microsoft-foundry/index.js";
import * as configFileModule from "../config-file.js";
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
    update: () => ({
      set: () => ({
        where: async () => runs.map((r) => ({ id: r.id })),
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

    const blockedAssigneeId = randomUUID();
    const decideMock = vi.fn(
      async (req: {
        action: string;
        resource: { issueId?: string | null; assigneeAgentId?: string | null };
      }) => {
        if (req.resource.issueId === privateIssueA) {
          return {
            allowed: false,
            reason: "deny_private_task",
            explanation: "Private task is hidden from this agent",
          };
        }
        if (
          req.action === "tasks:assign" &&
          req.resource.assigneeAgentId === blockedAssigneeId
        ) {
          return {
            allowed: false,
            reason: "deny_low_trust_assign",
            explanation:
              "Low-trust agent cannot assign subtasks outside its trust group",
          };
        }
        return { allowed: true, reason: "allow" };
      },
    );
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
    const upsertRecord = vi.fn().mockResolvedValue({
      record: { id: randomUUID(), recordKey: "k-md", title: "Markdown Row" },
      created: true,
    });
    vi.spyOn(recordsModule, "recordsService").mockReturnValue({
      listDatabases,
      queryRecords: vi.fn(),
      upsertRecord,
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
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "in_review", comment: "Ready for review after checks" },
      },
    });
    expect(
      (
        okStatus.body as {
          result: {
            structuredContent: {
              status: string;
              deferredUntilTurnCompletion?: boolean;
            };
          };
        }
      ).result.structuredContent,
    ).toMatchObject({
      status: "in_review",
      deferredUntilTurnCompletion: true,
    });
    // Live native run MUST NOT call issuesSvc.update on its own bound task mid-turn
    // (which would clear executionRunId/checkoutRunId and trigger native_session_lease_lost).
    expect(updateIssue).not.toHaveBeenCalled();
    // Because the status note differs from okComment's body, both distinct comments are preserved;
    // repeating an identical status note is deduplicated.
    expect(addComment).toHaveBeenCalledTimes(2);
    await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 140,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "in_review", comment: "Ready for review after checks" },
      },
    });
    expect(addComment).toHaveBeenCalledTimes(2);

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

    // 6. paperclip_create_subtask enforces tasks:assign and blocks unauthorized assigneeAgentId
    createIssue.mockClear();
    const blockedAssignSubtask = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "paperclip_create_subtask",
        arguments: {
          title: "Escalate outside trust group",
          assigneeAgentId: blockedAssigneeId,
        },
      },
    });
    expect(
      (
        blockedAssignSubtask.body as {
          result: { isError: boolean; content: Array<{ text: string }> };
        }
      ).result.isError,
    ).toBe(true);
    expect(
      (
        blockedAssignSubtask.body as {
          result: { content: Array<{ text: string }> };
        }
      ).result.content[0]?.text,
    ).toContain("outside its trust group");
    expect(createIssue).not.toHaveBeenCalled();

    // 7. Read-only workMode ("ask" and "planning") filters out write tools in tools/list and blocks mutating tools/call
    for (const roMode of ["ask", "planning"] as const) {
      const roGrant = { ...grant, workMode: roMode };
      const roToolsResp = await executeFoundryMcpJsonRpc(mcpDb, roGrant, {
        jsonrpc: "2.0",
        id: 17,
        method: "tools/list",
      });
      const roToolNames = (
        roToolsResp.body as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(roToolNames).toEqual([
        "paperclip_get_task",
        "paperclip_list_record_databases",
        "paperclip_query_records",
      ]);

      for (const mutatingTool of [
        { name: "paperclip_comment_on_task", arguments: { body: "mutate" } },
        { name: "paperclip_update_task_status", arguments: { status: "done" } },
        { name: "paperclip_create_subtask", arguments: { title: "child" } },
        {
          name: "paperclip_upsert_record",
          arguments: { database: "ops/items", recordKey: "k1", title: "Row 1" },
        },
      ]) {
        const deniedMutate = await executeFoundryMcpJsonRpc(mcpDb, roGrant, {
          jsonrpc: "2.0",
          id: 18,
          method: "tools/call",
          params: mutatingTool,
        });
        expect(
          (
            deniedMutate.body as {
              result: { isError: boolean; content: Array<{ text: string }> };
            }
          ).result.isError,
        ).toBe(true);
        expect(
          (
            deniedMutate.body as {
              result: { content: Array<{ text: string }> };
            }
          ).result.content[0]?.text,
        ).toContain(`read-only "${roMode}" work mode`);
      }
    }

    // 7b. Standard work mode forwards documentBody as body into recordsSvc.upsertRecord!
    const upsertMdRes = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 179,
      method: "tools/call",
      params: {
        name: "paperclip_upsert_record",
        arguments: {
          database: "ops/items",
          recordKey: "k-md",
          title: "Markdown Row",
          properties: { status: "open" },
          documentBody: "## Summary\nFoundry findings",
        },
      },
    });
    expect(
      (upsertMdRes.body as { result: { isError?: boolean } }).result.isError,
    ).toBeUndefined();
    expect(upsertRecord).toHaveBeenCalledWith(
      companyA,
      "ops/items",
      expect.objectContaining({
        recordKey: "k-md",
        title: "Markdown Row",
        properties: { status: "open" },
        body: "## Summary\nFoundry findings",
        issueIds: [issueA],
      }),
      expect.objectContaining({ sourceIssueId: issueA }),
    );

    // 8. skill_test runs propagate keyScope={kind:"skill_test",issueId}, expose ONLY paperclip_get_task on own task, and block other tasks + writes
    const skillTestDb = createMockMcpDb({
      liveRuns: [
        {
          id: runId,
          companyId: companyA,
          agentId: agentA,
          status: "running",
          responsibleUserId: "user-1",
          contextSnapshot: { paperclipSkillTest: true },
        } as never,
      ],
    });
    // Ensure mock DB includes contextSnapshot when authenticating
    const skillTestSelectDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: async () => [
                {
                  id: runId,
                  companyId: companyA,
                  agentId: agentA,
                  status: "running",
                  responsibleUserId: "user-1",
                  contextSnapshot: { paperclipSkillTest: true },
                  agentStatus: "active",
                },
              ],
            }),
          }),
        }),
      }),
    } as unknown as Db;
    void skillTestDb;

    const skillTestGrant = (await authenticateFoundryRunMcpToken(
      skillTestSelectDb,
      runId,
      `Bearer ${minted.token}`,
    ))!;
    expect(skillTestGrant.keyScope).toEqual({
      kind: "skill_test",
      issueId: issueA,
    });

    const skillTestToolsResp = await executeFoundryMcpJsonRpc(
      mcpDb,
      skillTestGrant,
      {
        jsonrpc: "2.0",
        id: 19,
        method: "tools/list",
      },
    );
    expect(
      (
        skillTestToolsResp.body as {
          result: { tools: Array<{ name: string }> };
        }
      ).result.tools.map((t) => t.name),
    ).toEqual(["paperclip_get_task"]);

    // Reading own harness task succeeds and forwards keyScope on AuthorizationActor
    decideMock.mockClear();
    const ownSkillTestRead = await executeFoundryMcpJsonRpc(
      mcpDb,
      skillTestGrant,
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "paperclip_get_task", arguments: {} },
      },
    );
    expect(
      (ownSkillTestRead.body as { result: { isError?: boolean } }).result
        .isError,
    ).toBeUndefined();
    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({
          keyScope: { kind: "skill_test", issueId: issueA },
        }),
      }),
    );

    // Reading another task in the same company or calling any write/record tool is blocked in skill_test
    const foreignSkillTestRead = await executeFoundryMcpJsonRpc(
      mcpDb,
      skillTestGrant,
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "paperclip_get_task",
          arguments: { issueId: lockedIssueA },
        },
      },
    );
    expect(
      (foreignSkillTestRead.body as { result: { isError: boolean } }).result
        .isError,
    ).toBe(true);

    for (const forbiddenSkillTestTool of [
      { name: "paperclip_comment_on_task", arguments: { body: "nope" } },
      { name: "paperclip_update_task_status", arguments: { status: "done" } },
      { name: "paperclip_create_subtask", arguments: { title: "nope" } },
      { name: "paperclip_list_record_databases", arguments: {} },
      {
        name: "paperclip_upsert_record",
        arguments: { database: "ops/items", recordKey: "k1", title: "Row" },
      },
    ]) {
      const res = await executeFoundryMcpJsonRpc(mcpDb, skillTestGrant, {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: forbiddenSkillTestTool,
      });
      expect(
        (res.body as { result: { isError: boolean } }).result.isError,
      ).toBe(true);
    }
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

    // 7. Saved-environment Test (probeMode + actorUserId) and creation-recovery cleanup (heartbeatRunId)
    //    succeed on personal connections, while anonymous runtime/cleanup without probe/runId fails closed!
    grantKind = "user";
    grantSubjectUserId = "owner-user";
    installs = [];
    const validRunId = randomUUID();
    const savedEnvId = randomUUID();
    const probeLeaseId = randomUUID();
    const probeCreationOpId = randomUUID();
    const syntheticProbeRunId = randomUUID();

    // Verify client-supplied foundryConnectionBoundByUserId is always stripped and replaced with authenticated actorUserId
    const stampedPersisted = stampPersistedFoundryBindingAuthority(
      {
        provider: "azure-foundry",
        connectionId: connId,
        [FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY]: "forged-other-user",
      },
      {
        provider: "azure-foundry",
        actorUserId: "owner-user",
      },
    );
    expect(stampedPersisted[FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY]).toBe(
      "owner-user",
    );

    const makePersistedRuntimeDb = (opts: {
      withLiveRun?: boolean;
      persistedEnv?: boolean;
      persistedLease?: boolean;
      persistedCreationOp?: boolean;
      grantMode?: "personal" | "audience_org";
    }) =>
      ({
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({
              where: async () => [
                {
                  connection: {
                    id: connId,
                    companyId,
                    name: "Owner Personal Foundry",
                    connectionPurpose: "ai",
                    enabled: true,
                    status: "active",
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
                            authMode: "api_key",
                          },
                          models: [{ id: "gpt-5.4" }],
                        },
                      },
                    },
                  },
                  grant:
                    opts.grantMode === "audience_org"
                      ? {
                          id: grantId,
                          companyId,
                          connectionId: connId,
                          kind: "organization",
                          subjectUserId: null,
                          status: "active",
                          credentialSecretRefs: [
                            {
                              secretId,
                              configPath: "ai.credential",
                              versionSelector: "latest",
                            },
                          ],
                        }
                      : {
                          id: grantId,
                          companyId,
                          connectionId: connId,
                          kind: "user",
                          subjectUserId: "owner-user",
                          status: "active",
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
              const audienceRows =
                opts.grantMode === "audience_org"
                  ? [
                      {
                        grantId,
                        subjectType: "user",
                        subjectId: "owner-user",
                      },
                    ]
                  : [];
              return Object.assign(Promise.resolve(audienceRows as unknown[]), {
                limit: async () => {
                  if (table === environments) {
                    return opts.persistedEnv
                      ? [
                          {
                            id: savedEnvId,
                            driver: "sandbox",
                            config: stampedPersisted,
                          },
                        ]
                      : [];
                  }
                  if (table === environmentLeases) {
                    return opts.persistedLease
                      ? [
                          {
                            id: probeLeaseId,
                            companyId,
                            environmentId: savedEnvId,
                            metadata: stampedPersisted,
                          },
                        ]
                      : [];
                  }
                  if (table === sandboxCreationOperations) {
                    return opts.persistedCreationOp
                      ? [
                          {
                            id: probeCreationOpId,
                            companyId,
                            config: stampedPersisted,
                          },
                        ]
                      : [];
                  }
                  // heartbeatRuns or companySecrets
                  if (opts.withLiveRun) {
                    return [
                      {
                        id: validRunId,
                        responsibleUserId: "owner-user",
                        agentId: null,
                        latestVersion: 1,
                        aiSessionEpoch: 1,
                      },
                    ];
                  }
                  return [];
                },
              });
            },
          }),
        }),
      }) as unknown as Db;

    // 1. Unpersisted anonymous runtime call (neither saved DB row nor valid heartbeatRunId) fails closed (403)
    await expect(
      hydrateAzureFoundryLinkedConnectionConfig({
        db: makePersistedRuntimeDb({}),
        companyId,
        provider: "azure-foundry",
        mode: "runtime",
        runtimeContext: { consumerId: savedEnvId },
        config: { connectionId: connId },
      }),
    ).rejects.toThrow("not shared with the acting user");

    // 2. Saved persisted environment (POST /environments/:id/probe, qualifyAgentRunner, sandboxBinding) succeeds
    // for BOTH personal connections bound by owner-user AND audience-scoped org connections without actorUserId/runId!
    for (const grantMode of ["personal", "audience_org"] as const) {
      const savedEnvHydrated = await hydrateAzureFoundryLinkedConnectionConfig({
        db: makePersistedRuntimeDb({ persistedEnv: true, grantMode }),
        companyId,
        provider: "azure-foundry",
        mode: "runtime",
        runtimeContext: { consumerId: savedEnvId },
        config: { connectionId: connId },
      });
      expect(savedEnvHydrated.projectEndpoint).toBe(canonicalEndpoint);
      expect(savedEnvHydrated.apiKey).toBe("resolved-entra-client-secret");
      expect(savedEnvHydrated).not.toHaveProperty(
        FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY,
      );
    }

    // 3. Probe-lease release & pending_cleanup reaper succeed via persisted environment_leases row even if environment changed
    const probeLeaseCleanupHydrated =
      await hydrateAzureFoundryLinkedConnectionConfig({
        db: makePersistedRuntimeDb({
          persistedEnv: false,
          persistedLease: true,
        }),
        companyId,
        provider: "azure-foundry",
        mode: "cleanup",
        runtimeContext: {
          consumerId: "sandbox-cleanup",
          leaseId: probeLeaseId,
        },
        config: { connectionId: connId },
      });
    expect(probeLeaseCleanupHydrated.projectEndpoint).toBe(canonicalEndpoint);
    expect(probeLeaseCleanupHydrated.apiKey).toBe(
      "resolved-entra-client-secret",
    );

    // 4. Ad-hoc probe sandbox creation-recovery cleanup (synthetic operation.runId + persisted creationOperationId) succeeds
    const probeCreationRecoveryHydrated =
      await hydrateAzureFoundryLinkedConnectionConfig({
        db: makePersistedRuntimeDb({
          withLiveRun: false,
          persistedCreationOp: true,
        }),
        companyId,
        provider: "azure-foundry",
        mode: "cleanup",
        runtimeContext: {
          consumerId: "sandbox-cleanup",
          heartbeatRunId: syntheticProbeRunId,
          creationOperationId: probeCreationOpId,
        },
        config: { connectionId: connId },
      });
    expect(probeCreationRecoveryHydrated.projectEndpoint).toBe(
      canonicalEndpoint,
    );
    expect(probeCreationRecoveryHydrated.apiKey).toBe(
      "resolved-entra-client-secret",
    );

    // 5. Live task-run execution / cleanup with verified heartbeatRunId resolves responsibleUserId and succeeds
    const liveRunHydrated = await hydrateAzureFoundryLinkedConnectionConfig({
      db: makePersistedRuntimeDb({ withLiveRun: true }),
      companyId,
      provider: "azure-foundry",
      mode: "cleanup",
      runtimeContext: {
        consumerId: "sandbox-cleanup",
        heartbeatRunId: validRunId,
      },
      config: { connectionId: connId },
    });
    expect(liveRunHydrated.projectEndpoint).toBe(canonicalEndpoint);
    expect(liveRunHydrated.apiKey).toBe("resolved-entra-client-secret");
  });

  it("persists toolConnectionInstalls when hiring Foundry agents on agent-restricted shared or personal connections so runtime authorization succeeds", async () => {
    const companyId = randomUUID();
    const sharedConnId = randomUUID();
    const personalConnId = randomUUID();
    const sharedGrantId = randomUUID();
    const personalGrantId = randomUUID();
    const secretId = randomUUID();
    const existingOtherAgentId = randomUUID();
    const ownerUserId = "board-owner-1";
    const endpoint =
      "https://contoso-prod.services.ai.azure.com/api/projects/core-proj";

    // Both connections start installed ONLY on `existingOtherAgentId` (NO company-wide install!).
    const persistedInstalls: Array<{
      companyId: string;
      connectionId: string;
      targetType: string;
      targetId: string;
      createdByUserId: string | null;
    }> = [
      {
        companyId,
        connectionId: sharedConnId,
        targetType: "agent",
        targetId: existingOtherAgentId,
        createdByUserId: ownerUserId,
      },
      {
        companyId,
        connectionId: personalConnId,
        targetType: "agent",
        targetId: existingOtherAgentId,
        createdByUserId: ownerUserId,
      },
    ];

    const connections = new Map([
      [
        sharedConnId,
        {
          connection: {
            id: sharedConnId,
            companyId,
            name: "Restricted Shared Foundry",
            connectionPurpose: "ai",
            enabled: true,
            status: "active",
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
                    projectEndpoint: endpoint,
                    authMode: "api_key",
                  },
                  models: [],
                },
              },
            },
          },
          grant: {
            id: sharedGrantId,
            companyId,
            connectionId: sharedConnId,
            kind: "organization",
            subjectUserId: null,
            status: "active",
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
      [
        personalConnId,
        {
          connection: {
            id: personalConnId,
            companyId,
            name: "Owner Personal Foundry",
            connectionPurpose: "ai",
            enabled: true,
            status: "active",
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
                    projectEndpoint: endpoint,
                    authMode: "api_key",
                  },
                  models: [],
                },
              },
            },
          },
          grant: {
            id: personalGrantId,
            companyId,
            connectionId: personalConnId,
            kind: "user",
            subjectUserId: ownerUserId,
            status: "active",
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
    ]);

    let activeConnFilterId = sharedConnId;
    let activeRunResponsibleUserId: string | null = null;
    const activeRunId = randomUUID();

    const makeStatefulDb = () =>
      ({
        insert: () => ({
          values: (rows: unknown) => ({
            onConflictDoNothing: async () => {
              const items = Array.isArray(rows) ? rows : [rows];
              for (const item of items) {
                const rec = item as {
                  companyId?: string;
                  connectionId?: string;
                  targetType?: string;
                  targetId?: string;
                  createdByUserId?: string | null;
                };
                if (rec.connectionId && rec.targetType && rec.targetId) {
                  const exists = persistedInstalls.some(
                    (i) =>
                      i.companyId === rec.companyId &&
                      i.connectionId === rec.connectionId &&
                      i.targetType === rec.targetType &&
                      i.targetId === rec.targetId,
                  );
                  if (!exists) {
                    persistedInstalls.push({
                      companyId: rec.companyId ?? companyId,
                      connectionId: rec.connectionId,
                      targetType: rec.targetType,
                      targetId: rec.targetId,
                      createdByUserId: rec.createdByUserId ?? null,
                    });
                  }
                }
              }
            },
          }),
        }),
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({
              where: async () => {
                const found = connections.get(activeConnFilterId);
                return found ? [found] : [];
              },
            }),
            where: () => {
              const rows: unknown[] =
                table === toolConnectionInstalls
                  ? persistedInstalls.filter(
                      (i) => i.connectionId === activeConnFilterId,
                    )
                  : [];
              return Object.assign(Promise.resolve(rows), {
                limit: async () => [
                  {
                    id: activeRunId,
                    responsibleUserId: activeRunResponsibleUserId,
                    latestVersion: 1,
                    aiSessionEpoch: 1,
                  },
                ],
              });
            },
          }),
        }),
      }) as unknown as Db;

    vi.spyOn(aiConnectionsModule, "aiConnectionService").mockReturnValue({
      credential: vi.fn().mockResolvedValue("foundry-api-key-secret"),
    } as never);

    // Before hiring/installing, a new agent ID is DENIED at runtime on both restricted connections!
    const hiredSharedAgentId = randomUUID();
    const hiredPersonalAgentId = randomUUID();

    activeConnFilterId = sharedConnId;
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeStatefulDb(), {
        companyId,
        connectionId: sharedConnId,
        agentId: hiredSharedAgentId,
        userId: null,
        allowSystemSharedWithoutUser: true,
      }),
    ).rejects.toThrow("not permitted for this agent");

    activeConnFilterId = personalConnId;
    await expect(
      authorizeCompanyMicrosoftFoundryConnection(makeStatefulDb(), {
        companyId,
        connectionId: personalConnId,
        agentId: hiredPersonalAgentId,
        userId: ownerUserId,
      }),
    ).rejects.toThrow("not permitted for this agent");

    // Exercise the real initializeAgentHire(txDb, created, { aiConnectionInstall }) path
    // wired by POST /companies/:companyId/agent-hires and POST /companies/:companyId/agents!
    vi.spyOn(
      agentFileDurabilityModule,
      "initializeDurableAgentFiles",
    ).mockResolvedValue(undefined as never);
    vi.spyOn(agentIdentityModule, "agentIdentityService").mockReturnValue({
      ensureAgentIdentity: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.spyOn(agentCredentialsModule, "agentCredentialService").mockReturnValue({
      syncAgentSecretBindings: vi.fn().mockResolvedValue(undefined),
    } as never);

    const makeRuntimeContext = () => {
      const base = {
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
      return {
        ...base,
        aggregateDigest: canonicalNativeRuntimeContextDigest(base),
      };
    };

    const makeHireRecord = (id: string, connectionId: string) =>
      ({
        id,
        companyId,
        name: "Foundry Triage",
        role: "general",
        status: "idle",
        lifecycleState: "ready",
        reportsTo: null,
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "azure_foundry",
          connectionId,
          foundryAgentName: "triage-bot",
          foundryProtocol: "responses",
          enablePaperclipMcp: true,
        },
        runtimeConfig: {},
        permissions: {},
        metadata: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      }) as Parameters<typeof initializeAgentHire>[1];

    // (a) Hire with shared connection restricted to selected agents (NO company-wide install):
    activeConnFilterId = sharedConnId;
    const authSharedForHire = await authorizeCompanyMicrosoftFoundryConnection(
      makeStatefulDb(),
      {
        companyId,
        connectionId: sharedConnId,
        userId: ownerUserId,
        agentId: hiredSharedAgentId,
        allowUninstalledPersonal: true,
        allowUninstalledShared: true,
      },
    );
    await initializeAgentHire(
      makeStatefulDb(),
      makeHireRecord(hiredSharedAgentId, sharedConnId),
      {
        setupOnly: true,
        createdByUserId: ownerUserId,
        aiConnectionInstall: {
          connectionId: authSharedForHire.connectionId,
          createdByUserId: ownerUserId,
        },
      },
    );

    // Runtime execution via prepareAzureFoundryRuntime with responsibleUserId: null + agentId: hiredSharedAgentId now SUCCEEDS!
    activeRunResponsibleUserId = null;
    const sharedProviderInput = resolvePaperclipRunnerNativeProviderInput({
      companyId,
      backend: "azure_foundry_agent_api",
      adapterConfig: {
        provider: "azure_foundry",
        connectionId: sharedConnId,
        foundryAgentName: "triage-bot",
        foundryProtocol: "responses",
        enablePaperclipMcp: true,
      },
      azureFoundryConnection: {
        id: sharedConnId,
        projectEndpoint: endpoint,
      },
    });
    const sharedExec = buildNativeExecutionInput({
      companyId,
      runId: activeRunId,
      agentId: hiredSharedAgentId,
      issue: {
        id: randomUUID(),
        identifier: "PAP-101",
        title: "Shared run",
        description: null,
        workMode: "standard",
      },
      taskPrompt: "Run shared check",
      workspace: {
        id: randomUUID(),
        cwd: "/tmp/ws",
        repoUrl: null,
        repoRef: null,
        branchName: null,
      },
      normalizedSessionId: null,
      ...sharedProviderInput,
      completionContract: {
        id: "cc-1",
        sha256: "a".repeat(64),
        schemaVersion: "paperclip.completion-contract.v1",
        contract: {
          revision: "rev-1",
          objective: "Done",
          criteria: [{ id: "c1", requirement: "Done" }],
        },
      },
      runtimeContext: makeRuntimeContext(),
    });
    if (sharedExec.provider.kind !== "azure_foundry") {
      throw new Error("Expected azure_foundry provider");
    }
    const preparedShared = await prepareAzureFoundryRuntime({
      db: makeStatefulDb(),
      execution: sharedExec as Parameters<
        typeof prepareAzureFoundryRuntime
      >[0]["execution"],
      environment: {},
      runnerPublicUrl: "https://paperclip.example.com",
    });
    expect(preparedShared.environment.AZURE_FOUNDRY_BEARER_TOKEN).toBe(
      "foundry-api-key-secret",
    );
    expect(preparedShared.environment.PAPERCLIP_FOUNDRY_MCP_URL).toContain(
      `/api/mcp/foundry-runs/${activeRunId}`,
    );
    preparedShared.revoke();

    // (b) Hire with personal connection that ALREADY had an install on existingOtherAgentId:
    activeConnFilterId = personalConnId;
    const authPersonalForHire =
      await authorizeCompanyMicrosoftFoundryConnection(makeStatefulDb(), {
        companyId,
        connectionId: personalConnId,
        userId: ownerUserId,
        agentId: hiredPersonalAgentId,
        allowUninstalledPersonal: true,
        allowUninstalledShared: false,
      });
    await initializeAgentHire(
      makeStatefulDb(),
      makeHireRecord(hiredPersonalAgentId, personalConnId),
      {
        setupOnly: true,
        createdByUserId: ownerUserId,
        aiConnectionInstall: {
          connectionId: authPersonalForHire.connectionId,
          createdByUserId: ownerUserId,
        },
      },
    );

    // Runtime execution via prepareAzureFoundryRuntime for hiredPersonalAgentId + a2a protocol now SUCCEEDS
    // AND forces enablePaperclipMcp=false so no unauthenticated MCP URL is minted!
    activeRunResponsibleUserId = ownerUserId;
    const nativeProvider = resolvePaperclipRunnerNativeProviderInput({
      companyId,
      backend: "azure_foundry_agent_api",
      adapterConfig: {
        provider: "azure_foundry",
        connectionId: personalConnId,
        foundryAgentName: "triage-bot",
        foundryProtocol: "a2a",
        enablePaperclipMcp: true, // must be forced false for a2a!
      },
      azureFoundryConnection: {
        id: personalConnId,
        projectEndpoint: endpoint,
      },
    });
    expect(nativeProvider.provider).toBe("azure_foundry");
    if (nativeProvider.provider === "azure_foundry") {
      expect(nativeProvider.azureFoundryProfile.enablePaperclipMcp).toBe(false);
    }
    const personalExec = buildNativeExecutionInput({
      companyId,
      runId: activeRunId,
      agentId: hiredPersonalAgentId,
      issue: {
        id: randomUUID(),
        identifier: "PAP-102",
        title: "Personal run",
        description: null,
        workMode: "standard",
      },
      taskPrompt: "Run personal check",
      workspace: {
        id: randomUUID(),
        cwd: "/tmp/ws",
        repoUrl: null,
        repoRef: null,
        branchName: null,
      },
      normalizedSessionId: null,
      ...nativeProvider,
      completionContract: {
        id: "cc-2",
        sha256: "a".repeat(64),
        schemaVersion: "paperclip.completion-contract.v1",
        contract: {
          revision: "rev-1",
          objective: "Done",
          criteria: [{ id: "c1", requirement: "Done" }],
        },
      },
      runtimeContext: makeRuntimeContext(),
    });
    const preparedPersonal = await prepareAzureFoundryRuntime({
      db: makeStatefulDb(),
      execution: personalExec as Parameters<
        typeof prepareAzureFoundryRuntime
      >[0]["execution"],
      environment: {},
      runnerPublicUrl: "https://paperclip.example.com",
    });
    expect(preparedPersonal.environment.AZURE_FOUNDRY_BEARER_TOKEN).toBe(
      "foundry-api-key-secret",
    );
    expect(
      preparedPersonal.environment.PAPERCLIP_FOUNDRY_MCP_URL,
    ).toBeUndefined();

    // Verify strict portal URL allowlist rejects *.dev.azure.com while allowing official portals
    expect(isValidMicrosoftFoundryPortalUrl("https://ai.azure.com/foundryProject/p1")).toBe(true);
    expect(isValidMicrosoftFoundryPortalUrl("https://portal.azure.com/#blade/foo")).toBe(true);
    expect(isValidMicrosoftFoundryPortalUrl("https://evil.dev.azure.com/foo")).toBe(false);
    expect(
      sanitizeMicrosoftFoundryPortalUrl("https://evil.dev.azure.com/foo"),
    ).toBe("https://ai.azure.com");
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

  it("rejects paperclip_update_task_status transitioning in_review -> done when reviewPolicy is human_only under lock", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    const baseDb = createMockMcpDb({
      liveRuns: [
        {
          id: runId,
          companyId,
          agentId,
          status: "running",
          responsibleUserId: "user-1",
        },
      ],
    });
    let txEntered = false;
    const mcpDb = {
      ...baseDb,
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        txEntered = true;
        return await fn(baseDb);
      },
    } as unknown as Db;

    const minted = mintFoundryRunMcpToken({
      runId,
      companyId,
      agentId,
      issueId,
    });
    const grant = (await authenticateFoundryRunMcpToken(
      mcpDb,
      runId,
      `Bearer ${minted.token}`,
    ))!;

    vi.spyOn(authorizationModule, "authorizationService").mockReturnValue({
      decide: vi.fn(async () => ({ allowed: true, reason: "allow" })),
    } as never);

    let currentStatus = "in_review";
    const humanReviewedIssue = {
      id: issueId,
      companyId,
      identifier: "PAP-501",
      title: "Human-gated deployment task",
      description: "Requires human signoff",
      get status() {
        return currentStatus;
      },
      reviewPolicy: "human_only",
      priority: "high",
      parentId: null,
      projectId: null,
      assigneeAgentId: agentId,
      executionRunId: runId,
      checkoutRunId: runId,
    };
    const getByIdForUpdate = vi.fn(async () => humanReviewedIssue);
    const updateIssue = vi.fn(async () => {
      currentStatus = "done";
      return { ...humanReviewedIssue, status: "done" };
    });
    vi.spyOn(issuesModule, "issueService").mockReturnValue({
      getById: vi.fn(async () => humanReviewedIssue),
      getByIdentifier: vi.fn(async () => null),
      getByIdForUpdate,
      update: updateIssue,
      addComment: vi.fn(),
    } as never);

    const res = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: {
          issueId,
          status: "done",
        },
      },
    });

    expect(txEntered).toBe(true);
    expect(getByIdForUpdate).toHaveBeenCalledTimes(1);
    expect(updateIssue).not.toHaveBeenCalled();
    expect(currentStatus).toBe("in_review");
    expect(
      (res.body as { result?: { isError?: boolean; content?: Array<{ text?: string }> } })
        .result?.isError,
    ).toBe(true);
    expect(
      (res.body as { result?: { content?: Array<{ text?: string }> } }).result
        ?.content?.[0]?.text,
    ).toMatch(
      /Only a signed-in person can approve|an agent cannot submit the verdict/i,
    );
  });

  it("enforces token_refresh purpose isolation on /api/mcp/foundry-runs/:runId so refresh-only tokens cannot invoke MCP tools", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    const secretId = randomUUID();
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const clientId = "22222222-2222-4222-8222-222222222222";

    const foundryRow = {
      connection: {
        id: connectionId,
        companyId,
        name: "Foundry Entra Conn",
        connectionPurpose: "ai",
        enabled: true,
        status: "active",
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
                projectEndpoint:
                  "https://demo.services.ai.azure.com/api/projects/p1",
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
        connectionId,
        kind: "organization",
        subjectUserId: null,
        status: "active",
        credentialSecretRefs: [
          {
            configPath: "ai.credential",
            secretId,
            versionSelector: "latest",
          },
        ],
      },
    };

    const mcpDb = {
      select: () => ({
        from: (table: unknown) => ({
          innerJoin: () => ({
            where: () => {
              if (table === heartbeatRuns) {
                return {
                  limit: async () => [
                    {
                      id: runId,
                      companyId,
                      agentId,
                      status: "running",
                      responsibleUserId: "user-1",
                      contextSnapshot: null,
                      agentStatus: "running",
                    },
                  ],
                };
              }
              return Promise.resolve([foundryRow]);
            },
          }),
          where: () => {
            if (table === toolConnectionInstalls) {
              return Promise.resolve([
                {
                  companyId,
                  connectionId,
                  targetType: "agent",
                  targetId: agentId,
                },
              ]);
            }
            if (table === agents) {
              return {
                limit: async () => [
                  {
                    adapterConfig: normalizePaperclipRunnerAdapterConfig(
                      "paperclip_runner",
                      {
                        provider: "azure_foundry",
                        connectionId,
                        foundryAgentName: "triage-bot",
                        foundryProtocol: "a2a",
                        enablePaperclipMcp: false,
                      },
                    ),
                  },
                ],
              };
            }
            return Object.assign(Promise.resolve([]), {
              limit: async () => [{ latestVersion: 1, aiSessionEpoch: 1 }],
            });
          },
        }),
      }),
    } as unknown as Db;

    vi.spyOn(aiConnectionsModule, "aiConnectionService").mockReturnValue({
      credential: vi.fn().mockResolvedValue("entra-client-secret-for-refresh"),
    } as never);
    const { defaultEntraTokenCache } = await import(
      "../services/microsoft-foundry/entra-token-cache.js"
    );
    defaultEntraTokenCache.clear();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          access_token: "freshly-minted-entra-agent-token",
          expires_in: 3600,
        }),
      );

    const mcpOnly = mintFoundryRunMcpToken({
      runId,
      companyId,
      agentId,
      issueId,
      purpose: "mcp",
    });
    const refreshOnly = mintFoundryRunMcpToken({
      runId,
      companyId,
      agentId,
      issueId,
      purpose: "token_refresh",
    });
    expect(mcpOnly.token).not.toBe(refreshOnly.token);

    const app = express();
    app.use(express.json());
    app.use(foundryMcpRoutes(mcpDb));

    // 1. Refresh-only token MUST be rejected with 401 when attempting MCP tools/list!
    const mcpAttempt = await request(app)
      .post(refreshOnly.urlPath)
      .set("Authorization", `Bearer ${refreshOnly.token}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(mcpAttempt.status).toBe(401);

    // 2. MCP-purpose token (handed to the remote Foundry agent) MUST be rejected with 401
    //    when attempting X-Paperclip-Foundry-Action: refresh_entra_token!
    const mcpRefreshAttempt = await request(app)
      .post(mcpOnly.urlPath)
      .set("Authorization", `Bearer ${mcpOnly.token}`)
      .set("X-Paperclip-Foundry-Action", "refresh_entra_token")
      .send({});
    expect(mcpRefreshAttempt.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Refresh-only token succeeds on X-Paperclip-Foundry-Action: refresh_entra_token!
    const refreshRes = await request(app)
      .post(refreshOnly.urlPath)
      .set("Authorization", `Bearer ${refreshOnly.token}`)
      .set("X-Paperclip-Foundry-Action", "refresh_entra_token")
      .send({});
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.accessToken).toBe("freshly-minted-entra-agent-token");
    expect(typeof refreshRes.body.expiresAtUnix).toBe("number");
    expect(refreshRes.body.expiresAtUnix).toBeGreaterThan(
      Math.floor(Date.now() / 1000) + 3000,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    defaultEntraTokenCache.clear();
  });

  it("defers own-task terminal status updates during an active native run while allowing immediate child subtask updates", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const ownIssueId = randomUUID();
    const childIssueId = randomUUID();
    const runId = randomUUID();

    let storedRunResultJson: Record<string, unknown> = {};
    let currentNativePhase: string | null = "observed";
    const mcpDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: async () => [
                {
                  id: runId,
                  companyId,
                  agentId,
                  status: "running",
                  runtimeMode: "native",
                  nativePhase: currentNativePhase,
                  responsibleUserId: "user-1",
                  agentStatus: "active",
                  resultJson: storedRunResultJson,
                },
              ],
            }),
          }),
          where: () => ({
            limit: async () => [
              {
                id: runId,
                companyId,
                agentId,
                status: "running",
                runtimeMode: "native",
                nativePhase: currentNativePhase,
                resultJson: storedRunResultJson,
              },
            ],
          }),
        }),
      }),
      update: () => ({
        set: (patch: { resultJson?: unknown }) => ({
          where: async () => {
            if (patch.resultJson && typeof patch.resultJson === "object") {
              const query = new PgDialect().sqlToQuery(patch.resultJson as SQL);
              if (query.sql.includes("- 'foundryMcpRequestedStatus'")) {
                delete storedRunResultJson.foundryMcpRequestedStatus;
                delete storedRunResultJson.foundryMcpRequestedStatusAt;
                delete storedRunResultJson.foundryMcpRequestedSummary;
              } else if (query.sql.includes("||") && typeof query.params[0] === "string") {
                delete storedRunResultJson.foundryMcpRequestedSummary;
                Object.assign(storedRunResultJson, JSON.parse(query.params[0]));
              }
            }
            return [{ id: runId }];
          },
        }),
      }),
    } as unknown as Db;

    vi.spyOn(authorizationModule, "authorizationService").mockReturnValue({
      decide: vi.fn().mockResolvedValue({ allowed: true, reason: "allow" }),
    } as never);
    vi.spyOn(activityModule, "logActivity").mockResolvedValue(undefined as never);

    const postedComments: Array<{ issueId: string; body: string; runId?: string }> = [];
    const addComment = vi.fn(async (targetIssueId: string, body: string, meta?: { runId?: string }) => {
      const created = { id: `c-${postedComments.length + 1}`, issueId: targetIssueId, body, createdByRunId: meta?.runId ?? null };
      postedComments.push({ issueId: targetIssueId, body, runId: meta?.runId });
      return created;
    });
    const updateIssue = vi.fn(async (targetIssueId: string, patch: { status: string }) => ({
      id: targetIssueId,
      identifier: targetIssueId === childIssueId ? "ISS-CHILD" : "ISS-OWN",
      status: patch.status,
    }));
    const getById = vi.fn(async (ref: string) => {
      if (ref === ownIssueId) {
        return {
          id: ownIssueId,
          companyId,
          identifier: "ISS-OWN",
          title: "Own active native task",
          description: "Test",
          status: "in_progress",
          priority: "high",
          parentId: null,
          projectId: null,
          assigneeAgentId: agentId,
          executionRunId: runId,
          checkoutRunId: runId,
        };
      }
      return {
        id: childIssueId,
        companyId,
        identifier: "ISS-CHILD",
        title: "Child subtask",
        description: "Subtask",
        status: "todo",
        priority: "medium",
        parentId: ownIssueId,
        projectId: null,
        assigneeAgentId: null,
        executionRunId: null,
        checkoutRunId: null,
      };
    });
    const listComments = vi.fn(async (targetIssueId: string) =>
      postedComments
        .filter((c) => c.issueId === targetIssueId)
        .map((c, idx) => ({ id: `c-${idx + 1}`, body: c.body, createdByRunId: c.runId ?? null })),
    );
    vi.spyOn(issuesModule, "issueService").mockReturnValue({
      getById,
      listComments,
      addComment,
      update: updateIssue,
    } as never);

    const minted = mintFoundryRunMcpToken({ runId, companyId, agentId, issueId: ownIssueId });
    const grant = (await authenticateFoundryRunMcpToken(mcpDb, runId, `Bearer ${minted.token}`))!;

    // 1. Calling paperclip_update_task_status on own task WITHOUT an earlier comment posts the comment once,
    //    records foundryMcpRequestedStatus on heartbeatRuns.resultJson, and does NOT call issuesSvc.update!
    const ownDone = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "blocked", comment: "Waiting on upstream firewall rule" },
      },
    });
    expect(
      (ownDone.body as { result: { structuredContent: Record<string, unknown> } }).result
        .structuredContent,
    ).toMatchObject({
      id: ownIssueId,
      identifier: "ISS-OWN",
      status: "blocked",
      deferredUntilTurnCompletion: true,
    });
    expect(updateIssue).not.toHaveBeenCalled();
    expect(addComment).toHaveBeenCalledTimes(1);
    expect(storedRunResultJson).toMatchObject({
      foundryMcpRequestedStatus: "blocked",
      foundryMcpRequestedSummary: "Waiting on upstream firewall rule",
    });

    // 2. Calling paperclip_update_task_status on a child subtask DOES update immediately!
    const childDone = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { issueId: childIssueId, status: "done" },
      },
    });
    expect(
      (childDone.body as { result: { structuredContent: Record<string, unknown> } }).result
        .structuredContent,
    ).toMatchObject({
      id: childIssueId,
      identifier: "ISS-CHILD",
      status: "done",
    });
    expect(updateIssue).toHaveBeenCalledTimes(1);
    expect(updateIssue).toHaveBeenCalledWith(
      childIssueId,
      expect.objectContaining({ status: "done" }),
    );

    // 3. Pre-acceptance Foundry MCP completion helper updates BOTH result and terminal, passes PRP schema validation,
    //    and clears deferred terminal state when the agent withdraws it with status: "in_progress"!
    const strippedFallbackDone: PrpStructuredRunResult = {
      schema: "paperclip.run_result.v1",
      reportedWorkDisposition: "done",
      summary: "Foundry turn completed.",
      completionClaim: {
        contractRevision: "1",
        objectiveSatisfied: true,
        criteria: [],
        remainingWork: [],
      },
      evidence: [],
      verification: [],
      attentionRequests: [],
      artifacts: [],
    };
    const succeededTerminal: PrpTerminalState = {
      schema: "paperclip.prp.terminal.v1",
      turnTerminalState: "completed",
      runTerminalState: "succeeded",
      reportedWorkDisposition: "done",
    };

    const reviewAdjusted = applyDeferredFoundryMcpCompletion(
      { foundryMcpRequestedStatus: "in_review", foundryMcpRequestedSummary: "Please review PR" },
      { result: strippedFallbackDone, terminal: succeededTerminal },
    );
    expect(reviewAdjusted.changed).toBe(true);
    expect(validatePrpStructuredRunResult(reviewAdjusted.result).ok).toBe(true);
    expect(reviewAdjusted.terminal.reportedWorkDisposition).toBe("needs_review");
    expect(reviewAdjusted.result).toMatchObject({
      reportedWorkDisposition: "needs_review",
      attentionRequests: [
        {
          kind: "review",
          summary: "Please review PR",
          ownerClass: "human",
        },
      ],
    });

    const blockedAdjusted = applyDeferredFoundryMcpCompletion(
      storedRunResultJson,
      { result: strippedFallbackDone, terminal: succeededTerminal },
    );
    expect(blockedAdjusted.changed).toBe(true);
    expect(validatePrpStructuredRunResult(blockedAdjusted.result).ok).toBe(true);
    expect(blockedAdjusted.terminal.reportedWorkDisposition).toBe("blocked");
    expect(blockedAdjusted.result).toMatchObject({
      reportedWorkDisposition: "blocked",
      blocker: {
        reasonCode: "foundry_mcp_status_blocked",
        owner: { kind: "external", name: "board", owner: "board" },
        unblockAction: "Waiting on upstream firewall rule",
        scope: "task_wide",
      },
      completionClaim: expect.objectContaining({ objectiveSatisfied: false }),
      attentionRequests: [],
    });
    // Must resolve to board ownership WITHOUT querying authUsers or aliasing a real company member named "board"!
    await expect(
      resolveNativeBlockerOwner({} as Db, {
        companyId,
        owner: blockedAdjusted.result.blocker!.owner,
      }),
    ).resolves.toEqual({ kind: "board" });
    const blockerUserLookupDb = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ unblockDescriptor: null }],
          }),
        }),
      })),
    } as unknown as Db;
    await expect(
      nativeBlockerUserId({
        db: blockerUserLookupDb,
        companyId,
        issueId: ownIssueId,
        owner: blockedAdjusted.result.blocker!.owner as Record<string, unknown>,
      }),
    ).resolves.toBeNull();
    expect(blockerUserLookupDb.select).toHaveBeenCalledTimes(1);

    // 4. Calling paperclip_update_task_status({ status: "in_progress" }) on own task withdraws the earlier deferred blocker!
    const withdrawn = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "in_progress" },
      },
    });
    expect(
      (withdrawn.body as { result: { structuredContent: Record<string, unknown> } }).result
        .structuredContent,
    ).toMatchObject({
      id: ownIssueId,
      identifier: "ISS-OWN",
      status: "in_progress",
    });
    expect(storedRunResultJson).not.toHaveProperty("foundryMcpRequestedStatus");
    expect(storedRunResultJson).not.toHaveProperty("foundryMcpRequestedSummary");
    expect(
      applyDeferredFoundryMcpCompletion(storedRunResultJson, {
        result: strippedFallbackDone,
        terminal: succeededTerminal,
      }),
    ).toEqual({
      changed: false,
      result: strippedFallbackDone,
      terminal: succeededTerminal,
    });

    // 5. Posting a distinct closing status note after an earlier progress comment preserves BOTH comments,
    //    while repeating an identical status note deduplicates the duplicate!
    await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "paperclip_comment_on_task",
        arguments: { body: "Progress update: step 1 verified" },
      },
    });
    expect(addComment).toHaveBeenCalledTimes(2);
    await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "done", comment: "Closing summary: migration finished cleanly" },
      },
    });
    expect(addComment).toHaveBeenCalledTimes(3);
    expect(postedComments.map((c) => c.body)).toEqual([
      "Waiting on upstream firewall rule",
      "Progress update: step 1 verified",
      "Closing summary: migration finished cleanly",
    ]);
    await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "done", comment: "Closing summary: migration finished cleanly" },
      },
    });
    expect(addComment).toHaveBeenCalledTimes(3);

    // 6. Once control-plane result acceptance advances nativePhase to workspace_finalizing, a late own-task
    //    status callback fails closed with a conflict error instead of silently writing ignored deferred metadata!
    currentNativePhase = "workspace_finalizing";
    const postAcceptCall = await executeFoundryMcpJsonRpc(mcpDb, grant, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "paperclip_update_task_status",
        arguments: { status: "blocked", comment: "Late status mutation after acceptance" },
      },
    });
    expect(
      (postAcceptCall.body as { result: { isError?: boolean; content?: Array<{ text: string }> } })
        .result.isError,
    ).toBe(true);
    expect(
      (postAcceptCall.body as { result: { content: Array<{ text: string }> } }).result.content[0]!
        .text,
    ).toContain("already been accepted");
  });

  it("enforces centralized loopback test-gate policy and default local_trusted Foundry MCP secret resolution", () => {
    expect(
      isLoopbackFoundryEndpointAllowedForTest({
        NODE_ENV: "production",
        PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT: "1",
      }),
    ).toBe(false);
    expect(
      isLoopbackFoundryEndpointAllowedForTest({
        NODE_ENV: "development",
        PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT: "TRUE",
      }),
    ).toBe(true);
    expect(
      isLoopbackFoundryEndpointAllowedForTest({
        NODE_ENV: "development",
        PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT: "0",
      }),
    ).toBe(false);

    const savedNodeEnv = process.env.NODE_ENV;
    const savedVitest = process.env.VITEST;
    const savedJwt = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    const savedAuth = process.env.BETTER_AUTH_SECRET;
    const savedMode = process.env.PAPERCLIP_DEPLOYMENT_MODE;
    try {
      process.env.NODE_ENV = "development";
      delete process.env.VITEST;
      delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
      delete process.env.BETTER_AUTH_SECRET;
      delete process.env.PAPERCLIP_DEPLOYMENT_MODE;
      vi.spyOn(configFileModule, "resolveDeploymentMode").mockReturnValue("local_trusted");

      const minted = mintFoundryRunMcpToken({
        runId: randomUUID(),
        companyId: randomUUID(),
        agentId: randomUUID(),
        issueId: randomUUID(),
      });
      expect(minted.token).toContain(".");
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = savedVitest;
      if (savedJwt === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
      else process.env.PAPERCLIP_AGENT_JWT_SECRET = savedJwt;
      if (savedAuth === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = savedAuth;
      if (savedMode === undefined) delete process.env.PAPERCLIP_DEPLOYMENT_MODE;
      else process.env.PAPERCLIP_DEPLOYMENT_MODE = savedMode;
    }
  });

  it("always enforces enablePaperclipMcp=true for responses protocol (even on legacy false/undefined rows) and false for a2a", () => {
    const connectionId = randomUUID();
    const companyId = randomUUID();
    const endpoint = "https://demo.services.ai.azure.com/api/projects/p1";

    const parsedDefault = azureFoundryRunnerAgentConfigSchema.parse({
      provider: "azure_foundry",
      connectionId,
      foundryAgentName: "triage-bot",
    });
    expect(parsedDefault.foundryProtocol).toBe("responses");
    expect(parsedDefault.enablePaperclipMcp).toBe(true);

    for (const storedMcp of [undefined, false, true] as const) {
      const config = {
        provider: "azure_foundry",
        connectionId,
        foundryAgentName: "triage-bot",
        foundryProtocol: "responses",
        ...(storedMcp !== undefined ? { enablePaperclipMcp: storedMcp } : {}),
      };
      const normalized = normalizePaperclipRunnerAdapterConfig("paperclip_runner", config);
      expect(normalized.enablePaperclipMcp).toBe(true);

      const profile = resolvePaperclipRunnerProviderProfile(config, { companyId });
      expect(profile.provider).toBe("azure_foundry");
      if (profile.provider === "azure_foundry") {
        expect(profile.enablePaperclipMcp).toBe(true);
      }

      const nativeInput = resolvePaperclipRunnerNativeProviderInput({
        companyId,
        backend: "azure_foundry_agent_api",
        adapterConfig: config,
        azureFoundryConnection: { id: connectionId, projectEndpoint: endpoint },
      });
      expect(nativeInput.provider).toBe("azure_foundry");
      if (nativeInput.provider === "azure_foundry") {
        expect(nativeInput.azureFoundryProfile.enablePaperclipMcp).toBe(true);
      }
    }

    for (const storedMcp of [undefined, false, true] as const) {
      const a2aConfig = {
        provider: "azure_foundry",
        connectionId,
        foundryAgentName: "a2a-bot",
        foundryProtocol: "a2a",
        ...(storedMcp !== undefined ? { enablePaperclipMcp: storedMcp } : {}),
      };
      const normalized = normalizePaperclipRunnerAdapterConfig("paperclip_runner", a2aConfig);
      expect(normalized.enablePaperclipMcp).toBe(false);

      const profile = resolvePaperclipRunnerProviderProfile(a2aConfig, { companyId });
      expect(profile.provider).toBe("azure_foundry");
      if (profile.provider === "azure_foundry") {
        expect(profile.enablePaperclipMcp).toBe(false);
      }

      const nativeInput = resolvePaperclipRunnerNativeProviderInput({
        companyId,
        backend: "azure_foundry_agent_api",
        adapterConfig: a2aConfig,
        azureFoundryConnection: { id: connectionId, projectEndpoint: endpoint },
      });
      expect(nativeInput.provider).toBe("azure_foundry");
      if (nativeInput.provider === "azure_foundry") {
        expect(nativeInput.azureFoundryProfile.enablePaperclipMcp).toBe(false);
      }
    }
  });
});
