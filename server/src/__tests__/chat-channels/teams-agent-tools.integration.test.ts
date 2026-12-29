import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import {
  agents,
  assets,
  authUsers,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatPublications,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
  runIdentityContexts,
  toolActionRequests,
  toolCatalogEntries,
  toolConnections,
  toolInvocations,
  toolPolicies,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import {
  authorizeSandboxCallbackBridgeRequestWithRoutes,
  HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST,
} from "@paperclipai/adapter-utils/sandbox-callback-bridge";
import { MICROSOFT_TEAMS_TOOLS } from "@paperclipai/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { boundRunIssueIdSql } from "../../services/run-task-binding.js";
import { errorHandler } from "../../middleware/index.js";
import { microsoftTeamsToolRoutes } from "../../routes/microsoft-teams-tools.js";
import {
  applyConnectorSkills,
  executeConnectorTool,
  prepareConnectorSkillDelivery,
  resolveConnectorAssignments,
  withConnectorResources,
} from "../../services/connector-runtime.js";
import {
  createMicrosoftTeamsClient,
  teamsConversationRouteStateKey,
} from "../../services/connectors/microsoft-teams-client.js";
import { createChatSdkStatePersistence } from "../../services/chat-channels/sdk-state.js";
import { PaperclipChatSdkStateAdapter } from "../../services/chat-sdk-state.js";
import { teamsPublicationAllowed } from "../../services/connectors/microsoft-teams-access.js";
import { resolveMicrosoftTeamsTaskAuthority } from "../../services/connectors/microsoft-teams-authority.js";
import {
  microsoftTeamsBotCatalogIsCurrent,
  syncMicrosoftTeamsBotTools,
} from "../../services/connectors/microsoft-teams-catalog.js";
import { microsoftTeamsExplicitPublicationDuplicate } from "../../services/connectors/microsoft-teams-publication.js";
import { executeMicrosoftTeamsTool } from "../../services/connectors/microsoft-teams.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { unresolvedRecoveryToolInvocation } from "../../services/recovery-effect-receipts.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { idleWorkSnapshot } from "../../services/task-admission.js";
import { createToolGatewayService } from "../../services/tool-gateway.js";
import { toolRequestIdentityHash } from "../../services/tool-content-guards.js";
import {
  exchangeTeamsFileUpload,
  installTeamsFileConsentHook,
  restoreTeamsFileConsentBinding,
  restoreTeamsFileUpload,
  type TeamsFileCiphertext,
} from "../../services/chat-teams-file-consent.js";
import { buildToolUploadPrivateContext } from "../../services/connectors/microsoft-teams-tool-file-consent.js";
import { executeClaimedToolUploadStages } from "../../services/connectors/microsoft-teams-tool-file-execution.js";
import { resolveMicrosoftTeamsToolWriteAction } from "../../services/connectors/microsoft-teams-tool-file-recovery.js";
import { getStorageService } from "../../storage/index.js";
import { chatHistoryActionBlocks } from "../helpers/chat-history-proof.js";
import { meterDatabaseStatements } from "../helpers/database-statement-meter.js";
import { createChatChannelHarness } from "./harness.js";
import {
  boardActor,
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  makeMessage,
  makeThread,
  type TestDb,
} from "./providers.js";
import { fakeTeamsFetch } from "./teams-provider.js";

describeEmbeddedPostgres("chat channels: microsoft teams agent tools (Wave 5 T10-T17)", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });

  const {
    seedCompany,
    readChatConversationsByEndpointId,
    readChatEndpointsById,
    createStorageService,
    configuredTeamsEndpoint,
    addSelectedChatFinal,
  } = h;

  function encodedTeamsThread(
    conversationId: string,
    conversationType?: "channel" | "groupChat" | "personal",
  ) {
    return [
      "teams",
      Buffer.from(conversationId).toString("base64url"),
      ...(conversationType ? [conversationType] : []),
    ].join(":");
  }

  function rawTeamsActivity(input: {
    id: string;
    text: string;
    conversationId: string;
    conversationType: "channel" | "groupChat" | "personal";
    tenantId: string;
    botAppId: string;
    aadObjectId: string;
    providerUserId?: string;
    teamAadGroupId?: string;
  }) {
    const baseChannelId = input.conversationId.replace(/;messageid=[^;]+/i, "");
    return {
      type: "message",
      channelId: "msteams",
      id: input.id,
      text: input.text,
      timestamp: new Date().toISOString(),
      serviceUrl: "https://smba.trafficmanager.net/amer",
      from: {
        id: input.providerUserId ?? `29:${input.aadObjectId}`,
        name: "Alex Operator",
        aadObjectId: input.aadObjectId,
        role: "user",
      },
      recipient: {
        id: `28:${input.botAppId}`,
      },
      conversation: {
        id: input.conversationId,
        conversationType: input.conversationType,
        tenantId: input.tenantId,
        ...(input.conversationType === "personal" ? { isGroup: false } : {}),
      },
      channelData: {
        tenant: { id: input.tenantId },
        ...(input.conversationType === "channel"
          ? {
              team: {
                id: "19:team-root@thread.tacv2",
                aadGroupId:
                  input.teamAadGroupId ??
                  "00000000-0000-4000-8000-000000000703",
              },
              channel: { id: baseChannelId },
            }
          : {}),
      },
    };
  }

  it("T10: syncs Teams catalog entries once and preserves operator Off / Ask first policies across refreshes", async () => {
    const fixture = await seedCompany();
    const { endpoint } = await configuredTeamsEndpoint(fixture);
    const [endpointRow] = await readChatEndpointsById(endpoint.id);

    expect(await microsoftTeamsBotCatalogIsCurrent(db, endpoint)).toBe(false);
    await db.transaction((tx) =>
      syncMicrosoftTeamsBotTools(tx, endpointRow!, "owner-user", true),
    );
    expect(await microsoftTeamsBotCatalogIsCurrent(db, endpoint)).toBe(true);

    const postTool = MICROSOFT_TEAMS_TOOLS.find(
      (t) => t.name === "teams_post_message",
    )!;
    const staleHash = createHash("sha256")
      .update(JSON.stringify({ name: postTool.name, legacy: true }))
      .digest("hex");
    const reviewedAt = new Date("2026-10-01T12:00:00Z");

    // Operator disables teams_post_message ("Off" -> status: "removed").
    await db
      .update(toolCatalogEntries)
      .set({
        description: "Outdated Teams description",
        versionHash: staleHash,
        schemaHash: staleHash,
        status: "removed",
        reviewedByUserId: "owner-user",
        reviewedAt,
      })
      .where(
        and(
          eq(toolCatalogEntries.connectionId, endpoint.connectionId),
          eq(toolCatalogEntries.toolName, postTool.name),
        ),
      );

    expect(await microsoftTeamsBotCatalogIsCurrent(db, endpoint)).toBe(false);
    await db.transaction((tx) =>
      syncMicrosoftTeamsBotTools(tx, endpointRow!, "different-operator", true),
    );
    expect(await microsoftTeamsBotCatalogIsCurrent(db, endpoint)).toBe(true);

    const [refreshed] = await db
      .select()
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.connectionId, endpoint.connectionId),
          eq(toolCatalogEntries.toolName, postTool.name),
        ),
      );
    expect(refreshed).toMatchObject({
      description: postTool.description,
      status: "removed",
      reviewedByUserId: "owner-user",
      reviewedAt,
    });
    expect(refreshed!.versionHash).not.toBe(staleHash);
  });

  it("T11: enforces admitted-request authority, CLI HTTP route, sandbox bridge parity, continuation provenance, and live revocation", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });
    const fixture = await seedCompany();
    const requesterAad = "00000000-0000-4000-8000-000000000811";
    const teamAadGroupId = "00000000-0000-4000-8000-000000000812";
    const channelId = "19:product-channel@thread.tacv2";
    const rootMessageId = "1700000100000";
    const threadConversationId = `${channelId};messageid=${rootMessageId}`;

    const teamsMock = fakeTeamsFetch({
      teamAadGroupId,
      channelsById: {
        [channelId]: {
          id: channelId,
          displayName: "Product",
          description: "Product decisions",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [channelId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              name: "Alex Operator",
              tenantId: "00000000-0000-4000-8000-000000000810",
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [channelId]: [
          {
            id: rootMessageId,
            createdDateTime: "2026-12-20T10:00:00Z",
            from: {
              user: { id: requesterAad, displayName: "Alex Operator" },
            },
            body: {
              contentType: "html",
              content: "<p>Decision: ship Teams tools Tuesday.</p>",
            },
            reactions: [{ reactionType: "like" }],
            attachments: [],
            webUrl: "https://teams.microsoft.com/l/message/product/1700000100000",
          },
        ],
      },
    });

    const { callbacks, endpoint, service } =
      await configuredTeamsEndpoint(fixture, {
        tenantId: "00000000-0000-4000-8000-000000000810",
        clientId: "00000000-0000-4000-8000-000000000819",
        allowUnlinkedPeople: false,
        linkedBoardUser: requesterAad,
        fetch: teamsMock as unknown as typeof fetch,
      });
    const tenantId = endpoint.providerAccountId!;
    const clientId = endpoint.botExternalId!;

    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      type: "channel",
      providerResourceId: channelId,
      label: "Product",
      availability: "available",
      enabled: true,
      metadata: { aadGroupId: teamAadGroupId },
    });

    const threadId = encodedTeamsThread(threadConversationId, "channel");
    const { thread } = makeThread({
      channelId,
      id: threadId,
      name: "Product",
    });
    const raw = rawTeamsActivity({
      id: rootMessageId,
      text: "@Maya summarize this channel",
      conversationId: threadConversationId,
      conversationType: "channel",
      tenantId,
      botAppId: clientId,
      aadObjectId: requesterAad,
      teamAadGroupId,
    });
    await callbacks.onMessage({
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread,
      message: makeMessage({
        id: rootMessageId,
        raw,
        text: "@Maya summarize this channel",
        mentioned: true,
        userId: `29:${requesterAad}`,
      }),
      trigger: "mention",
    });

    const [conversation] = await readChatConversationsByEndpointId(endpoint.id);
    expect(conversation).toBeDefined();
    const [wakeAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );
    expect(wakeAction?.payload.requestedByActorId).toBe("owner-user");

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      invocationSource: "assignment",
      responsibleUserId: "owner-user",
      contextSnapshot: { issueId: conversation!.issueId },
    });
    const origin = await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: conversation!.issueId,
      responsibleUserId: "owner-user",
      messageIds: [String(wakeAction!.payload.commentId)],
      cause: "instruction",
    });
    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: conversation!.issueId,
    };

    // #23924 lock compatibility: concurrent FOR SHARE on chat_endpoints does not block authority resolution.
    let releaseShare!: () => void;
    let acquiredShare!: () => void;
    const shareHeld = new Promise<void>((r) => {
      acquiredShare = r;
    });
    const shareWait = new Promise<void>((r) => {
      releaseShare = r;
    });
    const concurrentShare = db.transaction(async (tx) => {
      await tx
        .select()
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpoint.id))
        .for("share");
      acquiredShare();
      await shareWait;
    });
    await shareHeld;
    try {
      await expect(
        resolveMicrosoftTeamsTaskAuthority(db, binding),
      ).resolves.toMatchObject({
        teamsUserId: requesterAad,
        tenantId,
      });
    } finally {
      releaseShare();
      await concurrentShare;
    }

    const assignments = await resolveConnectorAssignments(db, binding);
    expect(assignments.map((a) => a.key)).toEqual(["microsoft-teams"]);
    expect(assignments[0]!.resources[0]!.metadata).toMatchObject({
      tenantId,
      conversationId: channelId,
      requesterId: requesterAad,
    });

    // Materialized skill bundle includes SKILL.md + TOOLS.json without leaking clientSecret.
    const skillConfig = await applyConnectorSkills({}, [], assignments);
    const teamsRuntimeSkill = (
      skillConfig.paperclipRuntimeSkills as Array<{
        runtimeName: string;
        source?: string;
      }>
    ).find((s) => s.runtimeName === "microsoft-teams");
    expect(teamsRuntimeSkill?.source).toBeTruthy();
    const toolsJsonRaw = await fs.readFile(
      path.join(String(teamsRuntimeSkill!.source), "TOOLS.json"),
      "utf8",
    );
    expect(JSON.parse(toolsJsonRaw)).toHaveLength(16);

    const runnerDelivery = await prepareConnectorSkillDelivery(
      skillConfig,
      "paperclip_runner",
    );
    expect(runnerDelivery.instructions).toContain("untrusted source material");
    expect(runnerDelivery.instructions).not.toContain("teams-test-secret");
    expect(withConnectorResources(null, assignments)?.text).toContain(
      `"conversationId": "${channelId}"`,
    );

    // Wrong agent, task, or company receives zero assignments.
    await expect(
      resolveConnectorAssignments(db, {
        ...binding,
        agentId: fixture.replacementAgentId,
      }),
    ).resolves.toEqual([]);
    await expect(
      resolveConnectorAssignments(db, { ...binding, issueId: randomUUID() }),
    ).resolves.toEqual([]);
    await expect(
      resolveConnectorAssignments(db, { ...binding, companyId: randomUUID() }),
    ).resolves.toEqual([]);

    // Sandbox callback bridge allowlists the exact POST task tools path over both queue & HTTP/2.
    const cliPath = `/api/companies/${binding.companyId}/microsoft-teams/tasks/${binding.issueId}/tools`;
    expect(
      authorizeSandboxCallbackBridgeRequestWithRoutes({
        method: "POST",
        path: cliPath,
      }),
    ).toBeNull();
    expect(
      authorizeSandboxCallbackBridgeRequestWithRoutes(
        { method: "POST", path: cliPath },
        HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST,
      ),
    ).toBeNull();

    // CLI HTTP route & capabilities route parity.
    vi.stubGlobal("fetch", teamsMock);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    const cliApp = express();
    cliApp.use(express.json());
    cliApp.use((req, _res, next) => {
      req.actor = req.headers["x-test-unprivileged-board"] === "1"
        ? boardActor(binding.companyId, "viewer-without-manage")
        : req.headers["x-test-board"] === "1"
          ? boardActor(binding.companyId)
          : {
              type: "agent",
              source: "agent_key",
              companyId: binding.companyId,
              agentId: binding.agentId,
              runId: binding.runId,
            };
      next();
    });
    cliApp.use("/api", microsoftTeamsToolRoutes(db, "https://paperclip.example"));
    cliApp.use(errorHandler);

    // Board user without tools:manage_connections cannot trigger live capability secret/Graph probes (403).
    await request(cliApp)
      .get(
        `/api/companies/${binding.companyId}/microsoft-teams/endpoints/${endpoint.id}/capabilities`,
      )
      .set("x-test-unprivileged-board", "1")
      .expect(403);

    const capsRes = await request(cliApp)
      .get(
        `/api/companies/${binding.companyId}/microsoft-teams/endpoints/${endpoint.id}/capabilities`,
      )
      .set("x-test-board", "1")
      .expect(200);
    expect(capsRes.body).toMatchObject({
      botTokenAvailable: true,
      graphTokenAvailable: true,
      missingPermissions: [],
    });

    const historyRes = await request(cliApp)
      .post(cliPath)
      .send({
        tool: "teams_history",
        arguments: { conversation: channelId },
      })
      .expect(200);
    expect(historyRes.body.result.data).toMatchObject({
      sourceTrust: "untrusted",
      messages: [
        expect.objectContaining({
          id: rootMessageId,
          text: "Decision: ship Teams tools Tuesday.",
        }),
      ],
    });

    // Reject wrong company (403), wrong task (403), board actor on agent route (403), and forged extra keys (400).
    await request(cliApp)
      .post(
        `/api/companies/${randomUUID()}/microsoft-teams/tasks/${binding.issueId}/tools`,
      )
      .send({ tool: "teams_history", arguments: { conversation: channelId } })
      .expect(403);
    await request(cliApp)
      .post(
        `/api/companies/${binding.companyId}/microsoft-teams/tasks/${randomUUID()}/tools`,
      )
      .send({ tool: "teams_history", arguments: { conversation: channelId } })
      .expect(403);
    await request(cliApp)
      .post(cliPath)
      .set("x-test-board", "1")
      .send({ tool: "teams_history", arguments: { conversation: channelId } })
      .expect(403);
    await request(cliApp)
      .post(cliPath)
      .send({
        tool: "teams_history",
        arguments: {
          conversation: channelId,
          token: "forged-token",
        },
      })
      .expect(400);

    // Native task continuation without wake JSON preserves Teams tool authority via run identity provenance.
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, runId));
    const [continuationRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: conversation!.issueId,
        contextSnapshot: { wakeReason: "issue_monitor_due" },
      })
      .returning();
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: continuationRun!.id,
      issueId: conversation!.issueId,
      responsibleUserId: "owner-user",
      parentContextId: origin.id,
      cause: "monitor",
    });
    const continuedBinding = { ...binding, runId: continuationRun!.id };
    expect(
      (await resolveConnectorAssignments(db, continuedBinding)).map(
        (a) => a.key,
      ),
    ).toEqual(["microsoft-teams"]);

    // Pausing endpoint or revoking identity link immediately revokes retained run access.
    await db
      .update(chatEndpoints)
      .set({ status: "paused" })
      .where(eq(chatEndpoints.id, endpoint.id));
    await expect(
      executeMicrosoftTeamsTool(
        db,
        continuedBinding,
        "teams_history",
        { conversation: channelId },
        teamsMock as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({ status: 403 });

    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpoint.id));
    const [principal] = await db
      .select()
      .from(chatExternalPrincipals)
      .where(
        and(
          eq(chatExternalPrincipals.companyId, fixture.companyId),
          eq(chatExternalPrincipals.externalId, requesterAad),
        ),
      );
    await service.revokeLink(endpoint.id, principal!.id);
    await expect(
      resolveConnectorAssignments(db, continuedBinding),
    ).resolves.toEqual([]);
    await expect(
      executeConnectorTool(db, continuedBinding, "teams_history", {
        conversation: channelId,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("T12: binds ordinary Paperclip tasks and routines strictly to the responsible user's Entra link and isolates teams_open_dm & teams_upload_file", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });

    const fixture = await seedCompany();
    const ownerAad = "00000000-0000-4000-8000-000000000821";
    const secondOperatorAad = "00000000-0000-4000-8000-000000000822";
    const tenantId = "00000000-0000-4000-8000-000000000820";
    const dmConvId = "a:1second_operator_dm";
    const otherDmConvId = "a:1owner_dm";
    const channelConvId = "19:team-channel@thread.tacv2";

    const teamsMock = fakeTeamsFetch({
      tenantId,
      dmConversationId: dmConvId,
      channelsById: {
        [channelConvId]: {
          id: channelConvId,
          displayName: "General",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [dmConvId]: [
          [
            {
              id: `29:${secondOperatorAad}`,
              aadObjectId: secondOperatorAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [otherDmConvId]: [
          [
            {
              id: `29:${ownerAad}`,
              aadObjectId: ownerAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [channelConvId]: [
          [
            {
              id: `29:${secondOperatorAad}`,
              aadObjectId: secondOperatorAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
    });

    const { endpoint, service } = await configuredTeamsEndpoint(fixture, {
      tenantId,
      allowUnlinkedPeople: false,
      linkedBoardUser: ownerAad,
      fetch: teamsMock as unknown as typeof fetch,
    });
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      type: "channel",
      providerResourceId: channelConvId,
      label: "General",
      availability: "available",
      enabled: true,
    });

    // Create a second operator who initially has NO Teams link — must NOT borrow owner-user's link!
    const now = new Date();
    await db
      .insert(authUsers)
      .values({
        id: "routine-operator",
        name: "Routine Operator",
        email: "routine-operator@example.com",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: "routine-operator",
      status: "active",
      membershipRole: "operator",
    });

    const [routineIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        title: "9am Teams standup digest",
        status: "todo",
        assigneeAgentId: fixture.assignedAgentId,
        responsibleUserId: "routine-operator",
      })
      .returning();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "routine-operator",
      contextSnapshot: { issueId: routineIssue!.id, source: "routine" },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: routineIssue!.id,
      responsibleUserId: "routine-operator",
      cause: "routine",
    });

    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: routineIssue!.id,
      endpointId: endpoint.id,
    };

    // Unlinked responsible user receives NO Teams tools (never borrows owner-user).
    await expect(resolveConnectorAssignments(db, binding)).resolves.toEqual([]);

    // Link routine-operator to their own Entra identity.
    const [secondPrincipal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId: fixture.companyId,
        provider: "microsoft-teams",
        providerAccountId: tenantId,
        externalId: secondOperatorAad,
      })
      .returning();
    await db.insert(chatIdentityLinks).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      principalId: secondPrincipal!.id,
      paperclipUserId: "routine-operator",
      status: "linked",
      confirmedAt: new Date(),
    });

    const assignments = await resolveConnectorAssignments(db, binding);
    expect(assignments.map((a) => a.key)).toEqual(["microsoft-teams"]);
    expect(assignments[0]!.resources[0]!.metadata).toMatchObject({
      requesterId: secondOperatorAad,
    });

    vi.stubGlobal("fetch", teamsMock);
    vi.stubEnv(
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
      "teams-wave5-signing-secret",
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    const openResult = await executeConnectorTool(db, binding, "teams_open_dm", {
      idempotencyKey: randomUUID(),
    });
    expect(openResult).toMatchObject({
      status: "completed",
      result: { data: { conversation: dmConvId } },
    });
    const openCall = teamsMock.sentActivities.find(
      (a) => a.url.endsWith("/v3/conversations"),
    );
    expect(openCall?.body).toMatchObject({
      isGroup: false,
      members: [{ id: `8:orgid:${secondOperatorAad}` }],
    });

    // Can post to own DM, cannot post to owner-user's DM.
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: dmConvId,
        text: "Your morning digest is ready.",
        idempotencyKey: randomUUID(),
      }),
    ).resolves.toMatchObject({ status: "completed" });

    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: otherDmConvId,
        text: "Wrong person's DM",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: "teams_other_user_dm_forbidden",
    });

    // Upload task attachment succeeds in 1:1 DM via file-consent card and fails closed on channels.
    const fileBytes = Buffer.from("Standup report body", "utf8");
    const storedObj = await getStorageService().putFile({
      companyId: fixture.companyId,
      namespace: "attachments",
      originalFilename: "standup.txt",
      contentType: "text/plain",
      body: fileBytes,
    });
    onTestFinished(async () => {
      await getStorageService()
        .deleteObject(fixture.companyId, storedObj.objectKey)
        .catch(() => undefined);
    });
    const [asset] = await db
      .insert(assets)
      .values({
        companyId: fixture.companyId,
        provider: storedObj.provider,
        objectKey: storedObj.objectKey,
        contentType: storedObj.contentType,
        byteSize: storedObj.byteSize,
        sha256: storedObj.sha256,
        originalFilename: storedObj.originalFilename,
      })
      .returning();
    const [attachment] = await db
      .insert(issueAttachments)
      .values({
        companyId: fixture.companyId,
        issueId: routineIssue!.id,
        assetId: asset!.id,
      })
      .returning();

    await expect(
      executeConnectorTool(db, binding, "teams_upload_file", {
        conversation: channelConvId,
        attachmentId: attachment!.id,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: "teams_upload_requires_personal_dm",
    });

    await expect(
      executeConnectorTool(db, binding, "teams_upload_file", {
        conversation: dmConvId,
        attachmentId: attachment!.id,
        idempotencyKey: randomUUID(),
      }),
    ).resolves.toMatchObject({
      status: "completed",
      result: {
        data: {
          conversation: dmConvId,
          attachmentId: attachment!.id,
          consentCardSent: true,
        },
      },
    });

    await service.update(
      endpoint.id,
      { allowDirectMessages: false },
      "owner-user",
    );
    await expect(
      executeConnectorTool(db, binding, "teams_open_dm", {
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow("Direct messages are disabled");
  });

  it("T13 & T14: enforces paginated membership, Allowed Channels read-vs-write separation, Graph RSC missing-scope guidance, 1:1 DM transcript, and SharePoint metadata-only safety", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });
    const fixture = await seedCompany();
    const requesterAad = "00000000-0000-4000-8000-000000000831";
    const tenantId = "00000000-0000-4000-8000-000000000830";
    const teamAadGroupId = "00000000-0000-4000-8000-000000000832";
    const disabledChannel = "19:disabled-writes@thread.tacv2";
    const missingRscChannel = "19:no-rsc@thread.tacv2";
    const unjoinedPrivateChannel = "19:secret-unjoined@thread.tacv2";
    const groupChat = "19:ops-group@thread.v2";
    const personalDm = "a:1personal_dm_t14";

    const externalSharePointFetchSpy = vi.fn();
    const teamsMock = fakeTeamsFetch({
      tenantId,
      teamAadGroupId,
      missingRscConversations: new Set([missingRscChannel]),
      channelsById: {
        [disabledChannel]: {
          id: disabledChannel,
          displayName: "Announcements",
          membershipType: "standard",
        },
        [missingRscChannel]: {
          id: missingRscChannel,
          displayName: "Legacy Channel",
          membershipType: "standard",
        },
        [unjoinedPrivateChannel]: {
          id: unjoinedPrivateChannel,
          displayName: "Exec Private",
          membershipType: "private",
        },
      },
      membersByConversation: {
        [disabledChannel]: [
          // Page 1 does not contain requester; page 2 contains uppercased Entra aadObjectId.
          [
            {
              id: "29:colleague-1",
              aadObjectId: "00000000-0000-4000-8000-000000000901",
              tenantId,
              userRole: "user",
            },
          ],
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad.toUpperCase(),
              tenantId: tenantId.toUpperCase(),
              name: "Alex",
              userRole: "user",
            },
          ],
        ],
        [missingRscChannel]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [unjoinedPrivateChannel]: [
          [
            {
              id: "29:exec-only",
              aadObjectId: "00000000-0000-4000-8000-000000000902",
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [groupChat]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [personalDm]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [disabledChannel]: [
          {
            id: "msg-root-1",
            createdDateTime: "2026-12-21T15:00:00Z",
            from: { user: { id: requesterAad, displayName: "Alex" } },
            body: { contentType: "text", content: "Q1 roadmap freeze Friday" },
            attachments: [
              {
                id: "sp-doc-1",
                name: "Q1-Roadmap.docx",
                contentType: "reference",
                contentUrl:
                  "https://contoso.sharepoint.com/sites/eng/Shared%20Documents/Q1-Roadmap.docx",
              },
            ],
            webUrl:
              "https://teams.microsoft.com/l/message/announcements/msg-root-1",
          },
        ],
        [groupChat]: [
          {
            id: "gc-msg-1",
            createdDateTime: "2026-12-21T16:00:00Z",
            from: { user: { id: requesterAad, displayName: "Alex" } },
            body: { contentType: "text", content: "Group chat incident update" },
          },
        ],
      },
      repliesByMessage: {
        [`${disabledChannel}:msg-root-1`]: [
          {
            id: "reply-1",
            replyToId: "msg-root-1",
            createdDateTime: "2026-12-21T15:05:00Z",
            from: { user: { id: requesterAad, displayName: "Alex" } },
            body: { contentType: "text", content: "Confirmed freeze window" },
          },
        ],
      },
    });

    const guardedFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input).includes("sharepoint.com")) {
        externalSharePointFetchSpy(String(input));
        throw new Error("SSRF: SharePoint URL must never be fetched");
      }
      return teamsMock(input, init);
    }) as typeof fetch;

    const { callbacks, endpoint } = await configuredTeamsEndpoint(
      fixture,
      {
        tenantId,
        allowUnlinkedPeople: false,
        allowGroupChats: false,
        linkedBoardUser: requesterAad,
        fetch: guardedFetch,
      },
    );
    const clientId = endpoint.botExternalId!;
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values([
      {
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        type: "channel",
        providerResourceId: disabledChannel,
        label: "Announcements",
        availability: "available",
        enabled: false, // Disabled in Allowed Channels!
        metadata: { aadGroupId: teamAadGroupId },
      },
      {
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        type: "channel",
        providerResourceId: missingRscChannel,
        label: "Legacy Channel",
        availability: "available",
        enabled: true,
        metadata: { aadGroupId: teamAadGroupId },
      },
    ]);

    // Deliver an admitted 1:1 DM message so task originates in requester's 1:1 DM.
    const dmThreadId = encodedTeamsThread(personalDm, "personal");
    const { thread: dmThread } = makeThread({
      channelId: personalDm,
      id: dmThreadId,
      isDM: true,
      name: "Alex",
    });
    await callbacks.onMessage({
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: dmThread,
      message: makeMessage({
        id: "dm-turn-1",
        threadId: dmThreadId,
        raw: rawTeamsActivity({
          id: "dm-turn-1",
          text: "Check Announcements and our ops group chat",
          conversationId: personalDm,
          conversationType: "personal",
          tenantId,
          botAppId: clientId,
          aadObjectId: requesterAad,
        }),
        text: "Check Announcements and our ops group chat",
        userId: `29:${requesterAad}`,
      }),
      trigger: "direct_message",
    });

    const [dmConversation] = await readChatConversationsByEndpointId(
      endpoint.id,
    );
    const [wakeAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: { issueId: dmConversation!.issueId },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: dmConversation!.issueId,
      responsibleUserId: "owner-user",
      messageIds: [String(wakeAction!.payload.commentId)],
      cause: "instruction",
    });
    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: dmConversation!.issueId,
    };

    vi.stubGlobal("fetch", guardedFetch);
    vi.stubEnv(
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
      "teams-wave5-t13-signing-secret",
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    // Disabled channel in Allowed Channels remains readable via multi-page pagedmembers!
    const history = await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_history",
      { conversation: disabledChannel },
      guardedFetch,
    );
    expect(history).toMatchObject({
      sourceTrust: "untrusted",
      messages: [
        expect.objectContaining({
          id: "msg-root-1",
          text: "Q1 roadmap freeze Friday",
        }),
      ],
    });

    const threadRead = await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_thread",
      { conversation: disabledChannel, messageId: "msg-root-1" },
      guardedFetch,
    );
    expect(threadRead).toMatchObject({
      rootMessage: expect.objectContaining({ id: "msg-root-1" }),
      replies: [
        expect.objectContaining({
          id: "reply-1",
          text: "Confirmed freeze window",
        }),
      ],
    });

    const searchRead = await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_search",
      {
        conversations: [disabledChannel, groupChat],
        query: "freeze",
        limit: 5,
      },
      guardedFetch,
    );
    expect(searchRead).toMatchObject({
      mode: "bounded_history",
      exhaustive: false,
      matches: [expect.objectContaining({ id: "msg-root-1" })],
    });

    // Writing to disabled channel fails closed with 403 teams_channel_responses_disabled!
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: disabledChannel,
        text: "Should be blocked",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: "teams_channel_responses_disabled",
    });

    // Unjoined private channel fails closed with 403 teams_user_not_in_conversation!
    await expect(
      executeMicrosoftTeamsTool(
        db,
        binding,
        "teams_history",
        { conversation: unjoinedPrivateChannel },
        guardedFetch,
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "teams_user_not_in_conversation" },
    });

    // Graph 403 on channel missing RSC fails closed with teams_rsc_permission_missing & manifest guidance!
    await expect(
      executeMicrosoftTeamsTool(
        db,
        binding,
        "teams_history",
        { conversation: missingRscChannel },
        guardedFetch,
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: {
        code: "teams_rsc_permission_missing",
        missingPermissions: ["ChannelMessage.Read.Group"],
      },
    });

    // 1:1 personal DM history serves admitted Paperclip DM turns with explicit scope explanation.
    const dmHistory = await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_history",
      { conversation: personalDm },
      guardedFetch,
    );
    expect(dmHistory).toMatchObject({
      sourceTrust: "untrusted",
      messages: [
        expect.objectContaining({
          id: "dm-turn-1",
          text: "Check Announcements and our ops group chat",
        }),
      ],
      coverage: expect.stringContaining("Chat.Read.All"),
    });

    // SharePoint attachment returns metadata + explicit limitation without ANY external HTTP fetch.
    const fileInfo = await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_file",
      {
        conversation: disabledChannel,
        messageId: "msg-root-1",
        attachmentId: "sp-doc-1",
      },
      guardedFetch,
    );
    expect(fileInfo).toMatchObject({
      file: {
        id: "sp-doc-1",
        name: "Q1-Roadmap.docx",
      },
      content: null,
      limitation: expect.stringContaining(
        "do not claim to have read its contents",
      ),
    });
    expect(externalSharePointFetchSpy).not.toHaveBeenCalled();
  });

  it("T15: records teams_private_source taint before returning private data and blocks cross-channel tool writes and automatic chat_publications", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });
    const fixture = await seedCompany();
    const requesterAad = "00000000-0000-4000-8000-000000000851";
    const tenantId = "00000000-0000-4000-8000-000000000850";
    const publicChannel = "19:public-general@thread.tacv2";
    const privateGroupChat = "19:private-leadership@thread.v2";
    const requesterDm = "a:1requester_t15_dm";

    const teamsMock = fakeTeamsFetch({
      tenantId,
      dmConversationId: requesterDm,
      channelsById: {
        [publicChannel]: {
          id: publicChannel,
          displayName: "General",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [publicChannel]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [privateGroupChat]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [requesterDm]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [privateGroupChat]: [
          {
            id: "priv-1",
            createdDateTime: "2026-12-22T09:00:00Z",
            from: { user: { id: requesterAad, displayName: "Alex" } },
            body: { contentType: "text", content: "Confidential M&A terms" },
          },
        ],
      },
    });

    const { callbacks, endpoint, runtime, service } =
      await configuredTeamsEndpoint(fixture, {
        tenantId,
        allowUnlinkedPeople: false,
        allowGroupChats: true,
        linkedBoardUser: requesterAad,
        fetch: teamsMock as unknown as typeof fetch,
      });
    const clientId = endpoint.botExternalId!;
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values([
      {
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        type: "channel",
        providerResourceId: publicChannel,
        label: "General",
        availability: "available",
        enabled: true,
      },
      {
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        type: "group_chat",
        providerResourceId: privateGroupChat,
        label: "Leadership",
        availability: "available",
        enabled: true,
      },
    ]);

    // Start a task in the private group chat.
    const gcThreadId = encodedTeamsThread(privateGroupChat, "groupChat");
    const { thread: gcThread } = makeThread({
      channelId: privateGroupChat,
      id: gcThreadId,
      name: "Leadership",
    });
    await callbacks.onMessage({
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: gcThread,
      message: makeMessage({
        id: "gc-start-1",
        raw: rawTeamsActivity({
          id: "gc-start-1",
          text: "@Maya summarize leadership notes",
          conversationId: privateGroupChat,
          conversationType: "groupChat",
          tenantId,
          botAppId: clientId,
          aadObjectId: requesterAad,
        }),
        text: "@Maya summarize leadership notes",
        mentioned: true,
        userId: `29:${requesterAad}`,
      }),
      trigger: "mention",
    });

    const [gcConversation] = await readChatConversationsByEndpointId(
      endpoint.id,
    );
    const [wakeAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: {
        issueId: gcConversation!.issueId,
        source: "chat:microsoft-teams",
        wakeCommentId: String(wakeAction!.payload.commentId),
        wakeCommentIds: [String(wakeAction!.payload.commentId)],
      },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: gcConversation!.issueId,
      responsibleUserId: "owner-user",
      messageIds: [String(wakeAction!.payload.commentId)],
      cause: "instruction",
    });
    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: gcConversation!.issueId,
    };

    vi.stubGlobal("fetch", teamsMock);
    vi.stubEnv(
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
      "teams-wave5-t15-signing-secret",
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    // Reading groupChat history commits teams_private_source taint.
    await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_history",
      { conversation: privateGroupChat },
      teamsMock as unknown as typeof fetch,
    );
    const taintActions = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "teams_private_source"),
        ),
      );
    expect(taintActions).toHaveLength(1);

    // Explicit write to publicChannel is BLOCKED by private-source taint!
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: publicChannel,
        text: "Leaking leadership notes to General",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: "teams_private_research_boundary",
    });

    // Explicit write to the source group chat OR requester's 1:1 DM is ALLOWED!
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: privateGroupChat,
        text: "Summary posted in source group chat",
        idempotencyKey: randomUUID(),
      }),
    ).resolves.toMatchObject({ status: "completed" });

    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: requesterDm,
        text: "Summary sent to your 1:1 DM",
        idempotencyKey: randomUUID(),
      }),
    ).resolves.toMatchObject({ status: "completed" });

    // Automatic chat_publications to a different channel on a tainted issue is ALSO blocked by teamsPublicationAllowed!
    expect(
      await teamsPublicationAllowed(
        db,
        fixture.companyId,
        endpoint.id,
        gcConversation!.issueId,
        publicChannel,
        null,
      ),
    ).toBe(false);

    const [publicResource] = await db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.endpointId, endpoint.id),
          eq(chatEndpointResources.providerResourceId, publicChannel),
        ),
      );
    const [crossChannelConv] = await db
      .insert(chatConversations)
      .values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        resourceId: publicResource!.id,
        issueId: gcConversation!.issueId,
        externalConversationId: publicChannel,
        externalThreadId: encodedTeamsThread(
          `${publicChannel};messageid=1700000999000`,
          "channel",
        ),
        externalLabel: "General",
        isDirectMessage: false,
        state: "active",
      })
      .returning();
    const [crossPub] = await db
      .insert(chatPublications)
      .values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        conversationId: crossChannelConv!.id,
        issueId: gcConversation!.issueId,
        idempotencyKey: `tainted-pub-${randomUUID()}`,
        payload: { text: "Auto-publication that must not leak to General" },
        state: "pending",
      })
      .returning();

    const fakeEndpointRuntime = runtime.endpoints.get(endpoint.id)!;
    const postsBefore = fakeEndpointRuntime.posts.length;
    await service.processPendingPublications();
    const [afterPub] = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.id, crossPub!.id));
    expect(afterPub!.state).not.toBe("published");
    expect(fakeEndpointRuntime.posts.length).toBe(postsBefore);

    // Automatic publication back to the originating group chat remains allowed!
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, runId));
    await addSelectedChatFinal({
      agentId: fixture.assignedAgentId,
      body: "Leadership summary complete.",
      companyId: fixture.companyId,
      issueId: gcConversation!.issueId,
      runId,
    });
    await service.processPendingPublications();
    expect(
      fakeEndpointRuntime.posts.some((p) =>
        p.text.includes("Leadership summary complete."),
      ),
    ).toBe(true);
  });

  it("T16 & T17: governs teams_delete_message approvals + target-change 409, enforces idempotency/uncertain fencing/Retry-After, and keeps idle-history-proof quiet", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });
    const fixture = await seedCompany();
    const requesterAad = "00000000-0000-4000-8000-000000000861";
    const tenantId = "00000000-0000-4000-8000-000000000860";
    const teamAadGroupId = "00000000-0000-4000-8000-000000000862";
    const channelId = "19:ops-channel@thread.tacv2";
    const rootMsgId = "1700000600000";

    const teamsMock = fakeTeamsFetch({
      tenantId,
      teamAadGroupId,
      channelsById: {
        [channelId]: {
          id: channelId,
          displayName: "Ops",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [channelId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [channelId]: [
          {
            id: rootMsgId,
            createdDateTime: "2026-12-23T10:00:00Z",
            from: { user: { id: requesterAad, displayName: "Alex" } },
            body: { contentType: "text", content: "Human root message" },
          },
        ],
      },
    });

    const { callbacks, endpoint } = await configuredTeamsEndpoint(
      fixture,
      {
        tenantId,
        clientId: "00000000-0000-4000-8000-000000000869",
        allowUnlinkedPeople: false,
        linkedBoardUser: requesterAad,
        fetch: teamsMock as unknown as typeof fetch,
      },
    );
    const clientId = endpoint.botExternalId!;
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      type: "channel",
      providerResourceId: channelId,
      label: "Ops",
      availability: "available",
      enabled: true,
      metadata: { aadGroupId: teamAadGroupId },
    });

    const threadConvId = `${channelId};messageid=${rootMsgId}`;
    const { thread } = makeThread({
      channelId,
      id: encodedTeamsThread(threadConvId, "channel"),
      name: "Ops",
    });
    await callbacks.onMessage({
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread,
      message: makeMessage({
        id: rootMsgId,
        raw: rawTeamsActivity({
          id: rootMsgId,
          text: "@Maya post status and manage updates",
          conversationId: threadConvId,
          conversationType: "channel",
          tenantId,
          botAppId: clientId,
          aadObjectId: requesterAad,
          teamAadGroupId,
        }),
        text: "@Maya post status and manage updates",
        mentioned: true,
        userId: `29:${requesterAad}`,
      }),
      trigger: "mention",
    });

    const [conversation] = await readChatConversationsByEndpointId(endpoint.id);
    const [wakeAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: { issueId: conversation!.issueId },
    });
    const origin = await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: conversation!.issueId,
      responsibleUserId: "owner-user",
      messageIds: [String(wakeAction!.payload.commentId)],
      cause: "instruction",
    });
    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: conversation!.issueId,
    };

    vi.stubGlobal("fetch", teamsMock);
    vi.stubEnv(
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
      "teams-wave5-t16-t17-signing-secret",
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    // T17a: Idempotent replay + 409 conflict on argument mismatch + explicit duplicate publication suppression.
    const postKey = randomUUID();
    const postArgs = {
      conversation: channelId,
      replyToId: rootMsgId,
      text: "Deployment window opened.",
      idempotencyKey: postKey,
    };
    const firstPost = await executeConnectorTool(
      db,
      binding,
      "teams_post_message",
      postArgs,
    );
    expect(firstPost).toMatchObject({ status: "completed" });
    const botMsgId = String(
      (firstPost as { result: { data: { messageId: string } } }).result.data
        .messageId,
    );
    const actionId = String(
      (firstPost as { result: { data: { actionId: string } } }).result.data
        .actionId,
    );

    // Replaying exact same idempotencyKey + args replays receipt without a second POST.
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", postArgs),
    ).resolves.toMatchObject({ status: "replayed" });
    expect(
      teamsMock.sentActivities.filter((a) => a.method === "POST"),
    ).toHaveLength(1);

    // Different args with same idempotencyKey fails with 409 conflict.
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        ...postArgs,
        text: "Different body with reused key",
      }),
    ).rejects.toMatchObject({
      status: 409,
      reasonCode: "teams_idempotency_conflict",
    });

    // Explicit send suppresses identical automatic final reply and holds while uncertain.
    const [finalComment] = await db
      .insert(issueComments)
      .values({
        companyId: binding.companyId,
        issueId: binding.issueId,
        authorAgentId: binding.agentId,
        createdByRunId: runId,
        body: postArgs.text,
      })
      .returning();
    const candidatePub = {
      companyId: binding.companyId,
      issueId: binding.issueId,
      endpointId: endpoint.id,
      conversationId: conversation!.id,
      commentId: finalComment!.id,
      payload: { text: postArgs.text },
    } as Parameters<typeof microsoftTeamsExplicitPublicationDuplicate>[1];
    await expect(
      microsoftTeamsExplicitPublicationDuplicate(db, candidatePub),
    ).resolves.toBe("delivered");
    await expect(
      microsoftTeamsExplicitPublicationDuplicate(db, {
        ...candidatePub,
        payload: { text: "Distinct follow-up summary" },
      }),
    ).resolves.toBeNull();

    // Posting identical text to a DIFFERENT thread (or top-level channel) must NOT suppress the originating thread's final reply!
    const otherThreadText = "Other thread explicit post";
    await executeConnectorTool(db, binding, "teams_post_message", {
      conversation: channelId,
      replyToId: "different-thread-root-999",
      text: otherThreadText,
      idempotencyKey: randomUUID(),
    });
    const [otherThreadFinalComment] = await db
      .insert(issueComments)
      .values({
        companyId: binding.companyId,
        issueId: binding.issueId,
        authorAgentId: binding.agentId,
        createdByRunId: runId,
        body: otherThreadText,
      })
      .returning();
    await expect(
      microsoftTeamsExplicitPublicationDuplicate(db, {
        ...candidatePub,
        commentId: otherThreadFinalComment!.id,
        payload: { text: otherThreadText },
      }),
    ).resolves.toBeNull();

    // T17b: 429 Retry-After rejection and atomic keyed retry claim once retryAt elapses.
    teamsMock.setNextPostRateLimit(120);
    const rateLimitedArgs = {
      conversation: channelId,
      text: "Rate limited update",
      idempotencyKey: randomUUID(),
    };
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", rateLimitedArgs),
    ).rejects.toMatchObject({
      status: 429,
      details: { state: "failed", actionId: expect.any(String) },
    });
    const [limitedAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(
            chatActions.providerActionId,
            `teams-tool:${binding.issueId}:${rateLimitedArgs.idempotencyKey}`,
          ),
        ),
      );
    // Before retryAt expires, retry is refused without hitting network.
    const postsBeforeEarlyRetry = teamsMock.sentActivities.filter(
      (a) => a.method === "POST",
    ).length;
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", rateLimitedArgs),
    ).rejects.toMatchObject({
      reasonCode: "teams_rate_limited",
      details: { replayed: true },
    });
    expect(
      teamsMock.sentActivities.filter((a) => a.method === "POST"),
    ).toHaveLength(postsBeforeEarlyRetry);

    // Once retryAt has elapsed, the same key claims retry and delivers cleanly.
    await db
      .update(chatActions)
      .set({
        result: {
          ...limitedAction!.result,
          retryAt: new Date(0).toISOString(),
        },
      })
      .where(eq(chatActions.id, limitedAction!.id));
    await expect(
      executeConnectorTool(db, binding, "teams_post_message", rateLimitedArgs),
    ).resolves.toMatchObject({ status: "completed" });
    expect(
      teamsMock.sentActivities.filter((a) => a.method === "POST"),
    ).toHaveLength(postsBeforeEarlyRetry + 1);

    // T17c: Definite preflight 403 does NOT fence recovery, whereas mid-flight transport drop records uncertain receipt and fences recovery!
    await expect(
      executeConnectorTool(db, binding, "teams_update_message", {
        conversation: channelId,
        messageId: rootMsgId, // Human message, not bot-authored!
        text: "Cannot edit human message",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: "teams_not_bot_message",
    });

    const recoveryRun1 = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: recoveryRun1,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      retryOfRunId: runId,
      createdAt: new Date(Date.now() + 1000),
      contextSnapshot: {
        issueId: conversation!.issueId,
        recoverySourceRunId: runId,
      },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: recoveryRun1,
      issueId: conversation!.issueId,
      responsibleUserId: "owner-user",
      parentContextId: origin.id,
      cause: "recovery",
    });
    expect(
      await unresolvedRecoveryToolInvocation(db, {
        companyId: fixture.companyId,
        issueId: conversation!.issueId,
        runId: recoveryRun1,
        connectionId: endpoint.connectionId,
        toolName: `teams-bot.${endpoint.id}:teams_update_message`,
        risk: "write",
      }),
    ).toBeNull();

    // Now simulate mid-flight transport drop during teams_post_message.
    const uncertainKey = randomUUID();
    const droppingFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (
        (init?.method ?? "GET").toUpperCase() === "POST" &&
        String(input).includes("/activities")
      ) {
        throw new Error("socket hang up after request bytes sent");
      }
      return teamsMock(input, init);
    }) as typeof fetch;
    vi.stubGlobal("fetch", droppingFetch);

    await expect(
      executeConnectorTool(db, binding, "teams_post_message", {
        conversation: channelId,
        text: "Uncertain network drop message",
        idempotencyKey: uncertainKey,
      }),
    ).rejects.toMatchObject({
      details: { state: "uncertain" },
    });

    const [uncertainAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(
            chatActions.providerActionId,
            `teams-tool:${binding.issueId}:${uncertainKey}`,
          ),
        ),
      );
    expect(uncertainAction!.status).toBe("uncertain");

    // Recovery run MUST be fenced by the unresolved uncertain receipt!
    const fencedInvocationId = await unresolvedRecoveryToolInvocation(db, {
      companyId: fixture.companyId,
      issueId: conversation!.issueId,
      runId: recoveryRun1,
      connectionId: endpoint.connectionId,
      toolName: `teams-bot.${endpoint.id}:teams_post_message`,
      risk: "write",
    });
    expect(fencedInvocationId).toBe(uncertainAction!.payload.invocationId);

    // Restore fetch and reconcile via teams_delivery when Graph sees the stamped message.
    vi.stubGlobal("fetch", teamsMock);
    const reconcileMock = fakeTeamsFetch({
      tenantId,
      teamAadGroupId,
      channelsById: {
        [channelId]: {
          id: channelId,
          displayName: "Ops",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [channelId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [channelId]: [
          {
            id: "reconciled-msg-99",
            createdDateTime: "2026-12-23T10:15:00Z",
            from: { application: { id: clientId, displayName: "Maya" } },
            body: { contentType: "text", content: "Uncertain network drop message" },
            channelData: { paperclipIdempotencyKey: uncertainKey },
          },
        ],
      },
    });
    const deliveryStatus = await executeMicrosoftTeamsTool(
      db,
      binding,
      "teams_delivery",
      { actionId: uncertainAction!.id },
      reconcileMock as unknown as typeof fetch,
    );
    expect(deliveryStatus).toMatchObject({
      state: "delivered",
      receipt: { messageId: "reconciled-msg-99", reconciled: true },
    });

    // Once reconciled to processed, recovery is no longer fenced!
    expect(
      await unresolvedRecoveryToolInvocation(db, {
        companyId: fixture.companyId,
        issueId: conversation!.issueId,
        runId: recoveryRun1,
        connectionId: endpoint.connectionId,
        toolName: `teams-bot.${endpoint.id}:teams_post_message`,
        risk: "write",
      }),
    ).toBeNull();

    // T16: Governed teams_delete_message enters require_approval, executes after run completes,
    // rejects deleting non-bot messages, and fails 409 approved_tool_target_changed on post-approval drift!
    await expect(
      executeConnectorTool(db, binding, "teams_delete_message", {
        conversation: channelId,
        messageId: botMsgId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: expect.stringMatching(/approval/),
    });
    expect(
      teamsMock.sentActivities.some((a) => a.method === "DELETE"),
    ).toBe(false);

    const approvalsList = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, fixture.companyId));
    expect(approvalsList).toHaveLength(1);

    // Originating run completes before human approves.
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded" })
      .where(eq(heartbeatRuns.id, runId));

    const gateway = createToolGatewayService(db);
    await gateway.approveActionRequest({
      companyId: fixture.companyId,
      actionRequestId: approvalsList[0]!.id,
      actor: { userId: "owner-user" },
    });
    const [approvedInv] = await db
      .select()
      .from(toolInvocations)
      .where(eq(toolInvocations.id, approvalsList[0]!.invocationId));
    expect(approvedInv).toMatchObject({
      status: "succeeded",
      approvalState: "approved",
    });
    expect(
      teamsMock.sentActivities.filter((a) => a.method === "DELETE"),
    ).toHaveLength(1);

    // Queue a second delete approval, then mutate channel permissions before approving -> 409 approved_tool_target_changed!
    await db
      .update(heartbeatRuns)
      .set({ status: "running" })
      .where(eq(heartbeatRuns.id, runId));
    const secondPost = await executeConnectorTool(
      db,
      binding,
      "teams_post_message",
      {
        conversation: channelId,
        text: "Second bot message",
        idempotencyKey: randomUUID(),
      },
    );
    const secondBotMsgId = String(
      (secondPost as { result: { data: { messageId: string } } }).result.data
        .messageId,
    );
    await expect(
      executeConnectorTool(db, binding, "teams_delete_message", {
        conversation: channelId,
        messageId: secondBotMsgId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      reasonCode: expect.stringMatching(/approval/),
    });

    const allApprovals = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, fixture.companyId));
    const secondApproval = allApprovals.find(
      (a) => a.id !== approvalsList[0]!.id,
    )!;

    // Mutate endpoint reach / Allowed Channels revision while keeping originating channel valid -> 409 approved_tool_target_changed!
    await db
      .update(chatEndpoints)
      .set({ allowDirectMessages: false })
      .where(eq(chatEndpoints.id, endpoint.id));

    await expect(
      gateway.approveActionRequest({
        companyId: fixture.companyId,
        actionRequestId: secondApproval.id,
        actor: { userId: "owner-user" },
      }),
    ).rejects.toMatchObject({
      status: 409,
      reasonCode: "approved_tool_target_changed",
    });

    // Disabling the originating channel itself in Allowed Channels revokes tool authority outright -> 404 tool_not_found!
    await db
      .update(chatEndpointResources)
      .set({ enabled: false })
      .where(
        and(
          eq(chatEndpointResources.endpointId, endpoint.id),
          eq(chatEndpointResources.providerResourceId, channelId),
        ),
      );
    await expect(
      gateway.approveActionRequest({
        companyId: fixture.companyId,
        actionRequestId: secondApproval.id,
        actor: { userId: "owner-user" },
      }),
    ).rejects.toMatchObject({
      status: 404,
      reasonCode: "tool_not_found",
    });

    // T17d: Sleep-aware idle proof stays quiet for settled teams_tool_write & teams_private_source rows!
    expect(await chatHistoryActionBlocks(db, actionId)).toBe(false);
    expect(await chatHistoryActionBlocks(db, uncertainAction!.id)).toBe(false);
    expect(idleWorkSnapshot().active).toBe(0);
  });

  it("completes end-to-end teams_upload_file fileConsent/invoke (accept -> OneDrive PUT -> FileInfoCard, decline, revoked link), enforces cross-bot privacy, DM paging + multi-file matching, post-send response uncertainty, and deadlock-free revokeLink concurrency", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });
    const fixture = await seedCompany();
    const requesterAad = "00000000-0000-4000-8000-000000000881";
    const tenantId = "00000000-0000-4000-8000-000000000880";
    const botAppId = "00000000-0000-4000-8000-000000000882";
    const secondBotAppId = "00000000-0000-4000-8000-000000000883";
    const dmConvId = "a:1consent_dm_flow";
    const privateGroupId = "19:cross-bot-secret@thread.v2";
    const secondBotChannel = "19:bot-b-public@thread.tacv2";

    const teamsMock = fakeTeamsFetch({
      tenantId,
      botAppId,
      dmConversationId: dmConvId,
      channelsById: {
        [secondBotChannel]: {
          id: secondBotChannel,
          displayName: "Public B",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [dmConvId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [privateGroupId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [secondBotChannel]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [privateGroupId]: [
          {
            id: "secret-gc-1",
            createdDateTime: "2026-12-23T12:00:00Z",
            from: { user: { id: requesterAad, displayName: "Alex" } },
            body: { contentType: "text", content: "Confidential M&A figures" },
          },
        ],
      },
    });

    const consentHandlers = new Map<
      string,
      (context: { activity: unknown }) => Promise<{ status: number }>
    >();
    const uploadedFileCards: Array<{ threadId: string; card: unknown }> = [];
    const oneDriveUploads: Array<{ url: string; body: string }> = [];

    const runtime = new FakeChatSdkRuntime();
    const origReplace = runtime.replaceEndpoint.bind(runtime);
    vi.spyOn(runtime, "replaceEndpoint").mockImplementation(async (opts) => {
      const instance = await origReplace(opts);
      Object.assign(instance, {
        sendTeamsUploadedFileCard: async (threadId: string, card: unknown) => {
          uploadedFileCards.push({ threadId, card });
          return { id: `file-info-msg-${uploadedFileCards.length}` };
        },
      });
      if (
        opts.providerConfig.provider === "microsoft-teams" &&
        opts.callbacks.onTeamsFileConsent &&
        String(opts.providerConfig.credentials.appId).toLowerCase() === botAppId
      ) {
        consentHandlers.clear();
        installTeamsFileConsentHook(
          { on: (name, cb) => consentHandlers.set(name, cb) },
          {
            companyId: opts.companyId,
            endpointId: opts.endpointId,
            tenantId: String(opts.providerConfig.credentials.appTenantId),
            botAppId: String(opts.providerConfig.credentials.appId),
            onConsent: async (event) =>
              opts.callbacks.onTeamsFileConsent!({
                endpointId: opts.endpointId,
                provider: "microsoft-teams",
                event,
              }),
          },
        );
      }
      return instance;
    });

    const { service } = h.createService(
      runtime,
      teamsMock as unknown as typeof fetch,
      {
        teamsFileUploadRequest: (async (url, init) => {
          const rawBytes = Buffer.isBuffer(init?.body)
            ? init.body
            : Buffer.from(String(init?.body ?? ""), "utf8");
          oneDriveUploads.push({
            url: String(url),
            body: rawBytes.toString("utf8"),
          });
          return Response.json(
            {
              id: "01DRIVEITEM00001",
              name: "q4-audit.txt",
              size: rawBytes.length,
            },
            {
              status: 201,
              headers: { "content-type": "application/json" },
            },
          );
        }) as NonNullable<
          Parameters<typeof h.createService>[2]
        >["teamsFileUploadRequest"],
      },
    );

    const createdEndpointA = await service.create(
      fixture.companyId,
      {
        provider: "microsoft-teams",
        assignedAgentId: fixture.assignedAgentId,
        name: "Maya Bot A",
      },
      "owner-user",
    );
    await service.update(
      createdEndpointA.id,
      { allowUnlinkedPeople: false, allowGroupChats: true },
      "owner-user",
    );
    await service.configure(
      createdEndpointA.id,
      {
        action: "configure",
        credentials: {
          clientId: botAppId,
          tenantId,
          clientSecret: "teams-secret-a",
        },
      },
      "owner-user",
    );
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, createdEndpointA.id));
    const endpointA = await service.get(createdEndpointA.id);

    const [principalA] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId: fixture.companyId,
        provider: "microsoft-teams",
        providerAccountId: tenantId,
        externalId: requesterAad,
      })
      .returning();
    await db.insert(chatIdentityLinks).values({
      companyId: fixture.companyId,
      endpointId: endpointA.id,
      principalId: principalA!.id,
      paperclipUserId: "owner-user",
      status: "linked",
      confirmedAt: new Date(),
    });

    // Configure a second Teams bot (Bot B) assigned to the same agent to test cross-bot private taint!
    const createdEndpointB = await service.create(
      fixture.companyId,
      {
        provider: "microsoft-teams",
        assignedAgentId: fixture.assignedAgentId,
        name: "Maya Bot B",
      },
      "owner-user",
    );
    await service.update(
      createdEndpointB.id,
      { allowUnlinkedPeople: false },
      "owner-user",
    );
    await service.configure(
      createdEndpointB.id,
      {
        action: "configure",
        credentials: {
          clientId: secondBotAppId,
          tenantId,
          clientSecret: "teams-secret-b",
        },
      },
      "owner-user",
    );
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, createdEndpointB.id));
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: createdEndpointB.id,
      type: "channel",
      providerResourceId: secondBotChannel,
      label: "Public B",
      availability: "available",
      enabled: true,
    });
    await db.insert(chatIdentityLinks).values({
      companyId: fixture.companyId,
      endpointId: createdEndpointB.id,
      principalId: principalA!.id,
      paperclipUserId: "owner-user",
      status: "linked",
      confirmedAt: new Date(),
    });

    // Deliver 3 admitted 1:1 DM turns on Bot A (the third carrying TWO distinct text files!) to test DM paging + multi-file matching.
    const callbacksA = runtime.configurations.get(endpointA.id)!.callbacks;
    const dmThreadId = encodedTeamsThread(dmConvId, "personal");
    const { thread: dmThread } = makeThread({
      channelId: dmConvId,
      id: dmThreadId,
      isDM: true,
      name: "Alex",
    });

    for (const [idx, text] of [
      "First older DM turn",
      "Second middle DM turn",
    ].entries()) {
      await callbacksA.onMessage({
        endpointId: endpointA.id,
        provider: "microsoft-teams",
        thread: dmThread,
        message: makeMessage({
          id: `dm-page-${idx + 1}`,
          threadId: dmThreadId,
          raw: rawTeamsActivity({
            id: `dm-page-${idx + 1}`,
            text,
            conversationId: dmConvId,
            conversationType: "personal",
            tenantId,
            botAppId,
            aadObjectId: requesterAad,
          }),
          text,
          userId: `29:${requesterAad}`,
        }),
        trigger: "direct_message",
      });
    }

    await callbacksA.onMessage({
      endpointId: endpointA.id,
      provider: "microsoft-teams",
      thread: dmThread,
      message: makeMessage({
        id: "dm-multi-att",
        threadId: dmThreadId,
        attachments: [
          { type: "file", name: "first.txt", mimeType: "text/plain" },
          { type: "file", name: "second.txt", mimeType: "text/plain" },
        ],
        raw: rawTeamsActivity({
          id: "dm-multi-att",
          text: "Compare these two files",
          conversationId: dmConvId,
          conversationType: "personal",
          tenantId,
          botAppId,
          aadObjectId: requesterAad,
        }),
        text: "Compare these two files",
        userId: `29:${requesterAad}`,
      }),
      trigger: "direct_message",
    });

    const [dmConversation] = await readChatConversationsByEndpointId(
      endpointA.id,
    );
    const comments = await h.readIssueCommentsByIssueId(
      dmConversation!.issueId,
    );
    const multiAttComment = comments.at(-1)!;

    // Seed two distinct stored attachments on multiAttComment and verify teams_file returns the SECOND file's exact bytes!
    const storedFirst = await getStorageService().putFile({
      companyId: fixture.companyId,
      namespace: "attachments",
      originalFilename: "first.txt",
      contentType: "text/plain",
      body: Buffer.from("FIRST_FILE_ONLY_CONTENT", "utf8"),
    });
    const storedSecond = await getStorageService().putFile({
      companyId: fixture.companyId,
      namespace: "attachments",
      originalFilename: "second.txt",
      contentType: "text/plain",
      body: Buffer.from("SECOND_FILE_EXACT_CONTENT", "utf8"),
    });
    const storedOutbound = await getStorageService().putFile({
      companyId: fixture.companyId,
      namespace: "attachments",
      originalFilename: "q4-audit.txt",
      contentType: "text/plain",
      body: Buffer.from("Approved Q4 audit deliverable bytes", "utf8"),
    });
    onTestFinished(async () => {
      for (const obj of [storedFirst, storedSecond, storedOutbound]) {
        await getStorageService()
          .deleteObject(fixture.companyId, obj.objectKey)
          .catch(() => undefined);
      }
    });

    const insertedAssets = await db
      .insert(assets)
      .values([storedFirst, storedSecond, storedOutbound].map((s) => ({
        companyId: fixture.companyId,
        provider: s.provider,
        objectKey: s.objectKey,
        contentType: s.contentType,
        byteSize: s.byteSize,
        sha256: s.sha256,
        originalFilename: s.originalFilename,
      })))
      .returning();
    await db.insert(issueAttachments).values([
      {
        companyId: fixture.companyId,
        issueId: dmConversation!.issueId,
        issueCommentId: multiAttComment.id,
        assetId: insertedAssets[0]!.id,
      },
      {
        companyId: fixture.companyId,
        issueId: dmConversation!.issueId,
        issueCommentId: multiAttComment.id,
        assetId: insertedAssets[1]!.id,
      },
    ]);
    const [outboundAttachment] = await db
      .insert(issueAttachments)
      .values({
        companyId: fixture.companyId,
        issueId: dmConversation!.issueId,
        assetId: insertedAssets[2]!.id,
      })
      .returning();

    const [wakeAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpointA.id),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: {
        issueId: dmConversation!.issueId,
        chatWakeActionId: wakeAction!.id,
      },
    });
    const origin = await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: dmConversation!.issueId,
      responsibleUserId: "owner-user",
      cause: "chat_message",
    });

    const bindingA = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: dmConversation!.issueId,
      endpointId: endpointA.id,
    };

    vi.stubGlobal("fetch", teamsMock);
    vi.stubEnv(
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
      "teams-wave5-signing-secret",
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    await resolveConnectorAssignments(db, {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId,
      issueId: dmConversation!.issueId,
    });

    // 1. Personal-DM history cursor pagination + shared dm-attachment-2 ID + exact second-file bytes!
    const page1 = (await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_history",
      { conversation: dmConvId, limit: 2 },
      teamsMock as unknown as typeof fetch,
    )) as {
      messages: Array<{ id: string; attachments: Array<{ id: string; name: string }> }>;
      hasMore: boolean;
      nextCursor: string;
    };
    expect(page1.messages.map((m) => m.id)).toEqual([
      "dm-multi-att",
      "dm-page-2",
    ]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor.length).toBeGreaterThan(0);
    expect(page1.messages[0]!.attachments).toEqual([
      expect.objectContaining({ id: "dm-attachment-1", name: "first.txt" }),
      expect.objectContaining({ id: "dm-attachment-2", name: "second.txt" }),
    ]);

    const page2 = (await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_history",
      { conversation: dmConvId, limit: 2, cursor: page1.nextCursor },
      teamsMock as unknown as typeof fetch,
    )) as { messages: Array<{ id: string }>; hasMore: boolean; nextCursor: string };
    expect(page2.messages.map((m) => m.id)).toEqual(["dm-page-1"]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBe("");

    // Requesting dm-attachment-2 (returned by teams_history) returns SECOND_FILE_EXACT_CONTENT, never FIRST_FILE_ONLY_CONTENT!
    const secondFileRead = (await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_file",
      {
        conversation: dmConvId,
        messageId: "dm-multi-att",
        attachmentId: "dm-attachment-2",
      },
      teamsMock as unknown as typeof fetch,
    )) as { file: { id: string; name: string }; content: string };
    expect(secondFileRead).toMatchObject({
      file: { id: "dm-attachment-2", name: "second.txt" },
      content: "SECOND_FILE_EXACT_CONTENT",
    });

    // 1b. Personal-DM lifecycle edits and soft-deletes apply to teams_history, teams_message, and teams_file!
    await callbacksA.onMessageUpdated!({
      endpointId: endpointA.id,
      provider: "microsoft-teams",
      thread: dmThread,
      message: makeMessage({
        id: "dm-page-2",
        threadId: dmThreadId,
        raw: rawTeamsActivity({
          id: "dm-page-2",
          text: "Edited middle DM turn",
          conversationId: dmConvId,
          conversationType: "personal",
          tenantId,
          botAppId,
          aadObjectId: requesterAad,
        }),
        text: "Edited middle DM turn",
        userId: `29:${requesterAad}`,
      }),
    });
    const editedSingleMsg = (await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_message",
      { conversation: dmConvId, messageId: "dm-page-2" },
      teamsMock as unknown as typeof fetch,
    )) as { message: { id: string; text: string; lastModifiedDateTime: string | null } };
    expect(editedSingleMsg.message).toMatchObject({
      id: "dm-page-2",
      text: "Edited middle DM turn",
      lastModifiedDateTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });

    // Editing dm-multi-att overlays updated text and revokes stale pre-edit attachment reads via teams_file!
    await callbacksA.onMessageUpdated!({
      endpointId: endpointA.id,
      provider: "microsoft-teams",
      thread: dmThread,
      message: makeMessage({
        id: "dm-multi-att",
        threadId: dmThreadId,
        raw: rawTeamsActivity({
          id: "dm-multi-att",
          text: "Compare without old attachments",
          conversationId: dmConvId,
          conversationType: "personal",
          tenantId,
          botAppId,
          aadObjectId: requesterAad,
        }),
        text: "Compare without old attachments",
        userId: `29:${requesterAad}`,
      }),
    });
    const editedAttMsg = (await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_message",
      { conversation: dmConvId, messageId: "dm-multi-att" },
      teamsMock as unknown as typeof fetch,
    )) as { message: { text: string; attachments: unknown[] } };
    expect(editedAttMsg.message).toMatchObject({
      text: "Compare without old attachments",
      attachments: [],
    });
    await expect(
      executeMicrosoftTeamsTool(
        db,
        bindingA,
        "teams_file",
        {
          conversation: dmConvId,
          messageId: "dm-multi-att",
          attachmentId: "dm-attachment-2",
        },
        teamsMock as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({
      details: { code: "teams_attachment_not_found" },
    });

    // Soft-deleting dm-page-2 and dm-multi-att removes them from teams_history and rejects teams_message & teams_file!
    for (const deletedId of ["dm-page-2", "dm-multi-att"]) {
      await callbacksA.onMessageDeleted!({
        endpointId: endpointA.id,
        provider: "microsoft-teams",
        event: {
          adapter: dmThread.adapter,
          channelId: dmConvId,
          platform: "teams",
          messageId: deletedId,
          threadId: dmThreadId,
          deletedAt: new Date("2026-12-23T12:07:00.000Z"),
          raw: rawTeamsActivity({
            id: deletedId,
            text: "",
            conversationId: dmConvId,
            conversationType: "personal",
            tenantId,
            botAppId,
            aadObjectId: requesterAad,
          }),
        },
      });
    }
    const postDeleteHistory = (await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_history",
      { conversation: dmConvId, limit: 5 },
      teamsMock as unknown as typeof fetch,
    )) as { messages: Array<{ id: string; text: string }>; hasMore: boolean };
    expect(postDeleteHistory.messages.map((m) => m.id)).toEqual(["dm-page-1"]);
    expect(postDeleteHistory.hasMore).toBe(false);
    await expect(
      executeMicrosoftTeamsTool(
        db,
        bindingA,
        "teams_message",
        { conversation: dmConvId, messageId: "dm-page-2" },
        teamsMock as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({
      details: { code: "teams_personal_history_graph_scope_missing" },
    });
    await expect(
      executeMicrosoftTeamsTool(
        db,
        bindingA,
        "teams_file",
        {
          conversation: dmConvId,
          messageId: "dm-multi-att",
          attachmentId: "dm-attachment-1",
        },
        teamsMock as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({
      details: { code: "teams_personal_history_graph_scope_missing" },
    });

    // 2. Cross-bot privacy taint: reading privateGroupId via Bot A blocks Bot B writes and publications!
    await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_history",
      { conversation: privateGroupId },
      teamsMock as unknown as typeof fetch,
    );
    expect(
      await teamsPublicationAllowed(
        db,
        fixture.companyId,
        createdEndpointB.id,
        dmConversation!.issueId,
        secondBotChannel,
        requesterAad,
      ),
    ).toBe(false);

    // 3. End-to-end teams_upload_file -> fileConsent/invoke (accept -> OneDrive PUT -> FileInfoCard, plus decline & revoked link)!
    const uploadRes = (await executeConnectorTool(
      db,
      bindingA,
      "teams_upload_file",
      {
        conversation: dmConvId,
        attachmentId: outboundAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as {
      result: {
        data: {
          actionId: string;
          state: string;
          messageId: string;
          consentPhase: string;
          sealedConsentBinding?: unknown;
        };
      };
    };
    expect(uploadRes.result.data.state).toBe("awaiting_consent");
    expect(uploadRes.result.data.consentPhase).toBe("awaiting_consent");
    // Internal sealed ciphertext is never exposed in model tool output.
    expect(uploadRes.result.data.sealedConsentBinding).toBeUndefined();

    // Unfinished consent cards report state: "awaiting_consent", never "delivered".
    const preAcceptDeliveryStatus = await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_delivery",
      { actionId: uploadRes.result.data.actionId },
      teamsMock as unknown as typeof fetch,
    );
    expect(preAcceptDeliveryStatus).toMatchObject({
      state: "awaiting_consent",
      receipt: {
        consentPhase: "awaiting_consent",
      },
    });

    const sentConsentAct = teamsMock.sentActivities.at(-1)!;
    const cardAttachment = (
      sentConsentAct.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown>; declineContext: Record<string, unknown> };
      }>
    )[0]!;

    // Verify sdkState.connect() resolves saved regional serviceUrl and teams:channelContext from chat_sdk_state
    // and persists newly opened DM routes back into chat_sdk_state!
    const verifyAdapter = new PaperclipChatSdkStateAdapter({
      companyId: fixture.companyId,
      endpointId: endpointA.id,
      persistence: createChatSdkStatePersistence(db),
    });
    await verifyAdapter.connect();
    const emeaChannelId = "19:emea-only@thread.tacv2";
    const emeaTeamGuid = "00000000-0000-4000-8000-000000000991";
    await verifyAdapter.set(
      teamsConversationRouteStateKey(emeaChannelId),
      "https://smba.trafficmanager.net/emea",
      60_000,
    );
    await verifyAdapter.set(
      `teams:channelContext:${emeaChannelId}`,
      JSON.stringify({ teamId: emeaTeamGuid, channelId: emeaChannelId }),
      60_000,
    );
    const seenClientUrls: string[] = [];
    const directClient = createMicrosoftTeamsClient(
      db,
      {
        companyId: fixture.companyId,
        endpointId: endpointA.id,
        tenantId,
        clientId: botAppId,
        clientSecret: "teams-secret-a",
      },
      (async (input: string | URL | Request, init?: RequestInit) => {
        seenClientUrls.push(String(input));
        if (String(input).endsWith("/v3/conversations")) {
          return Response.json({
            id: "a:emea-opened-dm",
            serviceUrl: "https://smba.trafficmanager.net/emea/",
          });
        }
        return teamsMock(input, init);
      }) as typeof fetch,
    );
    expect(await directClient.resolveChannelContext(emeaChannelId)).toEqual({
      teamId: emeaTeamGuid,
      channelId: emeaChannelId,
    });
    await directClient
      .getPagedMembers({ conversationId: emeaChannelId })
      .catch(() => null);
    expect(
      seenClientUrls.some((u) =>
        u.startsWith("https://smba.trafficmanager.net/emea/v3/conversations/"),
      ),
    ).toBe(true);
    await directClient.openDm({
      providerUserId: `29:${requesterAad}`,
      tenantId,
    });
    expect(
      await verifyAdapter.get<string>(
        teamsConversationRouteStateKey("a:emea-opened-dm"),
      ),
    ).toBe("https://smba.trafficmanager.net/emea");

    // Complete the originating agent run BEFORE the user clicks Allow in Teams (real-world async flow)!
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));

    const acceptInvoke = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "consent-accept-1",
        replyToId: uploadRes.result.data.messageId,
        from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
        recipient: { id: `28:${botAppId}` },
        conversation: { id: dmConvId, conversationType: "personal", tenantId },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: cardAttachment.content.acceptContext,
          uploadInfo: {
            name: "q4-audit.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/alex/upload-session-1",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/q4-audit.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(acceptInvoke.status).toBe(200);
    expect(oneDriveUploads).toEqual([
      {
        url: "https://contoso-my.sharepoint.com/personal/alex/upload-session-1",
        body: "Approved Q4 audit deliverable bytes",
      },
    ]);
    expect(uploadedFileCards).toHaveLength(1);

    // Re-activate runId for subsequent tool-gateway invocations in this test case.
    await db
      .update(heartbeatRuns)
      .set({ status: "running", finishedAt: null })
      .where(eq(heartbeatRuns.id, runId));

    const deliveryStatus = await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_delivery",
      { actionId: uploadRes.result.data.actionId },
      teamsMock as unknown as typeof fetch,
    );
    expect(deliveryStatus).toMatchObject({
      state: "delivered",
      receipt: {
        consentPhase: "delivered",
        fileInfoMessageId: "file-info-msg-1",
      },
    });
    expect(
      await chatHistoryActionBlocks(db, uploadRes.result.data.actionId),
    ).toBe(false);

    // Decline flow records declined without uploading to OneDrive.
    const declineUploadRes = (await executeConnectorTool(
      db,
      bindingA,
      "teams_upload_file",
      {
        conversation: dmConvId,
        attachmentId: outboundAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const declineCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { declineContext: Record<string, unknown> };
      }>
    )[0]!;
    const declineInvoke = await consentHandlers.get("file.consent.decline")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "consent-decline-1",
        replyToId: declineUploadRes.result.data.messageId,
        from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
        recipient: { id: `28:${botAppId}` },
        conversation: { id: dmConvId, conversationType: "personal", tenantId },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "decline",
          context: declineCard.content.declineContext,
        },
      },
    });
    expect(declineInvoke.status).toBe(200);
    expect(oneDriveUploads).toHaveLength(1); // Unchanged!
    const declinedDeliveryStatus = await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_delivery",
      { actionId: declineUploadRes.result.data.actionId },
      teamsMock as unknown as typeof fetch,
    );
    expect(declinedDeliveryStatus).toMatchObject({
      state: "declined",
    });

    // 3b. Early fileConsent/invoke racing BEFORE postActivity settles never resets consentPhase backward or repeats the upload!
    vi.stubGlobal(
      "fetch",
      (async (input: string | URL | Request, init?: RequestInit) => {
        if (
          (init?.method ?? "GET").toUpperCase() === "POST" &&
          String(input).includes("/activities") &&
          typeof init?.body === "string" &&
          init.body.includes("application/vnd.microsoft.teams.card.file.consent")
        ) {
          const parsedBody = JSON.parse(init.body) as {
            attachments: Array<{
              content: { acceptContext: Record<string, unknown> };
            }>;
          };
          let earlyInvokeStatus = 0;
          const earlyAcceptRes = await consentHandlers.get(
            "file.consent.accept",
          )!({
            activity: {
              type: "invoke",
              name: "fileConsent/invoke",
              channelId: "msteams",
              id: "consent-early-accept-1",
              replyToId: "early-card-msg-1",
              from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
              recipient: { id: `28:${botAppId}` },
              conversation: {
                id: dmConvId,
                conversationType: "personal",
                tenantId,
              },
              channelData: { tenant: { id: tenantId } },
              value: {
                type: "fileUpload",
                action: "accept",
                context: parsedBody.attachments[0]!.content.acceptContext,
                uploadInfo: {
                  name: "q4-audit.txt",
                  uploadUrl:
                    "https://contoso-my.sharepoint.com/personal/alex/upload-session-early",
                  contentUrl:
                    "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/q4-audit.txt",
                  uniqueId: "01DRIVEITEM00001",
                  fileType: "txt",
                },
              },
            },
          });
          earlyInvokeStatus = earlyAcceptRes.status;
          if (earlyInvokeStatus !== 200) {
            return new Response(
              JSON.stringify({ error: `unexpected early status ${earlyInvokeStatus}` }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ id: "early-card-msg-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return teamsMock(input, init);
      }) as typeof fetch,
    );

    const earlyUploadRes = (await executeConnectorTool(
      db,
      bindingA,
      "teams_upload_file",
      {
        endpointId: endpointA.id,
        conversation: dmConvId,
        attachmentId: outboundAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as {
      result: {
        data: { actionId: string; state: string; consentPhase: string };
      };
    };
    vi.stubGlobal("fetch", teamsMock);
    expect(earlyUploadRes.result.data.state).toBe("delivered");
    expect(earlyUploadRes.result.data.consentPhase).toBe("delivered");
    expect(oneDriveUploads).toHaveLength(2);

    // Repeating the callback after postActivity settled is ignored (no second PUT).
    const earlyActionRow = (
      await db
        .select()
        .from(chatActions)
        .where(eq(chatActions.id, earlyUploadRes.result.data.actionId))
    )[0]!;
    expect(earlyActionRow.status).toBe("processed");

    // 3c. Adding a deny toolPolicy for teams_upload_file while a consent card is pending cancels the upload before PUT!
    const policyRevokedUpload = (await executeConnectorTool(
      db,
      bindingA,
      "teams_upload_file",
      {
        endpointId: endpointA.id,
        conversation: dmConvId,
        attachmentId: outboundAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const policyRevokedCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    const [denyPolicy] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "Block Teams File Upload",
        policyType: "block",
        priority: 10,
        enabled: true,
        selectors: {
          connectionId: endpointA.connectionId,
          toolNames: ["teams_upload_file"],
        },
        conditions: {},
        config: { action: "block" },
      })
      .returning();
    const policyDeniedInvoke = await consentHandlers.get(
      "file.consent.accept",
    )!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "consent-policy-denied-1",
        replyToId: policyRevokedUpload.result.data.messageId,
        from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
        recipient: { id: `28:${botAppId}` },
        conversation: { id: dmConvId, conversationType: "personal", tenantId },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: policyRevokedCard.content.acceptContext,
          uploadInfo: {
            name: "q4-audit.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/alex/upload-session-policy-denied",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/q4-audit.txt",
            uniqueId: "01DRIVEITEMDENIED",
            fileType: "txt",
          },
        },
      },
    });
    expect(policyDeniedInvoke.status).toBe(403);
    expect(oneDriveUploads).toHaveLength(2); // Zero PUT executed!
    await db
      .delete(toolPolicies)
      .where(eq(toolPolicies.id, denyPolicy!.id));

    // 3d. Pre-PUT storage read failure preserves upload_pending (not upload_unknown / delivered) and recovers cleanly;
    //     uncertain OneDrive PUT (502) marks status="uncertain" and resolves via resolveProviderEffect!
    const recoverableUpload = (await executeConnectorTool(
      db,
      bindingA,
      "teams_upload_file",
      {
        endpointId: endpointA.id,
        conversation: dmConvId,
        attachmentId: outboundAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const recoverableCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;

    // Temporarily point asset.objectKey at a missing key so loadVerifiedAttachmentBytes fails BEFORE OneDrive PUT!
    await db
      .update(assets)
      .set({ objectKey: `${storedOutbound.objectKey}.temporarily-missing` })
      .where(eq(assets.id, insertedAssets[2]!.id));
    const transientInvoke = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "consent-transient-storage-1",
        replyToId: recoverableUpload.result.data.messageId,
        from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
        recipient: { id: `28:${botAppId}` },
        conversation: { id: dmConvId, conversationType: "personal", tenantId },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: recoverableCard.content.acceptContext,
          uploadInfo: {
            name: "q4-audit.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/alex/upload-session-recovered",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/q4-audit.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(transientInvoke.status).toBe(503);
    expect(oneDriveUploads).toHaveLength(2); // PUT was never attempted!
    const [pendingUploadRow] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, recoverableUpload.result.data.actionId));
    expect(pendingUploadRow?.status).toBe("awaiting_consent");
    expect(
      (pendingUploadRow?.result as Record<string, unknown>)?.consentPhase,
    ).toBe("upload_pending");

    // Restore asset.objectKey; retried fileConsent/invoke resumes upload_pending -> delivered!
    await db
      .update(assets)
      .set({ objectKey: storedOutbound.objectKey })
      .where(eq(assets.id, insertedAssets[2]!.id));
    const retriedAcceptInvoke = await consentHandlers.get(
      "file.consent.accept",
    )!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "consent-transient-storage-retry",
        replyToId: recoverableUpload.result.data.messageId,
        from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
        recipient: { id: `28:${botAppId}` },
        conversation: { id: dmConvId, conversationType: "personal", tenantId },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: recoverableCard.content.acceptContext,
          uploadInfo: {
            name: "q4-audit.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/alex/upload-session-recovered",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/q4-audit.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(retriedAcceptInvoke.status).toBe(200);
    const recoveredDelivery = await executeMicrosoftTeamsTool(
      db,
      bindingA,
      "teams_delivery",
      { actionId: recoverableUpload.result.data.actionId },
      teamsMock as unknown as typeof fetch,
    );
    expect(recoveredDelivery).toMatchObject({
      state: "delivered",
      receipt: { consentPhase: "delivered" },
    });
    expect(oneDriveUploads).toHaveLength(3);

    // Post-send corrupted response (teams_invalid_response) stays UNCERTAIN (never failed) and fences recovery!
    vi.stubGlobal(
      "fetch",
      (async (input: string | URL | Request, init?: RequestInit) => {
        if (
          (init?.method ?? "GET").toUpperCase() === "POST" &&
          String(input).includes("/activities")
        ) {
          return new Response("not-valid-json-at-all{{{", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return teamsMock(input, init);
      }) as typeof fetch,
    );

    const invalidRespKey = randomUUID();
    await expect(
      executeConnectorTool(db, bindingA, "teams_post_message", {
        endpointId: endpointA.id,
        conversation: dmConvId,
        text: "Accepted by Teams before gateway truncated JSON",
        idempotencyKey: invalidRespKey,
      }),
    ).rejects.toMatchObject({
      details: { state: "uncertain" },
    });

    const recoveryRunInvalidResp = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: recoveryRunInvalidResp,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      retryOfRunId: runId,
      createdAt: new Date(Date.now() + 2000),
      contextSnapshot: { issueId: dmConversation!.issueId },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: recoveryRunInvalidResp,
      issueId: dmConversation!.issueId,
      responsibleUserId: "owner-user",
      parentContextId: origin.id,
      cause: "recovery",
    });
    expect(
      await unresolvedRecoveryToolInvocation(db, {
        companyId: fixture.companyId,
        issueId: dmConversation!.issueId,
        runId: recoveryRunInvalidResp,
        connectionId: endpointA.connectionId,
        toolName: `teams-bot.${endpointA.id}:teams_post_message`,
        risk: "write",
      }),
    ).not.toBeNull();
    vi.stubGlobal("fetch", teamsMock);

    // Revoking identity link before recipient clicks Allow denies fileConsent/invoke (403)!
    const revokedUploadRes = (await executeConnectorTool(
      db,
      bindingA,
      "teams_upload_file",
      {
        endpointId: endpointA.id,
        conversation: dmConvId,
        attachmentId: outboundAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const revokedCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    await service.revokeLink(endpointA.id, principalA!.id);
    const deniedInvoke = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "consent-revoked-1",
        replyToId: revokedUploadRes.result.data.messageId,
        from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
        recipient: { id: `28:${botAppId}` },
        conversation: { id: dmConvId, conversationType: "personal", tenantId },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: revokedCard.content.acceptContext,
          uploadInfo: {
            name: "q4-audit.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/alex/upload-session-2",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/q4-audit.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(deniedInvoke.status).toBe(403);
    expect(oneDriveUploads).toHaveLength(3);

    // 4. Concurrency test (#23924): ordinary task resolveMicrosoftTeamsTaskAuthority vs revokeLink never deadlocks (40P01)!
    const [ordinaryIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        title: "Concurrency lock ordering check",
        status: "todo",
        assigneeAgentId: fixture.assignedAgentId,
        responsibleUserId: "owner-user",
      })
      .returning();
    const ordinaryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: ordinaryRunId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: { issueId: ordinaryIssue!.id, source: "routine" },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: ordinaryRunId,
      issueId: ordinaryIssue!.id,
      responsibleUserId: "owner-user",
      cause: "routine",
    });
    const ordinaryBinding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId: ordinaryRunId,
      issueId: ordinaryIssue!.id,
      endpointId: createdEndpointB.id,
    };

    for (let round = 0; round < 6; round++) {
      await db
        .update(chatIdentityLinks)
        .set({ status: "linked", revokedAt: null })
        .where(
          and(
            eq(chatIdentityLinks.endpointId, createdEndpointB.id),
            eq(chatIdentityLinks.principalId, principalA!.id),
          ),
        );
      const results = await Promise.allSettled([
        resolveMicrosoftTeamsTaskAuthority(db, ordinaryBinding),
        resolveMicrosoftTeamsTaskAuthority(db, ordinaryBinding),
        service.revokeLink(createdEndpointB.id, principalA!.id),
        resolveMicrosoftTeamsTaskAuthority(db, ordinaryBinding),
      ]);
      for (const outcome of results) {
        if (outcome.status === "rejected") {
          // Only clean 403 rejection after revocation is valid; never 40P01 deadlock!
          expect(String(outcome.reason?.code ?? "")).not.toBe("40P01");
          expect(outcome.reason).toMatchObject({ status: 403 });
        }
      }
    }
  });

  it("enforces post-run upload assignment & accepted-requester checks, confirmed FileInfo reseal & retry, pre-PUT revocation, stale-attempt fencing, and discovered sibling channel reads", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableMicrosoftTeamsBot: true,
    });

    const fixture = await seedCompany();
    const tenantId = "00000000-0000-4000-8000-000000000951";
    const botAppId = "00000000-0000-4000-8000-000000000952";
    const teamAadGroupId = "00000000-0000-4000-8000-000000000953";
    const requesterAad = "00000000-0000-4000-8000-000000000954";
    const secondUserAad = "00000000-0000-4000-8000-000000000955";
    const dmConvId = "a:1round5_requester_dm";
    const generalChannelId = "19:round5-general@thread.tacv2";
    const siblingChannelId = "19:round5-sibling-eng@thread.tacv2";
    const botTeamId = "19:round5-team-root@thread.tacv2";

    const secondUserDmConvId = "a:1round5_second_user_dm";
    const teamsMock = fakeTeamsFetch({
      tenantId,
      botAppId,
      teamId: botTeamId,
      teamAadGroupId,
      dmConversationId: dmConvId,
      channelsById: {
        [generalChannelId]: {
          id: generalChannelId,
          displayName: "General",
          membershipType: "standard",
        },
        [siblingChannelId]: {
          id: siblingChannelId,
          displayName: "Engineering Announcements",
          membershipType: "standard",
        },
      },
      membersByConversation: {
        [dmConvId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [secondUserDmConvId]: [
          [
            {
              id: `29:${secondUserAad}`,
              aadObjectId: secondUserAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [generalChannelId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
        [siblingChannelId]: [
          [
            {
              id: `29:${requesterAad}`,
              aadObjectId: requesterAad,
              tenantId,
              userRole: "user",
            },
          ],
        ],
      },
      messagesByConversation: {
        [siblingChannelId]: [
          {
            id: "sibling-msg-1",
            createdDateTime: "2026-12-23T18:00:00Z",
            body: { contentType: "text", content: "Discovered sibling channel release notes" },
            from: {
              user: { id: requesterAad, displayName: "Alex" },
            },
          },
        ],
      },
    });

    const consentHandlers = new Map<
      string,
      (context: { activity: unknown }) => Promise<{ status: number }>
    >();
    const uploadedFileCards: Array<{ threadId: string; card: unknown }> = [];
    const oneDriveUploads: Array<{ url: string; body: string }> = [];
    let failNextFileInfoSend = false;
    let beforeUploadPutHook: (() => Promise<void>) | null = null;

    const runtime = new FakeChatSdkRuntime();
    const origReplace = runtime.replaceEndpoint.bind(runtime);
    vi.spyOn(runtime, "replaceEndpoint").mockImplementation(async (opts) => {
      const instance = await origReplace(opts);
      Object.assign(instance, {
        sendTeamsUploadedFileCard: async (threadId: string, card: unknown) => {
          if (failNextFileInfoSend) {
            failNextFileInfoSend = false;
            throw new Error("Simulated transient Bot Framework 502 on FileInfoCard");
          }
          uploadedFileCards.push({ threadId, card });
          return { id: `round5-file-info-${uploadedFileCards.length}` };
        },
      });
      if (
        opts.providerConfig.provider === "microsoft-teams" &&
        opts.callbacks.onTeamsFileConsent
      ) {
        consentHandlers.clear();
        installTeamsFileConsentHook(
          { on: (name, cb) => consentHandlers.set(name, cb) },
          {
            companyId: opts.companyId,
            endpointId: opts.endpointId,
            tenantId: String(opts.providerConfig.credentials.appTenantId),
            botAppId: String(opts.providerConfig.credentials.appId),
            onConsent: async (event) =>
              opts.callbacks.onTeamsFileConsent!({
                endpointId: opts.endpointId,
                provider: "microsoft-teams",
                event,
              }),
          },
        );
      }
      return instance;
    });

    const { service } = h.createService(
      runtime,
      teamsMock as unknown as typeof fetch,
      {
        teamsFileUploadRequest: (async (url, init) => {
          const rawBytes = Buffer.isBuffer(init?.body)
            ? init.body
            : Buffer.from(String(init?.body ?? ""), "utf8");
          oneDriveUploads.push({
            url: String(url),
            body: rawBytes.toString("utf8"),
          });
          if (String(url).includes("fail-504-session")) {
            return new Response("Gateway Timeout", { status: 504 });
          }
          return Response.json(
            {
              id: "01DRIVEITEM00001",
              name: "roadmap.txt",
              size: rawBytes.length,
            },
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }) as NonNullable<
          Parameters<typeof h.createService>[2]
        >["teamsFileUploadRequest"],
      },
    );

    const createdEndpoint = await service.create(
      fixture.companyId,
      {
        provider: "microsoft-teams",
        assignedAgentId: fixture.assignedAgentId,
        name: "Maya Round 5 Bot",
      },
      "owner-user",
    );
    await service.update(
      createdEndpoint.id,
      { allowUnlinkedPeople: false, allowGroupChats: true },
      "owner-user",
    );
    await service.configure(
      createdEndpoint.id,
      {
        action: "configure",
        credentials: {
          clientId: botAppId,
          tenantId,
          clientSecret: "teams-secret-round5",
        },
      },
      "owner-user",
    );
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, createdEndpoint.id));
    const endpoint = await service.get(createdEndpoint.id);

    // Seed ONLY #general in chat_endpoint_resources WITHOUT metadata.serviceUrl, and record its regional
    // APAC route in chat_sdk_state (matching production ingress route recording) so siblingChannelId must inherit it from SDK state!
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      type: "channel",
      providerResourceId: generalChannelId,
      parentProviderResourceId: botTeamId,
      label: "General",
      availability: "available",
      enabled: true,
      metadata: {
        teamId: botTeamId,
      },
    });
    const round5SdkAdapter = new PaperclipChatSdkStateAdapter({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      persistence: createChatSdkStatePersistence(db),
    });
    await round5SdkAdapter.connect();
    await round5SdkAdapter.set(
      teamsConversationRouteStateKey(generalChannelId),
      "https://smba.trafficmanager.net/apac",
      60_000,
    );

    const [principal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId: fixture.companyId,
        provider: "microsoft-teams",
        providerAccountId: tenantId,
        externalId: requesterAad,
      })
      .returning();
    await db.insert(chatIdentityLinks).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      principalId: principal!.id,
      paperclipUserId: "owner-user",
      status: "linked",
      confirmedAt: new Date(),
    });

    // Seed a second operator + second agent for assignment & requester-drift tests!
    const now = new Date();
    await db
      .insert(authUsers)
      .values({
        id: "second-operator",
        name: "Second Operator",
        email: "second-operator@example.com",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: "second-operator",
      status: "active",
      membershipRole: "operator",
    });
    const [secondPrincipal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId: fixture.companyId,
        provider: "microsoft-teams",
        providerAccountId: tenantId,
        externalId: secondUserAad,
      })
      .returning();
    await db.insert(chatIdentityLinks).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      principalId: secondPrincipal!.id,
      paperclipUserId: "second-operator",
      status: "linked",
      confirmedAt: new Date(),
    });
    const [otherAgent] = await db
      .insert(agents)
      .values({
        companyId: fixture.companyId,
        name: "Other Agent",
        role: "engineer",
        adapterType: "process",
      })
      .returning();

    // 1. Channel-origin task discovers sibling standard channel (no prior resource row) as standard/non-private and reads its history!
    const callbacks = runtime.configurations.get(endpoint.id)!.callbacks;
    const channelThreadId = encodedTeamsThread(generalChannelId, "channel");
    const { thread: channelThread } = makeThread({
      channelId: generalChannelId,
      id: channelThreadId,
      isDM: false,
      name: "General",
    });
    await callbacks.onMessage({
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: channelThread,
      message: makeMessage({
        id: "chan-origin-1",
        threadId: channelThreadId,
        raw: rawTeamsActivity({
          id: "chan-origin-1",
          text: "@Maya check Engineering Announcements",
          conversationId: generalChannelId,
          conversationType: "channel",
          tenantId,
          botAppId,
          aadObjectId: requesterAad,
        }),
        text: "@Maya check Engineering Announcements",
        userId: `29:${requesterAad}`,
      }),
      trigger: "mention",
    });

    const [chanConv] = await readChatConversationsByEndpointId(endpoint.id);
    const [chanWake] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.conversationId, chanConv!.id),
          eq(chatActions.kind, "inbound_wakeup"),
        ),
      );
    const chanRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: chanRunId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: {
        issueId: chanConv!.issueId,
        chatWakeActionId: chanWake!.id,
      },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: chanRunId,
      issueId: chanConv!.issueId,
      responsibleUserId: "owner-user",
      cause: "chat_message",
    });
    const chanBinding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId: chanRunId,
      issueId: chanConv!.issueId,
      endpointId: endpoint.id,
    };

    const listedConvs = (await executeMicrosoftTeamsTool(
      db,
      chanBinding,
      "teams_conversations",
      {},
      teamsMock as unknown as typeof fetch,
    )) as {
      conversations: Array<{
        id: string;
        name: string;
        membershipType: string | null;
        private: boolean;
      }>;
    };
    const discoveredSibling = listedConvs.conversations.find(
      (c) => c.id === siblingChannelId,
    );
    expect(discoveredSibling).toMatchObject({
      id: siblingChannelId,
      name: "Engineering Announcements",
      membershipType: "standard",
      private: false,
    });
    expect(
      await round5SdkAdapter.get<string>(
        teamsConversationRouteStateKey(siblingChannelId),
      ),
    ).toBe("https://smba.trafficmanager.net/apac");

    const siblingHistory = (await executeMicrosoftTeamsTool(
      db,
      chanBinding,
      "teams_history",
      { conversation: siblingChannelId },
      teamsMock as unknown as typeof fetch,
    )) as { messages: Array<{ id: string; text: string }> };
    expect(siblingHistory.messages).toEqual([
      expect.objectContaining({
        id: "sibling-msg-1",
        text: "Discovered sibling channel release notes",
      }),
    ]);

    // 2. Ordinary task upload lifecycle: reassignment drift, steering-requester drift, confirmed FileInfo reseal & retry, pre-PUT revocation, and stale-attempt guard!
    const [uploadIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        title: "Round 5 upload security & retry verification",
        status: "in_progress",
        assigneeAgentId: fixture.assignedAgentId,
        responsibleUserId: "owner-user",
      })
      .returning();
    const storedRoadmap = await getStorageService().putFile({
      companyId: fixture.companyId,
      namespace: "attachments",
      originalFilename: "roadmap.txt",
      contentType: "text/plain",
      body: Buffer.from("Confidential Q1 roadmap payload", "utf8"),
    });
    onTestFinished(async () => {
      await getStorageService()
        .deleteObject(fixture.companyId, storedRoadmap.objectKey)
        .catch(() => undefined);
    });
    const [roadmapAsset] = await db
      .insert(assets)
      .values({
        companyId: fixture.companyId,
        provider: storedRoadmap.provider,
        objectKey: storedRoadmap.objectKey,
        contentType: storedRoadmap.contentType,
        byteSize: storedRoadmap.byteSize,
        sha256: storedRoadmap.sha256,
        originalFilename: storedRoadmap.originalFilename,
      })
      .returning();
    const [roadmapAttachment] = await db
      .insert(issueAttachments)
      .values({
        companyId: fixture.companyId,
        issueId: uploadIssue!.id,
        assetId: roadmapAsset!.id,
      })
      .returning();

    const uploadRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: uploadRunId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: { issueId: uploadIssue!.id },
    });
    const uploadOriginCtx = await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: uploadRunId,
      issueId: uploadIssue!.id,
      responsibleUserId: "owner-user",
      cause: "manual",
    });
    const uploadBinding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId: uploadRunId,
      issueId: uploadIssue!.id,
      endpointId: endpoint.id,
    };

    vi.stubGlobal("fetch", teamsMock);
    vi.stubEnv(
      "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
      "teams-round5-signing-secret",
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });
    await resolveConnectorAssignments(db, uploadBinding);

    const issueConsentCard = async () => {
      const res = (await executeConnectorTool(
        db,
        uploadBinding,
        "teams_upload_file",
        {
          endpointId: endpoint.id,
          conversation: dmConvId,
          attachmentId: roadmapAttachment!.id,
          idempotencyKey: randomUUID(),
        },
      )) as { result: { data: { actionId: string; messageId: string } } };
      const card = (
        teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
          content: { acceptContext: Record<string, unknown> };
        }>
      )[0]!;
      return {
        actionId: res.result.data.actionId,
        messageId: res.result.data.messageId,
        acceptContext: card.content.acceptContext,
      };
    };

    const invokeAccept = (
      id: string,
      messageId: string,
      acceptContext: Record<string, unknown>,
    ) =>
      consentHandlers.get("file.consent.accept")!({
        activity: {
          type: "invoke",
          name: "fileConsent/invoke",
          channelId: "msteams",
          id,
          replyToId: messageId,
          from: { id: `29:${requesterAad}`, aadObjectId: requesterAad },
          recipient: { id: `28:${botAppId}` },
          conversation: { id: dmConvId, conversationType: "personal", tenantId },
          channelData: { tenant: { id: tenantId } },
          value: {
            type: "fileUpload",
            action: "accept",
            context: acceptContext,
            uploadInfo: {
              name: "roadmap.txt",
              uploadUrl: `https://contoso-my.sharepoint.com/personal/alex/${id}`,
              contentUrl:
                "https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
              uniqueId: "01DRIVEITEM00001",
              fileType: "txt",
            },
          },
        },
      });

    // 2a. Post-run task reassignment OR endpoint reassignment OR responsible-user drift blocks fileConsent/invoke!
    const reassignedTaskCard = await issueConsentCard();
    const reassignedEndpointCard = await issueConsentCard();
    const steeredRequesterCard = await issueConsentCard();

    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, uploadRunId));

    // Reassign task to otherAgent -> 403 denied, zero PUT!
    await db
      .update(issues)
      .set({ assigneeAgentId: otherAgent!.id })
      .where(eq(issues.id, uploadIssue!.id));
    expect(
      (
        await invokeAccept(
          "accept-task-reassigned",
          reassignedTaskCard.messageId,
          reassignedTaskCard.acceptContext,
        )
      ).status,
    ).toBe(403);
    expect(oneDriveUploads).toHaveLength(0);
    await db
      .update(issues)
      .set({ assigneeAgentId: fixture.assignedAgentId })
      .where(eq(issues.id, uploadIssue!.id));

    // Reassign endpoint to otherAgent -> 403 denied, zero PUT!
    await db
      .update(chatEndpoints)
      .set({ assignedAgentId: otherAgent!.id })
      .where(eq(chatEndpoints.id, endpoint.id));
    expect(
      (
        await invokeAccept(
          "accept-endpoint-reassigned",
          reassignedEndpointCard.messageId,
          reassignedEndpointCard.acceptContext,
        )
      ).status,
    ).toBe(403);
    expect(oneDriveUploads).toHaveLength(0);
    await db
      .update(chatEndpoints)
      .set({ assignedAgentId: fixture.assignedAgentId })
      .where(eq(chatEndpoints.id, endpoint.id));

    // Another user's steering message changes the run's accepted requester -> former requester gets 403 denied!
    const [steeredCtx] = await db
      .insert(runIdentityContexts)
      .values({
        companyId: fixture.companyId,
        runId: uploadRunId,
        revision: 2,
        correlationId: randomUUID(),
        parentContextId: uploadOriginCtx.id,
        cause: "steer",
        status: "accepted",
        responsibleUserId: "second-operator",
      })
      .returning();
    await db
      .update(heartbeatRuns)
      .set({
        responsibleUserId: "second-operator",
        activeIdentityContextId: steeredCtx!.id,
      })
      .where(eq(heartbeatRuns.id, uploadRunId));
    expect(
      (
        await invokeAccept(
          "accept-steered-requester",
          steeredRequesterCard.messageId,
          steeredRequesterCard.acceptContext,
        )
      ).status,
    ).toBe(403);
    expect(oneDriveUploads).toHaveLength(0);

    // Restore original run requester & re-activate run to issue next upload cards!
    await db
      .delete(runIdentityContexts)
      .where(eq(runIdentityContexts.id, steeredCtx!.id));
    await db
      .update(heartbeatRuns)
      .set({
        status: "running",
        finishedAt: null,
        responsibleUserId: "owner-user",
        activeIdentityContextId: uploadOriginCtx.id,
      })
      .where(eq(heartbeatRuns.id, uploadRunId));

    // 2b. Confirmed OneDrive PUT reseals sealedUploadCapability so FileInfoCard failure + retry_anyway delivers without re-PUT or "Teams upload is not confirmed"!
    const retryFileInfoCard = await issueConsentCard();
    failNextFileInfoSend = true;
    const fileInfoFailedInvoke = await invokeAccept(
      "accept-fileinfo-fail-1",
      retryFileInfoCard.messageId,
      retryFileInfoCard.acceptContext,
    );
    expect(fileInfoFailedInvoke.status).toBe(503);
    expect(oneDriveUploads).toHaveLength(1);
    expect(uploadedFileCards).toHaveLength(0);

    const [uncertainFileInfoAction] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, retryFileInfoCard.actionId));
    expect(uncertainFileInfoAction?.status).toBe("uncertain");
    expect(
      (uncertainFileInfoAction?.result as Record<string, unknown>)?.consentPhase,
    ).toBe("file_info_unknown");

    // Operator requests retry_anyway -> transitions to file_info_pending; teams_delivery reconciles & posts FileInfoCard with ZERO extra OneDrive PUT!
    await resolveMicrosoftTeamsToolWriteAction(db, {
      endpointId: endpoint.id,
      actionId: retryFileInfoCard.actionId,
      resolution: "retry_anyway",
      userId: "owner-user",
    });
    const reconciledFileInfo = await executeMicrosoftTeamsTool(
      db,
      uploadBinding,
      "teams_delivery",
      { actionId: retryFileInfoCard.actionId },
      teamsMock as unknown as typeof fetch,
    );
    expect(reconciledFileInfo).toMatchObject({
      state: "delivered",
      receipt: {
        consentPhase: "delivered",
        fileInfoMessageId: expect.stringMatching(/^teams-act-/),
      },
    });
    expect(oneDriveUploads).toHaveLength(1); // Still 1 — never re-PUT!
    expect(teamsMock.sentActivities.at(-1)?.body).toMatchObject({
      attachments: [
        expect.objectContaining({
          contentType: "application/vnd.microsoft.teams.card.file.info",
          name: "roadmap.txt",
        }),
      ],
    });

    // 2c. Pre-transport revocation race (revoked AFTER consent tx commits, right before exchangeTeamsFileUpload PUT) settles cancelled, NOT upload_unknown!
    const raceCard = await issueConsentCard();
    const origGetObject = getStorageService().getObject.bind(getStorageService());
    let revokedPolicyId: string | null = null;
    beforeUploadPutHook = async () => {
      const [inserted] = await db
        .insert(toolPolicies)
        .values({
          companyId: fixture.companyId,
          name: "Race Revoke Upload",
          policyType: "block",
          priority: 5,
          enabled: true,
          selectors: {
            connectionId: endpoint.connectionId,
            toolNames: ["teams_upload_file"],
          },
          conditions: {},
          config: { action: "block" },
        })
        .returning();
      revokedPolicyId = inserted!.id;
    };
    const getObjSpy = vi
      .spyOn(getStorageService(), "getObject")
      .mockImplementation(async (...args) => {
        const res = await origGetObject(...args);
        if (beforeUploadPutHook) {
          const hook = beforeUploadPutHook;
          beforeUploadPutHook = null;
          await hook();
        }
        return res;
      });
    const raceInvoke = await invokeAccept(
      "accept-preput-race",
      raceCard.messageId,
      raceCard.acceptContext,
    );
    getObjSpy.mockRestore();
    if (revokedPolicyId) {
      await db
        .delete(toolPolicies)
        .where(eq(toolPolicies.id, revokedPolicyId));
    }
    expect(raceInvoke.status).toBe(403);
    expect(oneDriveUploads).toHaveLength(1); // PUT was never attempted!
    const [raceCancelledAction] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, raceCard.actionId));
    expect(raceCancelledAction?.status).toBe("failed");
    expect(raceCancelledAction?.result).toMatchObject({
      consentPhase: "cancelled",
      code: "teams_authorization_changed",
    });

    // 2d. Stale worker attempt ID (after consentAttemptId was cleared to null by cancellation/expiry) cannot overwrite terminal state or send FileInfoCard!
    const [connectionRow] = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.id, endpoint.connectionId));
    const raceResultObj = raceCancelledAction!.result as Record<string, unknown>;
    const stalePrivateCtx = buildToolUploadPrivateContext(
      fixture.companyId,
      endpoint.id,
      raceCard.actionId,
      String(raceResultObj.consentAuthorityDigest),
    );
    const staleBinding = await restoreTeamsFileConsentBinding(
      stalePrivateCtx,
      raceResultObj.sealedConsentBinding as TeamsFileCiphertext,
    );
    const staleRestoredUpload = await restoreTeamsFileUpload(
      stalePrivateCtx,
      staleBinding,
      raceResultObj.sealedUploadCapability as TeamsFileCiphertext,
    );
    const staleSnapshot = raceResultObj.consentAuthority as Parameters<
      typeof executeClaimedToolUploadStages
    >[0]["snapshot"];
    const staleOutcome = await executeClaimedToolUploadStages({
      db,
      actionId: raceCard.actionId,
      attemptId: randomUUID(), // Stale attemptId != null on raceCancelledAction!
      stage: "upload",
      scope: {
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        tenantId,
        botAppId,
        aadObjectId: requesterAad,
        agentId: fixture.assignedAgentId,
        runId: uploadRunId,
        conversationId: null,
      },
      payload: raceCancelledAction!.payload as Record<string, unknown>,
      snapshot: staleSnapshot,
      binding: staleBinding,
      upload: staleRestoredUpload,
      connection: connectionRow!,
      objectKey: storedRoadmap.objectKey,
      options: {
        uploadRequest: (async () => {
          throw new Error("Stale attempt must NOT perform OneDrive PUT!");
        }) as NonNullable<
          Parameters<typeof executeClaimedToolUploadStages>[0]["options"]["uploadRequest"]
        >,
        sendUploadedFileCard: async () => {
          throw new Error("Stale attempt must NOT post FileInfoCard!");
        },
      },
    });
    expect(staleOutcome).toBe("denied");
    expect(oneDriveUploads).toHaveLength(1); // Zero extra PUT!
    const [afterStaleAction] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, raceCard.actionId));
    expect(afterStaleAction?.status).toBe("failed");
    expect(
      (afterStaleAction?.result as Record<string, unknown>)?.consentPhase,
    ).toBe("cancelled");

    // 2e. After second-operator steers a run originally started by owner-user (leaving owner-user's revision=1 accepted row in history)
    //     AND an unrelated Ask-first catalogEntryId policy exists on another tool, second-operator's new upload succeeds end-to-end!
    const [otherToolCatalog] = await db
      .select({ id: toolCatalogEntries.id })
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.companyId, fixture.companyId),
          eq(toolCatalogEntries.connectionId, endpoint.connectionId),
          eq(toolCatalogEntries.toolName, "teams_post_message"),
        ),
      )
      .limit(1);
    const [unrelatedAskFirstPolicy] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "Ask First on Post Message Only",
        policyType: "require_approval",
        priority: 10,
        enabled: true,
        selectors: {
          connectionId: endpoint.connectionId,
          catalogEntryId: otherToolCatalog!.id,
        },
        conditions: {},
        config: { action: "require_approval" },
      })
      .returning();
    // Conditional block policy on teams_upload_file targeting a DIFFERENT DM conversation — must NOT cancel Bob's allowed upload!
    const [nonMatchingConditionalBlockPolicy] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "Block Upload Only in Restricted DM",
        policyType: "block",
        priority: 11,
        enabled: true,
        selectors: {
          providerType: "paperclip_microsoft_teams_chat",
          applicationKey: "microsoft-teams-chat",
          toolNames: ["teams_upload_file"],
        },
        conditions: {
          arguments: {
            fieldEquals: { conversation: "a:restricted_other_dm" },
          },
        },
        config: { action: "block" },
      })
      .returning();

    const [bobSteerComment] = await db
      .insert(issueComments)
      .values({
        companyId: fixture.companyId,
        issueId: uploadIssue!.id,
        authorType: "user",
        authorUserId: "second-operator",
        body: "Send me the roadmap file in my DM instead",
      })
      .returning();
    const [bobSteerCtx] = await db
      .insert(runIdentityContexts)
      .values({
        companyId: fixture.companyId,
        runId: uploadRunId,
        revision: 3,
        correlationId: randomUUID(),
        messageId: bobSteerComment!.id,
        parentContextId: uploadOriginCtx.id,
        cause: "steer",
        status: "accepted",
        responsibleUserId: "second-operator",
      })
      .returning();
    await db
      .update(heartbeatRuns)
      .set({
        responsibleUserId: "second-operator",
        activeIdentityContextId: bobSteerCtx!.id,
      })
      .where(eq(heartbeatRuns.id, uploadRunId));
    await db
      .update(issues)
      .set({ responsibleUserId: "second-operator" })
      .where(eq(issues.id, uploadIssue!.id));
    await resolveConnectorAssignments(db, uploadBinding);

    const bobUploadRes = (await executeConnectorTool(
      db,
      uploadBinding,
      "teams_upload_file",
      {
        endpointId: endpoint.id,
        conversation: secondUserDmConvId,
        attachmentId: roadmapAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const bobCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;

    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, uploadRunId));

    const bobAccept = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "accept-bob-after-steer",
        replyToId: bobUploadRes.result.data.messageId,
        from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
        recipient: { id: `28:${botAppId}` },
        conversation: {
          id: secondUserDmConvId,
          conversationType: "personal",
          tenantId,
        },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: bobCard.content.acceptContext,
          uploadInfo: {
            name: "roadmap.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/bob/upload-session-bob",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    await db
      .delete(toolPolicies)
      .where(eq(toolPolicies.id, unrelatedAskFirstPolicy!.id));
    await db
      .delete(toolPolicies)
      .where(eq(toolPolicies.id, nonMatchingConditionalBlockPolicy!.id));
    expect(bobAccept.status).toBe(200);
    expect(oneDriveUploads).toHaveLength(2);
    expect(oneDriveUploads[1]!.url).toContain("/personal/bob/upload-session-bob");

    // 2f. Promoted trust_rule on teams_upload_file with explicit endpointId matches gateway argumentsHash at consent time!
    await db
      .update(heartbeatRuns)
      .set({ status: "running", finishedAt: null })
      .where(eq(heartbeatRuns.id, uploadRunId));
    const [uploadCatalogEntry] = await db
      .select({ id: toolCatalogEntries.id })
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.companyId, fixture.companyId),
          eq(toolCatalogEntries.connectionId, endpoint.connectionId),
          eq(toolCatalogEntries.toolName, "teams_upload_file"),
        ),
      )
      .limit(1);
    const trustUploadArgs = {
      endpointId: endpoint.id,
      conversation: secondUserDmConvId,
      attachmentId: roadmapAttachment!.id,
      title: "roadmap.txt",
      idempotencyKey: randomUUID(),
    };
    const [requireUploadApprovalPolicy] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "Ask First on Upload File",
        policyType: "require_approval",
        priority: 10,
        enabled: true,
        selectors: {
          connectionId: endpoint.connectionId,
          catalogEntryId: uploadCatalogEntry!.id,
        },
        conditions: {},
        config: { action: "require_approval" },
      })
      .returning();
    const [promotedTrustRule] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "Promoted Trust Rule for Exact Upload With EndpointId",
        policyType: "trust_rule",
        priority: 1,
        enabled: true,
        selectors: {
          connectionId: endpoint.connectionId,
          catalogEntryId: uploadCatalogEntry!.id,
          agentId: fixture.assignedAgentId,
        },
        conditions: {},
        config: {
          action: "allow",
          trustRule: {
            argumentFilters: {
              exactHash: toolRequestIdentityHash(trustUploadArgs),
            },
          },
        },
      })
      .returning();

    const trustGateway = createToolGatewayService(db);
    const trustSession = await trustGateway.createSession(uploadBinding);
    const trustUploadRes = (await trustGateway.executeTool({
      sessionToken: trustSession.token,
      timeoutMs: 120_000,
      tool: `teams-bot.${endpoint.id}:teams_upload_file`,
      parameters: trustUploadArgs,
      idempotencyKey: trustUploadArgs.idempotencyKey,
    })) as { result: { data: { actionId: string; messageId: string } } };
    const trustCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    const trustAccept = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "accept-trust-rule-upload",
        replyToId: trustUploadRes.result.data.messageId,
        from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
        recipient: { id: `28:${botAppId}` },
        conversation: {
          id: secondUserDmConvId,
          conversationType: "personal",
          tenantId,
        },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: trustCard.content.acceptContext,
          uploadInfo: {
            name: trustUploadArgs.title,
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/bob/upload-session-trust",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(trustAccept.status).toBe(200);
    expect(oneDriveUploads).toHaveLength(3);

    // 2g. Uncertain OneDrive PUT (upload_unknown) reseals putStarted=true and disallows retry_anyway (409)!
    const uncertainPutArgs = {
      conversation: secondUserDmConvId,
      attachmentId: roadmapAttachment!.id,
      idempotencyKey: randomUUID(),
    };
    await db
      .delete(toolPolicies)
      .where(eq(toolPolicies.id, promotedTrustRule!.id));
    await db
      .delete(toolPolicies)
      .where(eq(toolPolicies.id, requireUploadApprovalPolicy!.id));
    const uncertainPutRes = (await executeConnectorTool(
      db,
      uploadBinding,
      "teams_upload_file",
      uncertainPutArgs,
    )) as { result: { data: { actionId: string; messageId: string } } };
    const uncertainPutCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    const uncertainAccept = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "accept-uncertain-put",
        replyToId: uncertainPutRes.result.data.messageId,
        from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
        recipient: { id: `28:${botAppId}` },
        conversation: {
          id: secondUserDmConvId,
          conversationType: "personal",
          tenantId,
        },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: uncertainPutCard.content.acceptContext,
          uploadInfo: {
            name: "roadmap.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/bob/fail-504-session",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
            uniqueId: "01DRIVEITEM00003",
            fileType: "txt",
          },
        },
      },
    });
    expect(uncertainAccept.status).toBe(503);
    expect(oneDriveUploads).toHaveLength(4);
    const [uncertainPutAction] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, uncertainPutRes.result.data.actionId));
    expect(uncertainPutAction?.status).toBe("uncertain");
    const uncertainPutResObj = uncertainPutAction?.result as Record<string, unknown>;
    expect(uncertainPutResObj?.consentPhase).toBe("upload_unknown");
    await expect(
      resolveMicrosoftTeamsToolWriteAction(db, {
        endpointId: endpoint.id,
        actionId: uncertainPutRes.result.data.actionId,
        resolution: "retry_anyway",
        userId: "second-operator",
      }),
    ).rejects.toMatchObject({
      details: { code: "chat_action_retry_context_missing" },
    });
    const uncertainPrivCtx = buildToolUploadPrivateContext(
      fixture.companyId,
      endpoint.id,
      uncertainPutRes.result.data.actionId,
      String(uncertainPutResObj.consentAuthorityDigest),
    );
    const uncertainBinding = await restoreTeamsFileConsentBinding(
      uncertainPrivCtx,
      uncertainPutResObj.sealedConsentBinding as TeamsFileCiphertext,
    );
    const uncertainUploadCap = await restoreTeamsFileUpload(
      uncertainPrivCtx,
      uncertainBinding,
      uncertainPutResObj.sealedUploadCapability as TeamsFileCiphertext,
    );
    const repeatPutOutcome = await exchangeTeamsFileUpload({
      upload: uncertainUploadCap,
      binding: uncertainBinding,
      operation: "put",
      bytes: Buffer.from("Confidential Q1 roadmap payload", "utf8"),
      authorize: async () => {},
      request: (async () => {
        throw new Error("putStarted=true must block a second PUT before transport!");
      }) as NonNullable<
        Parameters<typeof exchangeTeamsFileUpload>[0]["request"]
      >,
    });
    expect(repeatPutOutcome).toEqual({
      kind: "uncertain",
      reason: "put_already_attempted",
    });

    // 2h. teams_delivery is strictly read-only on pending upload stages (upload_pending / file_info_pending),
    //     while a governed teams_upload_file write replay resumes pending delivery!
    const pendingReadOnlyArgs = {
      conversation: secondUserDmConvId,
      attachmentId: roadmapAttachment!.id,
      idempotencyKey: randomUUID(),
    };
    const pendingReadOnlyGateway = createToolGatewayService(db);
    const pendingReadOnlySession = await pendingReadOnlyGateway.createSession(uploadBinding);
    const pendingReadOnlyExec = (await pendingReadOnlyGateway.executeTool({
      sessionToken: pendingReadOnlySession.token,
      timeoutMs: 120_000,
      tool: `teams-bot.${endpoint.id}:teams_upload_file`,
      parameters: pendingReadOnlyArgs,
      idempotencyKey: pendingReadOnlyArgs.idempotencyKey,
    })) as {
      invocationId: string;
      result: { data: { actionId: string; messageId: string } };
    };
    const pendingCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    failNextFileInfoSend = true;
    const failFileInfoForReadOnlyTest = await consentHandlers.get(
      "file.consent.accept",
    )!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "accept-readonly-check",
        replyToId: pendingReadOnlyExec.result.data.messageId,
        from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
        recipient: { id: `28:${botAppId}` },
        conversation: {
          id: secondUserDmConvId,
          conversationType: "personal",
          tenantId,
        },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: pendingCard.content.acceptContext,
          uploadInfo: {
            name: "roadmap.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/bob/upload-session-readonly",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(failFileInfoForReadOnlyTest.status).toBe(503);
    // Simulate file_info_pending in chat_actions to verify teams_delivery does NOT send FileInfoCard or upload bytes!
    const [pendingActionBefore] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, pendingReadOnlyExec.result.data.actionId));
    await db
      .update(chatActions)
      .set({
        status: "awaiting_consent",
        result: {
          ...(pendingActionBefore!.result as Record<string, unknown>),
          consentPhase: "file_info_pending",
        },
      })
      .where(eq(chatActions.id, pendingReadOnlyExec.result.data.actionId));
    const sentCountBeforeDeliveryPoll = teamsMock.sentActivities.length;
    const uploadsBeforeDeliveryPoll = oneDriveUploads.length;
    const readOnlyPoll = await executeMicrosoftTeamsTool(
      db,
      uploadBinding,
      "teams_delivery",
      { actionId: pendingReadOnlyExec.result.data.actionId },
      (async () => {
        throw new Error("teams_delivery must remain strictly read-only!");
      }) as unknown as typeof fetch,
    );
    expect(readOnlyPoll).toMatchObject({
      state: "awaiting_consent",
      receipt: { consentPhase: "file_info_pending" },
    });
    expect(teamsMock.sentActivities).toHaveLength(sentCountBeforeDeliveryPoll);
    expect(oneDriveUploads).toHaveLength(uploadsBeforeDeliveryPoll);

    // Governed gateway retry with the exact same idempotencyKey (WITHOUT mutating tool_invocations manually!)
    // re-evaluates live policy checks and resumes file_info_pending to deliver FileInfoCard with zero extra PUT!
    const [tempBlockPendingResume] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "Block Pending Upload Resume",
        policyType: "block",
        priority: 1,
        enabled: true,
        selectors: {
          connectionId: endpoint.connectionId,
          toolNames: ["teams_upload_file"],
        },
        conditions: {},
        config: { action: "block" },
      })
      .returning();
    await expect(
      pendingReadOnlyGateway.executeTool({
        sessionToken: pendingReadOnlySession.token,
        timeoutMs: 120_000,
        tool: `teams-bot.${endpoint.id}:teams_upload_file`,
        parameters: pendingReadOnlyArgs,
        idempotencyKey: pendingReadOnlyArgs.idempotencyKey,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(teamsMock.sentActivities).toHaveLength(sentCountBeforeDeliveryPoll);
    await db
      .delete(toolPolicies)
      .where(eq(toolPolicies.id, tempBlockPendingResume!.id));

    const resumedThroughGateway = (await pendingReadOnlyGateway.executeTool({
      sessionToken: pendingReadOnlySession.token,
      timeoutMs: 120_000,
      tool: `teams-bot.${endpoint.id}:teams_upload_file`,
      parameters: pendingReadOnlyArgs,
      idempotencyKey: pendingReadOnlyArgs.idempotencyKey,
    })) as {
      status: string;
      result: {
        data: {
          state: string;
          consentPhase: string;
          fileInfoMessageId: string;
        };
      };
    };
    expect(resumedThroughGateway.status).toBe("completed");
    expect(resumedThroughGateway.result.data).toMatchObject({
      state: "delivered",
      consentPhase: "delivered",
      fileInfoMessageId: expect.stringMatching(/^teams-act-/),
    });
    expect(oneDriveUploads).toHaveLength(uploadsBeforeDeliveryPoll);

    // 2i. teams_post_message requires a nonempty provider message ID and marks missing-ID responses uncertain (never processed)!
    const missingReceiptKey = randomUUID();
    let interceptedMissingIdPost = false;
    const missingIdFetch: typeof fetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (
        !interceptedMissingIdPost &&
        (init?.method ?? "GET").toUpperCase() === "POST" &&
        url.includes("/v3/conversations/") &&
        url.endsWith("/activities")
      ) {
        interceptedMissingIdPost = true;
        return Response.json({}, { status: 200 });
      }
      return teamsMock(input, init);
    };
    vi.stubGlobal("fetch", missingIdFetch);
    await expect(
      executeConnectorTool(db, uploadBinding, "teams_post_message", {
        conversation: secondUserDmConvId,
        text: "Response without provider message ID",
        idempotencyKey: missingReceiptKey,
      }),
    ).rejects.toMatchObject({
      reasonCode: "teams_invalid_response",
    });
    vi.stubGlobal("fetch", teamsMock);
    const [missingReceiptAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(
            chatActions.providerActionId,
            `teams-tool:${uploadIssue!.id}:${missingReceiptKey}`,
          ),
        ),
      );
    expect(missingReceiptAction?.status).toBe("uncertain");
    const missingReceiptDelivery = await executeMicrosoftTeamsTool(
      db,
      uploadBinding,
      "teams_delivery",
      { actionId: missingReceiptAction!.id },
      teamsMock as unknown as typeof fetch,
    );
    expect(missingReceiptDelivery).toMatchObject({
      actionId: missingReceiptAction!.id,
      state: "uncertain",
    });

    // 2j. >20 batches of deleted personal-DM deliveries preserve nextCursor/hasMore so older live messages remain reachable!
    const encodedSecondDmThread = encodedTeamsThread(
      secondUserDmConvId,
      "personal",
    );
    const baseTimeMs = Date.parse("2026-12-23T10:00:00.000Z");
    await db.insert(chatDeliveries).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      principalId: secondPrincipal!.id,
      providerEventId: `${encodedSecondDmThread}:older-live-dm`,
      deduplicationKey: `dedupe-older-live-${randomUUID()}`,
      eventKind: "direct_message",
      state: "processed",
      receivedAt: new Date(baseTimeMs),
      processedAt: new Date(baseTimeMs),
      normalizedEvent: {
        conversation: {
          externalConversationId: secondUserDmConvId,
          externalThreadId: encodedSecondDmThread,
        },
        message: {
          providerMessageId: "older-live-dm",
          providerSentAt: new Date(baseTimeMs).toISOString(),
          text: "Older live DM message behind 105 deleted messages",
        },
      },
    });
    const bulkDeletedOriginals = [];
    const bulkDeletedLifecycles = [];
    for (let i = 1; i <= 105; i += 1) {
      const ts = new Date(baseTimeMs + i * 1000);
      const msgId = `bulk-del-${i}`;
      const targetEvId = `${encodedSecondDmThread}:${msgId}`;
      bulkDeletedOriginals.push({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        principalId: secondPrincipal!.id,
        providerEventId: targetEvId,
        deduplicationKey: `dedupe-orig-${i}-${randomUUID()}`,
        eventKind: "direct_message" as const,
        state: "processed" as const,
        receivedAt: ts,
        processedAt: ts,
        normalizedEvent: {
          conversation: {
            externalConversationId: secondUserDmConvId,
            externalThreadId: encodedSecondDmThread,
          },
          message: {
            providerMessageId: msgId,
            providerSentAt: ts.toISOString(),
            text: `Deleted message ${i}`,
          },
        },
      });
      bulkDeletedLifecycles.push({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        principalId: null,
        providerEventId: `message_deleted:${targetEvId}`,
        deduplicationKey: `dedupe-del-${i}-${randomUUID()}`,
        eventKind: "message_deleted" as const,
        state: "processed" as const,
        receivedAt: new Date(ts.getTime() + 100),
        processedAt: new Date(ts.getTime() + 100),
        normalizedEvent: {
          kind: "message_deleted",
          conversation: { externalThreadId: encodedSecondDmThread },
          message: {
            providerMessageId: msgId,
            targetProviderEventId: targetEvId,
            providerSentAt: new Date(ts.getTime() + 100).toISOString(),
            text: "An external message in this conversation was deleted.",
          },
        },
      });
    }
    await db.insert(chatDeliveries).values(bulkDeletedOriginals);
    await db.insert(chatDeliveries).values(bulkDeletedLifecycles);

    // With limit=1 (single bounded candidateWindowSize=100, <=2 queries total), scanPage1 inspects 100 deleted rows and returns hasMore: true & nextCursor!
    const scanPage1 = (await executeMicrosoftTeamsTool(
      db,
      uploadBinding,
      "teams_history",
      { conversation: secondUserDmConvId, limit: 1 },
      teamsMock as unknown as typeof fetch,
    )) as { messages: Array<{ id: string }>; hasMore: boolean; nextCursor: string };
    expect(scanPage1.messages).toEqual([]);
    expect(scanPage1.hasMore).toBe(true);
    expect(scanPage1.nextCursor.length).toBeGreaterThan(0);

    // Continuing from scanPage1.nextCursor skips the remaining 5 deleted rows in one batch and reaches older-live-dm!
    const scanPage2 = (await executeMicrosoftTeamsTool(
      db,
      uploadBinding,
      "teams_history",
      {
        conversation: secondUserDmConvId,
        limit: 1,
        cursor: scanPage1.nextCursor,
      },
      teamsMock as unknown as typeof fetch,
    )) as {
      messages: Array<{ id: string; text: string }>;
      hasMore: boolean;
      nextCursor: string;
    };
    expect(scanPage2.messages).toEqual([
      expect.objectContaining({
        id: "older-live-dm",
        text: "Older live DM message behind 105 deleted messages",
      }),
    ]);
    expect(scanPage2.hasMore).toBe(false);
    expect(scanPage2.nextCursor).toBe("");

    // 2k. Delayed upload fails closed when another endpoint records teams_private_source AFTER FileConsentCard was posted,
    //     OR when a newer competing run for another user has blank contextSnapshot.issueId with matching contextSnapshot.taskId!
    const taintedUploadExec = (await executeConnectorTool(
      db,
      uploadBinding,
      "teams_upload_file",
      {
        conversation: secondUserDmConvId,
        attachmentId: roadmapAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const taintedUploadCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    // Simulate a second endpoint recording a teams_private_source marker on the same task after the consent card was posted!
    const otherBotEndpoint = await service.create(
      fixture.companyId,
      {
        provider: "microsoft-teams",
        assignedAgentId: fixture.assignedAgentId,
        name: "Other Teams Bot",
      },
      "owner-user",
    );
    const [crossBotPrivateMarker] = await db
      .insert(chatActions)
      .values({
        companyId: fixture.companyId,
        endpointId: otherBotEndpoint.id,
        kind: "teams_private_source",
        providerActionId: `teams-private-source:${uploadIssue!.id}:${otherBotEndpoint.id}:priv-chat`,
        status: "processed",
        payload: {
          issueId: uploadIssue!.id,
          endpointId: otherBotEndpoint.id,
          conversationId: "19:other_bot_private_group@thread.v2",
          requesterId: secondUserAad,
        },
      })
      .returning();
    const uploadsBeforeTaintAccept = oneDriveUploads.length;
    const taintedAccept = await consentHandlers.get("file.consent.accept")!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "accept-after-cross-bot-taint",
        replyToId: taintedUploadExec.result.data.messageId,
        from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
        recipient: { id: `28:${botAppId}` },
        conversation: {
          id: secondUserDmConvId,
          conversationType: "personal",
          tenantId,
        },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: taintedUploadCard.content.acceptContext,
          uploadInfo: {
            name: "roadmap.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/bob/upload-session-tainted",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(taintedAccept.status).toBe(403);
    expect(oneDriveUploads).toHaveLength(uploadsBeforeTaintAccept);
    const [taintedCancelledAction] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, taintedUploadExec.result.data.actionId));
    expect(taintedCancelledAction?.status).toBe("failed");
    expect(taintedCancelledAction?.result).toMatchObject({
      consentPhase: "cancelled",
      code: "teams_authorization_changed",
    });
    await db
      .delete(chatActions)
      .where(eq(chatActions.id, crossBotPrivateMarker!.id));

    // Competing newer run with whitespace contextSnapshot.issueId + matching taskId also cancels pending upload!
    const taskIdCompeteExec = (await executeConnectorTool(
      db,
      uploadBinding,
      "teams_upload_file",
      {
        conversation: secondUserDmConvId,
        attachmentId: roadmapAttachment!.id,
        idempotencyKey: randomUUID(),
      },
    )) as { result: { data: { actionId: string; messageId: string } } };
    const taskIdCompeteCard = (
      teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
        content: { acceptContext: Record<string, unknown> };
      }>
    )[0]!;
    const [blankIssueTaskIdRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: {
          issueId: "   ",
          taskId: uploadIssue!.id,
        },
      })
      .returning();
    const taskIdCompeteAccept = await consentHandlers.get(
      "file.consent.accept",
    )!({
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        channelId: "msteams",
        id: "accept-after-whitespace-issueid-run",
        replyToId: taskIdCompeteExec.result.data.messageId,
        from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
        recipient: { id: `28:${botAppId}` },
        conversation: {
          id: secondUserDmConvId,
          conversationType: "personal",
          tenantId,
        },
        channelData: { tenant: { id: tenantId } },
        value: {
          type: "fileUpload",
          action: "accept",
          context: taskIdCompeteCard.content.acceptContext,
          uploadInfo: {
            name: "roadmap.txt",
            uploadUrl:
              "https://contoso-my.sharepoint.com/personal/bob/upload-session-compete-taskid",
            contentUrl:
              "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
            uniqueId: "01DRIVEITEM00001",
            fileType: "txt",
          },
        },
      },
    });
    expect(taskIdCompeteAccept.status).toBe(403);
    expect(oneDriveUploads).toHaveLength(uploadsBeforeTaintAccept);
    await db
      .delete(heartbeatRuns)
      .where(eq(heartbeatRuns.id, blankIssueTaskIdRun!.id));

    // 2l. A 1-per-window rate_limit policy spent when posting FileConsentCard must NOT cancel the recipient's Allow click
    //     NOR reject a same-key gateway retry when a temporary 503 leaves upload_pending!
    const [uploadRatePolicy] = await db
      .insert(toolPolicies)
      .values({
        companyId: fixture.companyId,
        name: "One Teams upload per hour",
        policyType: "rate_limit",
        priority: 1,
        enabled: true,
        selectors: { connectionId: endpoint.connectionId },
        config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] },
      })
      .returning();
    try {
      const rateAdmittedKey = randomUUID();
      const rateAdmittedArgs = {
        conversation: secondUserDmConvId,
        attachmentId: roadmapAttachment!.id,
        idempotencyKey: rateAdmittedKey,
      };
      const rateAdmittedUpload = (await executeConnectorTool(
        db,
        uploadBinding,
        "teams_upload_file",
        rateAdmittedArgs,
      )) as { result: { data: { actionId: string; messageId: string } } };
      const rateAdmittedCard = (
        teamsMock.sentActivities.at(-1)!.body.attachments as Array<{
          content: { acceptContext: Record<string, unknown> };
        }>
      )[0]!;

      // A second teams_upload_file call with a NEW key in the same window is properly rate_limited (429).
      await expect(
        executeConnectorTool(db, uploadBinding, "teams_upload_file", {
          conversation: secondUserDmConvId,
          attachmentId: roadmapAttachment!.id,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({
        status: 429,
        reasonCode: "rate_limited",
      });

      // Clicking Allow succeeds on OneDrive PUT; a pre-send FileInfo blip leaves file_info_pending,
      // and the same-key gateway retry reuses the saved rate admission to finish delivering without 429!
      const uploadsBeforeRateAccept = oneDriveUploads.length;
      failNextFileInfoSend = true;
      const transientRateAccept = await consentHandlers.get(
        "file.consent.accept",
      )!({
        activity: {
          type: "invoke",
          name: "fileConsent/invoke",
          channelId: "msteams",
          id: "accept-under-spent-1-per-window-rate-limit",
          replyToId: rateAdmittedUpload.result.data.messageId,
          from: { id: `29:${secondUserAad}`, aadObjectId: secondUserAad },
          recipient: { id: `28:${botAppId}` },
          conversation: {
            id: secondUserDmConvId,
            conversationType: "personal",
            tenantId,
          },
          channelData: { tenant: { id: tenantId } },
          value: {
            type: "fileUpload",
            action: "accept",
            context: rateAdmittedCard.content.acceptContext,
            uploadInfo: {
              name: "roadmap.txt",
              uploadUrl:
                "https://contoso-my.sharepoint.com/personal/bob/upload-session-rate-admitted",
              contentUrl:
                "https://contoso-my.sharepoint.com/personal/bob/Documents/Microsoft%20Teams%20Chat%20Files/roadmap.txt",
              uniqueId: "01DRIVEITEM00001",
              fileType: "txt",
            },
          },
        },
      });
      expect(transientRateAccept.status).toBe(503);
      expect(oneDriveUploads).toHaveLength(uploadsBeforeRateAccept + 1);
      const [rateActionAfterAccept] = await db
        .select()
        .from(chatActions)
        .where(eq(chatActions.id, rateAdmittedUpload.result.data.actionId));
      await db
        .update(chatActions)
        .set({
          status: "awaiting_consent",
          result: {
            ...(rateActionAfterAccept!.result as Record<string, unknown>),
            consentPhase: "file_info_pending",
          },
        })
        .where(eq(chatActions.id, rateAdmittedUpload.result.data.actionId));

      // Same-key retry reuses the invocation's saved rate admission instead of failing 429!
      const resumedRateUpload = (await executeConnectorTool(
        db,
        uploadBinding,
        "teams_upload_file",
        rateAdmittedArgs,
      )) as { status: string; result: { data: { state: string } } };
      expect(resumedRateUpload.status).toBe("completed");
      expect(resumedRateUpload.result.data.state).toBe("delivered");
      expect(oneDriveUploads).toHaveLength(uploadsBeforeRateAccept + 1);
      const [rateDeliveredAction] = await db
        .select()
        .from(chatActions)
        .where(eq(chatActions.id, rateAdmittedUpload.result.data.actionId));
      expect(rateDeliveredAction?.status).toBe("processed");
      expect(rateDeliveredAction?.result).toMatchObject({
        consentPhase: "delivered",
      });
    } finally {
      await db
        .delete(toolPolicies)
        .where(eq(toolPolicies.id, uploadRatePolicy!.id));
    }

    // 2m. Multi-team discoverTeamChannelsFromResources uses preloaded service URLs with zero per-team DB reads inside the loop,
    //     verified via meterDatabaseStatements installed before the metered client's first statement.
    const meteredDb = createDb(h.connectionString);
    const meter = meterDatabaseStatements(meteredDb, h.connectionString);
    try {
      const perfTeamsFetch = (async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        if (urlStr.includes("/oauth2/v2.0/token")) {
          return new Response(
            JSON.stringify({ access_token: "perf-bot-token" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const channelsMatch = /\/v3\/teams\/([^/]+)\/conversations/.exec(
          urlStr,
        );
        if (channelsMatch) {
          const tId = decodeURIComponent(channelsMatch[1]!);
          return new Response(
            JSON.stringify({
              conversations: [
                { id: `${tId}-sibling@thread.tacv2`, name: `Sibling ${tId}` },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const teamMatch = /\/v3\/teams\/([^/]+)$/.exec(urlStr);
        if (teamMatch) {
          return new Response(
            JSON.stringify({
              aadGroupId: "00000000-0000-4000-8000-000000000899",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;
      const perfClient = createMicrosoftTeamsClient(
        meteredDb,
        {
          companyId: fixture.companyId,
          endpointId: endpoint.id,
          tenantId,
          clientId: botAppId,
          clientSecret: "test-secret",
        },
        perfTeamsFetch,
      );
      const fiveTeamResources = Array.from({ length: 5 }, (_, idx) => ({
        type: "channel" as const,
        providerResourceId: `19:seed_chan_${idx}@thread.tacv2`,
        parentProviderResourceId: `19:team_perf_${idx}@thread.tacv2`,
        metadata: {},
      }));
      const beforeDiscovery = meter.read();
      meter.startLog();
      const discoveredAcrossFiveTeams =
        await perfClient.discoverTeamChannelsFromResources(fiveTeamResources, {
          persist: false,
        });
      const discoveryStatements = meter.stopLog();
      const afterDiscovery = meter.read();
      expect(discoveredAcrossFiveTeams.size).toBe(5);
      expect(discoveryStatements).toHaveLength(1);
      expect(afterDiscovery.statements - beforeDiscovery.statements).toBe(1);
      expect(afterDiscovery.waits - beforeDiscovery.waits).toBe(1);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 0 });
    }

    // 2n. EXPLAIN under force_generic_plan confirms the competing newer-run check uses heartbeat_runs_company_bound_issue_updated_idx.
    const boundExpr = boundRunIssueIdSql();
    const newerRunSql = db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, fixture.companyId),
          sql`${boundExpr} is not null`,
          sql`${boundExpr} = ${uploadIssue!.id}`,
          sql`${heartbeatRuns.createdAt} >= ${new Date(0).toISOString()}::timestamptz`,
          sql`${heartbeatRuns.id} <> ${uploadRunId}::uuid`,
          sql`${heartbeatRuns.responsibleUserId} is not null`,
          sql`${heartbeatRuns.responsibleUserId} <> ${"second-user"}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.updatedAt))
      .limit(1)
      .toSQL();
    const stmtName = `teams_upload_newer_run_${randomUUID().replaceAll("-", "")}`;
    const literalArgs = newerRunSql.params
      .map((p) =>
        typeof p === "number" || typeof p === "boolean"
          ? String(p)
          : `'${String(p).replaceAll("'", "''")}'`,
      )
      .join(", ");
    const planLines = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE ${stmtName} AS ${newerRunSql.sql}`);
      const rows = await tx.unsafe(`EXPLAIN EXECUTE ${stmtName}(${literalArgs})`);
      await tx.unsafe(`DEALLOCATE ${stmtName}`);
      return rows.map((r: Record<string, unknown>) => String(r["QUERY PLAN"])).join("\n");
    });
    expect(planLines).toContain("heartbeat_runs_company_bound_issue_updated_idx");
  });
});
