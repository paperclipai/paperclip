import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatConversations,
  chatEndpoints,
  chatGitHubConfigurations,
  chatVoiceCallbacks,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
  issues,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolMcpGateways,
  toolMcpGatewayTokens,
  toolPolicies,
  toolProfiles,
} from "@paperclipai/db";
import {
  createToolGatewayService,
  invalidateToolDiscoveryScope,
  withToolDiscoveryScope,
} from "../services/tool-gateway.js";
import { createAssignedMcpTools, registerAssignedMcpGateway } from "../services/native-runtime/assigned-mcp-tools.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "../services/assigned-mcp-invalidation-guard.js";
import { revokeHeartbeatRunGatewayTokens } from "../services/heartbeat/run-preparation.js";
import { toolAccessService } from "../services/tool-access.js";
import { githubBotToolsForSession, syncGitHubBotTools } from "../services/chat-github-tools.js";
import {
  registerSpekoVoiceRuntime,
  spekoToolsForSession,
  syncSpekoVoiceTools,
} from "../services/voice/speko-agent-tools.js";
import { slackToolsForSession } from "../services/connectors/slack-catalog.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const standingInstructionText = "Always check the production deployment handbook before running mutations.";

async function createCompanyAgentRun(db: ReturnType<typeof createDb>, label: string) {
  const userId = `user-${randomUUID()}`;
  const company = await db
    .insert(companies)
    .values({
      name: `${label} ${randomUUID().slice(0, 6)}`,
      issuePrefix: `TD${randomUUID().slice(0, 5).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
  await db.insert(companyMemberships).values({
    companyId: company.id,
    principalType: "user",
    principalId: userId,
    membershipRole: "owner",
    status: "active",
  });
  await db.insert(instanceUserRoles).values({
    userId,
    role: "instance_admin",
  });
  const agent = await db
    .insert(agents)
    .values({
      companyId: company.id,
      name: `${label} Agent`,
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    })
    .returning()
    .then((rows) => rows[0]!);
  const issue = await db
    .insert(issues)
    .values({
      companyId: company.id,
      title: `${label} task`,
      status: "in_progress",
      assigneeAgentId: agent.id,
    })
    .returning()
    .then((rows) => rows[0]!);
  const run = await db
    .insert(heartbeatRuns)
    .values({
      companyId: company.id,
      agentId: agent.id,
      invocationSource: "assignment",
      status: "running",
      responsibleUserId: userId,
      contextSnapshot: { issueId: issue.id },
    })
    .returning()
    .then((rows) => rows[0]!);
  return { userId, company, agent, issue, run };
}

async function createMcpConnectionWithTools(
  db: ReturnType<typeof createDb>,
  input: {
    companyId: string;
    agentId: string;
    index: number;
    toolCount: number;
    withInstructions?: boolean;
  },
) {
  const applicationKey = `bench-app-${input.index}-${randomUUID().slice(0, 6)}`;
  const application = await db
    .insert(toolApplications)
    .values({
      companyId: input.companyId,
      applicationKey,
      name: `Bench App ${input.index}`,
      type: "mcp_http",
      status: "active",
    })
    .returning()
    .then((rows) => rows[0]!);
  const connection = await db
    .insert(toolConnections)
    .values({
      companyId: input.companyId,
      applicationId: application.id,
      name: `Bench Connection ${input.index}`,
      uid: `bench/${input.index}/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      credentialPolicy: "shared",
      config: { url: `https://8.8.8.8/mcp/${input.index}` },
      ...(input.withInstructions
        ? { agentInstructions: { enabled: true, text: standingInstructionText } }
        : {}),
    })
    .returning()
    .then((rows) => rows[0]!);
  await db.insert(connectionGrants).values({
    companyId: input.companyId,
    connectionId: connection.id,
    kind: "organization",
    credentialSecretRefs: [],
    status: "active",
    isDefault: true,
  });
  const catalogEntries = await db
    .insert(toolCatalogEntries)
    .values(
      Array.from({ length: input.toolCount }, (_, toolIdx) => ({
        companyId: input.companyId,
        applicationId: application.id,
        connectionId: connection.id,
        entryKind: "tool" as const,
        name: `action_${input.index}_${toolIdx}`,
        toolName: `action_${input.index}_${toolIdx}`,
        title: `Action ${input.index}.${toolIdx}`,
        description: `Tool ${toolIdx} on connection ${input.index}`,
        riskLevel: "read" as const,
        isReadOnly: true,
        status: "active" as const,
        versionHash: randomUUID(),
        schemaHash: randomUUID(),
      })),
    )
    .returning();
  const service = toolAccessService(db);
  await service.finishGalleryAppConnection(input.companyId, connection.id, {
    enabledCatalogEntryIds: catalogEntries.map((entry) => entry.id),
    askFirstCatalogEntryIds: [],
    access: { agentIds: [input.agentId] },
  });
  return { application, connection, catalogEntries };
}

(support.supported ? describe : describe.skip)("tool-gateway provider filtering and run-scoped discovery cache", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-tool-gateway-discovery-");
    db = createDb(temp.connectionString);
  }, 30_000);

  afterAll(async () => {
    await temp?.cleanup();
  });

  it("filters githubBotToolsForSession, spekoToolsForSession, and slackToolsForSession by candidateConnectionIds", async () => {
    const f = await createCompanyAgentRun(db, "ProviderFilter");
    const mcp = await createMcpConnectionWithTools(db, {
      companyId: f.company.id,
      agentId: f.agent.id,
      index: 0,
      toolCount: 2,
      withInstructions: true,
    });

    // Seed an active GitHub chat endpoint + conversation + bot catalog for this agent/issue
    const ghApp = await db
      .insert(toolApplications)
      .values({
        companyId: f.company.id,
        applicationKey: `chat:github:${randomUUID().slice(0, 6)}`,
        name: "GitHub Bot",
        type: "chat",
        status: "active",
      })
      .returning()
      .then((rows) => rows[0]!);
    const ghConn = await db
      .insert(toolConnections)
      .values({
        companyId: f.company.id,
        applicationId: ghApp.id,
        name: "GitHub Bot",
        uid: `gh-${randomUUID()}`,
        connectionPurpose: "channel",
        transport: "chat_sdk",
        status: "active",
        enabled: true,
      })
      .returning()
      .then((rows) => rows[0]!);
    const ghEndpoint = await db
      .insert(chatEndpoints)
      .values({
        companyId: f.company.id,
        connectionId: ghConn.id,
        provider: "github",
        providerAccountId: `inst-${randomUUID().slice(0, 6)}`,
        publicId: randomBytes(16).toString("base64url"),
        assignedAgentId: f.agent.id,
        status: "active",
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(chatGitHubConfigurations).values({
      companyId: f.company.id,
      endpointId: ghEndpoint.id,
      updatedByUserId: f.userId,
      configuration: {
        installationId: "123",
        appId: "456",
        botLogin: "paperclip-bot",
        toolsEnabled: true,
      } as never,
    });
    await db.insert(chatConversations).values({
      companyId: f.company.id,
      endpointId: ghEndpoint.id,
      issueId: f.issue.id,
      externalConversationId: `owner/repo#1-${randomUUID().slice(0, 6)}`,
      externalThreadId: `pr-${randomUUID().slice(0, 6)}`,
      externalLabel: "owner/repo#1",
      state: "active",
    });
    await db.transaction((tx) => syncGitHubBotTools(tx, ghEndpoint, f.userId, true));

    // Seed an active Speko voice endpoint + callback opt-in + catalog for this agent
    const spekoApp = await db
      .insert(toolApplications)
      .values({
        companyId: f.company.id,
        applicationKey: `chat:speko:${randomUUID().slice(0, 6)}`,
        name: "Speko Voice",
        type: "chat",
        status: "active",
      })
      .returning()
      .then((rows) => rows[0]!);
    const spekoConn = await db
      .insert(toolConnections)
      .values({
        companyId: f.company.id,
        applicationId: spekoApp.id,
        name: "Speko Voice",
        uid: `speko-${randomUUID()}`,
        connectionPurpose: "channel",
        transport: "voice",
        config: { provider: "speko" },
        status: "active",
        enabled: true,
      })
      .returning()
      .then((rows) => rows[0]!);
    const spekoEndpoint = await db
      .insert(chatEndpoints)
      .values({
        companyId: f.company.id,
        connectionId: spekoConn.id,
        provider: "speko",
        providerAccountId: `speko-${randomUUID().slice(0, 6)}`,
        publicId: randomBytes(16).toString("base64url"),
        assignedAgentId: f.agent.id,
        status: "active",
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(chatVoiceCallbacks).values({
      companyId: f.company.id,
      endpointId: spekoEndpoint.id,
      userId: f.userId,
      enabled: true,
      phoneNumber: "+15551234567",
    } as never);
    await db.transaction((tx) => syncSpekoVoiceTools(tx, spekoEndpoint, f.userId, true));

    const unregisterVoice = registerSpekoVoiceRuntime(db, async () => ({ ok: true }));
    try {
      const session = {
        companyId: f.company.id,
        agentId: f.agent.id,
        runId: f.run.id,
        issueId: f.issue.id,
      };

      // Unfiltered: both GitHub bot and Speko tools are discovered.
      const allGh = await githubBotToolsForSession(db, session);
      const allSpeko = await spekoToolsForSession(db, session);
      expect(allGh.length).toBeGreaterThan(0);
      expect(allSpeko.map((t) => t.upstreamToolName)).toEqual(["call_my_phone"]);

      const gateway = createToolGatewayService(db, { toolActionSigningSecret: "scope-test" });
      const sessionToken = (await gateway.createSession(session)).token;
      const search = (query: string) => gateway.searchRunTools({ ...session, sessionToken, query, limit: 20 });
      const companion = allGh.find(t => t.upstreamToolName === "publish_artifact")!;
      await db.delete(toolCatalogEntries).where(eq(toolCatalogEntries.id, companion.catalogEntryId!));
      expect((await search("publish_artifact")).tools.map(t => t.name)).toEqual([companion.name]);
      const github = await search("GitHub");
      expect(github.tools.map(tool => tool.name).sort()).toEqual(allGh.map(tool => tool.name).sort());
      const voice = await search("Speko");
      expect(voice.tools.map(tool => tool.name)).toEqual(allSpeko.map(tool => tool.name));
      await expect(gateway.readRunToolSchema({ ...session, sessionToken, ref: voice.tools[0]!.ref, schemaOffset: 0 }))
        .resolves.toMatchObject({ name: allSpeko[0]!.name });

      // Filtered to only the MCP connection: neither GitHub nor Speko returns tools.
      const onlyMcp = new Set([mcp.connection.id]);
      const selectSpy = vi.spyOn(db, "select");
      const selectDistinctSpy = vi.spyOn(db, "selectDistinct");
      try {
        expect(await githubBotToolsForSession(db, session, onlyMcp)).toEqual([]);
        expect(selectDistinctSpy.mock.calls.length).toBe(1);
        expect(selectSpy.mock.calls.length).toBe(0);

        selectSpy.mockClear();
        selectDistinctSpy.mockClear();
        expect(await spekoToolsForSession(db, session, onlyMcp)).toEqual([]);
        // Skips resolveAuthority (5+ queries) and toolCatalogEntries when no Speko endpoint matches.
        expect(selectSpy.mock.calls.length).toBe(1);

        // Empty candidateConnectionIds short-circuits with 0 DB queries across all 3 providers.
        selectSpy.mockClear();
        selectDistinctSpy.mockClear();
        expect(await githubBotToolsForSession(db, session, new Set())).toEqual([]);
        expect(await spekoToolsForSession(db, session, new Set())).toEqual([]);
        expect(await slackToolsForSession(db, session, new Set())).toEqual([]);
        expect(selectSpy.mock.calls.length).toBe(0);
        expect(selectDistinctSpy.mock.calls.length).toBe(0);
      } finally {
        selectSpy.mockRestore();
        selectDistinctSpy.mockRestore();
      }

      // Filtered to matching connection IDs: returns identical descriptors to unfiltered.
      expect(await githubBotToolsForSession(db, session, new Set([ghConn.id]))).toEqual(await githubBotToolsForSession(db, session));
      expect(await spekoToolsForSession(db, session, new Set([spekoConn.id]))).toEqual(allSpeko);
    } finally {
      unregisterVoice();
    }
  });

  it("deduplicates catalog and policy reads across 3 discovery phases for 12 connections / 120 tools", async () => {
    const f = await createCompanyAgentRun(db, "PerfBench");
    const connections = [];
    for (let i = 0; i < 12; i += 1) {
      connections.push(
        await createMcpConnectionWithTools(db, {
          companyId: f.company.id,
          agentId: f.agent.id,
          index: i,
          toolCount: 10,
          withInstructions: i === 0,
        }),
      );
    }
    const gateway = createToolGatewayService(db);
    const binding = { companyId: f.company.id, agentId: f.agent.id, runId: f.run.id };
    const session = await gateway.createSession(binding);

    const measureThreePhases = async (scoped: boolean) => {
      const selectSpy = vi.spyOn(db, "select");
      const executeSpy = vi.spyOn(db, "execute");
      const txSpy = vi.spyOn(db, "transaction");
      const runPhases = async () => {
        // Concurrent startup phases within the same run scope coalesce onto
        // single-flight DB reads and policy decisions, then evict on settle.
        const [tools1, instructions, tools2] = await Promise.all([
          gateway.listToolsForSession(session.token),
          gateway.resolveConnectionInstructionsForRun(binding),
          gateway.listToolsForSession(session.token),
        ]);
        return { tools1, instructions, tools2 };
      };
      const started = performance.now();
      try {
        const result = scoped
          ? await withToolDiscoveryScope(db, binding, runPhases)
          : await runPhases();
        const elapsedMs = performance.now() - started;
        return {
          result,
          elapsedMs,
          selectCalls: selectSpy.mock.calls.length,
          executeCalls: executeSpy.mock.calls.length,
          totalReads: selectSpy.mock.calls.length + executeSpy.mock.calls.length,
          txCalls: txSpy.mock.calls.length,
        };
      } finally {
        selectSpy.mockRestore();
        executeSpy.mockRestore();
        txSpy.mockRestore();
      }
    };

    const baseline = await measureThreePhases(false);
    const scoped = await measureThreePhases(true);

    // Output equivalence across all 3 phases.
    expect(scoped.result.tools1.length).toBeGreaterThanOrEqual(120);
    expect(scoped.result.tools1.map((t) => t.name)).toEqual(baseline.result.tools1.map((t) => t.name));
    expect(scoped.result.tools2.map((t) => t.name)).toEqual(baseline.result.tools2.map((t) => t.name));
    expect(scoped.result.instructions).toEqual(baseline.result.instructions);
    expect(scoped.result.instructions?.text).toContain(standingInstructionText);

    // Substantial DB query and transaction reduction via single-flight coalescing.
    expect(baseline.txCalls).toBeGreaterThanOrEqual(3);
    expect(scoped.txCalls).toBeLessThan(baseline.txCalls);
    expect(scoped.totalReads).toBeLessThan(baseline.totalReads * 0.7);

    console.info(
      `[tool-gateway-discovery-bench] 12 connections / 120 tools (3 phases): ` +
        `baseline=${baseline.elapsedMs.toFixed(1)}ms (${baseline.totalReads} reads [${baseline.selectCalls} selects, ${baseline.executeCalls} executes], ${baseline.txCalls} txs) -> ` +
        `scoped=${scoped.elapsedMs.toFixed(1)}ms (${scoped.totalReads} reads [${scoped.selectCalls} selects, ${scoped.executeCalls} executes], ${scoped.txCalls} txs)`,
    );
  });

  it("enforces company, agent, and run isolation and immediate invalidation on revocation", async () => {
    const a = await createCompanyAgentRun(db, "ScopeA");
    const b = await createCompanyAgentRun(db, "ScopeB");
    const aConn = await createMcpConnectionWithTools(db, {
      companyId: a.company.id,
      agentId: a.agent.id,
      index: 0,
      toolCount: 2,
      withInstructions: true,
    });
    await createMcpConnectionWithTools(db, {
      companyId: b.company.id,
      agentId: b.agent.id,
      index: 1,
      toolCount: 2,
      withInstructions: true,
    });
    const aAgent2 = await db
      .insert(agents)
      .values({
        companyId: a.company.id,
        name: "ScopeA Agent 2",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning()
      .then((rows) => rows[0]!);
    const aRun2 = await db
      .insert(heartbeatRuns)
      .values({
        companyId: a.company.id,
        agentId: a.agent.id,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: a.userId,
        contextSnapshot: { issueId: a.issue.id },
      })
      .returning()
      .then((rows) => rows[0]!);

    const gateway = createToolGatewayService(db);
    const bindingA = { companyId: a.company.id, agentId: a.agent.id, runId: a.run.id };
    const bindingB = { companyId: b.company.id, agentId: b.agent.id, runId: b.run.id };
    const bindingARun2 = { companyId: a.company.id, agentId: a.agent.id, runId: aRun2.id };

    await withToolDiscoveryScope(db, bindingA, async () => {
      const firstA = await gateway.resolveConnectionInstructionsForRun(bindingA);
      expect(firstA?.text).toContain(standingInstructionText);

      // Cross-company call inside ScopeA must fail closed for mismatched company/run and resolve ScopeB independently.
      await expect(
        gateway.resolveConnectionInstructionsForRun({ ...bindingA, companyId: b.company.id }),
      ).rejects.toMatchObject({ status: 403 });
      const resB = await gateway.resolveConnectionInstructionsForRun(bindingB);
      expect(resB?.text).toContain(standingInstructionText);

      // Cross-agent call inside ScopeA must not reuse Agent 1's cached approval.
      await expect(
        gateway.resolveConnectionInstructionsForRun({ ...bindingA, agentId: aAgent2.id }),
      ).rejects.toMatchObject({ status: 403 });

      // Revoke grant in DB; cross-run call (aRun2) must immediately see the revocation (no cross-run cache bleed!).
      await db
        .update(connectionGrants)
        .set({ status: "revoked" })
        .where(eq(connectionGrants.connectionId, aConn.connection.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingARun2)).toBeNull();

      // Explicitly invalidating ScopeA clears its cached discovery immediately.
      invalidateToolDiscoveryScope(db, { companyId: a.company.id });
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).toBeNull();

      // Re-activate grant: automatic live freshness check detects the change without manual invalidation.
      await db
        .update(connectionGrants)
        .set({ status: "active" })
        .where(eq(connectionGrants.connectionId, aConn.connection.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).not.toBeNull();

      // Simulate another HTTP request blocking the connection between startup phases
      // (without calling invalidateToolDiscoveryScope): blocked instructions must never reach the agent.
      const [policy] = await db
        .insert(toolPolicies)
        .values({
          companyId: a.company.id,
          name: "Block from concurrent request",
          policyType: "block",
          priority: 1000,
          selectors: { connectionId: aConn.connection.id },
        })
        .returning();
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).toBeNull();

      // In-place policyType update (even without bumping updatedAt) is detected immediately.
      await db
        .update(toolPolicies)
        .set({ policyType: "require_approval" })
        .where(eq(toolPolicies.id, policy!.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).not.toBeNull();

      await db
        .update(toolPolicies)
        .set({ policyType: "block" })
        .where(eq(toolPolicies.id, policy!.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).toBeNull();

      // Remove block policy, then disable/archive the application between phases
      // without manual invalidation: disabled apps must not supply instructions.
      await db.delete(toolPolicies).where(eq(toolPolicies.id, policy!.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).not.toBeNull();

      await db
        .update(toolApplications)
        .set({ status: "archived" })
        .where(eq(toolApplications.id, aConn.application.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).toBeNull();

      await db
        .update(toolApplications)
        .set({ status: "active" })
        .where(eq(toolApplications.id, aConn.application.id));
      expect(await gateway.resolveConnectionInstructionsForRun(bindingA)).not.toBeNull();
    });
  });

  it("validates named gateway tokens against nativeRuntimeAssignmentDigest and fails closed on mismatch, empty digest, wrong gateway, or revoked token", async () => {
    const f = await createCompanyAgentRun(db, "ValidateToken");
    const mcp = await createMcpConnectionWithTools(db, {
      companyId: f.company.id,
      agentId: f.agent.id,
      index: 0,
      toolCount: 1,
    });
    const [profile] = await db
      .select()
      .from(toolProfiles)
      .where(eq(toolProfiles.profileKey, `app:${mcp.connection.id}`));
    expect(profile).toBeDefined();

    const gateway = createToolGatewayService(db);
    registerAssignedMcpGateway(db, gateway);
    const named = await gateway.createNamedGateway({
      companyId: f.company.id,
      body: {
        name: "Warm Rebind Gateway",
        profileId: profile!.id,
        agentId: f.agent.id,
        issueId: f.issue.id,
      },
    });
    const digest = "a".repeat(64);
    await db
      .update(toolProfiles)
      .set({
        metadata: {
          source: "paperclip_runner",
          agentId: f.agent.id,
          assignmentDigest: digest,
        },
      })
      .where(eq(toolProfiles.id, profile!.id));
    await db
      .update(toolMcpGateways)
      .set({ metadata: { agentId: f.agent.id, nativeRuntimeAssignmentDigest: digest } })
      .where(eq(toolMcpGateways.id, named.id));

    const token = await gateway.createNamedGatewayToken({
      companyId: f.company.id,
      gatewayId: named.id,
      body: {
        name: "Warm Run Token",
        subjectType: "heartbeat_run",
        subjectId: f.run.id,
        clientLabel: "Warm run client",
        ownerNote: "",
      },
    });

    // Valid token + matching digest -> true
    expect(
      await gateway.validateNamedGatewayToken({
        gatewayPublicId: named.gatewayPublicId,
        bearerToken: token.token,
        expectedAssignmentDigest: digest,
      }),
    ).toBe(true);

    // Valid token + mismatched digest -> false
    expect(
      await gateway.validateNamedGatewayToken({
        gatewayPublicId: named.gatewayPublicId,
        bearerToken: token.token,
        expectedAssignmentDigest: "sha256:different-digest",
      }),
    ).toBe(false);

    // Valid token + empty/whitespace digest -> false (fail closed)
    expect(
      await gateway.validateNamedGatewayToken({
        gatewayPublicId: named.gatewayPublicId,
        bearerToken: token.token,
        expectedAssignmentDigest: "   ",
      }),
    ).toBe(false);

    // Wrong gatewayPublicId -> rejects with ToolGatewayHttpError
    await expect(
      gateway.validateNamedGatewayToken({
        gatewayPublicId: "gw_wrong_public_id",
        bearerToken: token.token,
        expectedAssignmentDigest: digest,
      }),
    ).rejects.toMatchObject({ status: expect.any(Number) });

    // Revoked token -> rejects with ToolGatewayHttpError (401/403)
    await db
      .update(toolMcpGatewayTokens)
      .set({ revokedAt: new Date() })
      .where(eq(toolMcpGatewayTokens.id, token.id));
    await expect(
      gateway.validateNamedGatewayToken({
        gatewayPublicId: named.gatewayPublicId,
        bearerToken: token.token,
        expectedAssignmentDigest: digest,
      }),
    ).rejects.toMatchObject({ status: expect.any(Number) });
  });

  it("skips full 120-tool discovery across fresh runs with rotated tokens via digest-indexed assigned-MCP catalog cache", async () => {
    const f = await createCompanyAgentRun(db, "AssignedMcpDigestCache");
    const connections = [];
    for (let i = 0; i < 6; i += 1) {
      connections.push(
        await createMcpConnectionWithTools(db, {
          companyId: f.company.id,
          agentId: f.agent.id,
          index: i,
          toolCount: 20,
        }),
      );
    }
    const [profile] = await db
      .select()
      .from(toolProfiles)
      .where(eq(toolProfiles.profileKey, `app:${connections[0]!.connection.id}`));
    expect(profile).toBeDefined();
    const digest = "b".repeat(64);
    await db
      .update(toolProfiles)
      .set({
        metadata: {
          source: "paperclip_runner",
          agentId: f.agent.id,
          assignmentDigest: digest,
        },
      })
      .where(eq(toolProfiles.id, profile!.id));

    const gateway = createToolGatewayService(db);
    registerAssignedMcpGateway(db, gateway);
    const named = await gateway.createNamedGateway({
      companyId: f.company.id,
      body: {
        name: "Digest Cache Gateway",
        profileId: profile!.id,
        agentId: f.agent.id,
        issueId: f.issue.id,
      },
    });
    await db
      .update(toolMcpGateways)
      .set({ metadata: { agentId: f.agent.id, nativeRuntimeAssignmentDigest: digest } })
      .where(eq(toolMcpGateways.id, named.id));

    const [run2] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.company.id,
        agentId: f.agent.id,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: f.userId,
        contextSnapshot: { issueId: f.issue.id },
      })
      .returning();

    const tok1 = await gateway.createNamedGatewayToken({
      companyId: f.company.id,
      gatewayId: named.id,
      body: {
        name: "Run 1 Token",
        subjectType: "heartbeat_run",
        subjectId: f.run.id,
        clientLabel: "Run 1",
        ownerNote: "",
      },
    });
    const tok2 = await gateway.createNamedGatewayToken({
      companyId: f.company.id,
      gatewayId: named.id,
      body: {
        name: "Run 2 Token",
        subjectType: "heartbeat_run",
        subjectId: run2!.id,
        clientLabel: "Run 2",
        ownerNote: "",
      },
    });

    const coldStart = performance.now();
    const first = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok1.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      expectedAssignmentDigest: digest,
    });
    const coldMs = performance.now() - coldStart;
    expect(first.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    const firstDefs = first.definitions();
    expect(firstDefs.length).toBeGreaterThan(0);
    first.close();

    // Run real run-end cleanup revoking Run 1's ephemeral heartbeat-run gateway token.
    // Ephemeral heartbeat-run token cleanup must NOT evict the catalog cache for Run 2,
    // while revoked tok1 still fails closed 401.
    await revokeHeartbeatRunGatewayTokens({
      db,
      companyId: f.company.id,
      runId: f.run.id,
    });

    // Background connection health telemetry (unchanged healthStatus omitted) and guarded
    // OAuth refresh / lease writes must NOT evict the warm digest catalog cache across runs.
    const now = new Date();
    await db
      .update(toolConnections)
      .set({
        healthMessage: null,
        healthCheckedAt: now,
        lastHealthAt: now,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(toolConnections.companyId, f.company.id));

    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(async () => {
      await db
        .update(toolConnections)
        .set({
          config: { refreshed: true },
          transportConfig: { refreshed: true },
          updatedAt: now,
        })
        .where(eq(toolConnections.companyId, f.company.id));
      await db
        .update(connectionGrants)
        .set({
          providerTenant: { oauth: { refreshedAt: now.toISOString() } },
          status: "active",
          updatedAt: now,
        })
        .where(eq(connectionGrants.companyId, f.company.id));
    });

    // Expired-token garbage collection (`cleanupExpiredSessions`) deleting already-expired
    // gateway tokens must NOT wipe the warm digest catalog cache across runs.
    const expiredTok = await gateway.createNamedGatewayToken({
      companyId: f.company.id,
      gatewayId: named.id,
      body: {
        name: "Expired Token",
        subjectType: "heartbeat_run",
        subjectId: randomUUID(),
        clientLabel: "Expired",
        ownerNote: "",
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    expect(expiredTok.id).toBeTruthy();
    await gateway.cleanupExpiredSessions({ now: new Date() });

    await expect(
      createAssignedMcpTools({
        gateway,
        gatewayPublicId: named.gatewayPublicId,
        bearerToken: tok1.token,
        companyId: f.company.id,
        agentId: f.agent.id,
        issueId: f.issue.id,
        expectedAssignmentDigest: digest,
      }),
    ).rejects.toMatchObject({ status: 401 });

    // Fresh runner (after first.close() + Run 1 token revocation) with rotated tok2 hits the digest-indexed cache.
    const warmStart = performance.now();
    const second = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok2.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      expectedAssignmentDigest: digest,
    });
    const warmMs = performance.now() - warmStart;
    expect(second.cacheMeta).toEqual({ cacheHit: true });
    expect(second.definitions().length).toBe(firstDefs.length);
    second.close();

    // Different issueId with same company + gateway + digest must NOT reuse f.issue.id's catalog.
    const otherIssue = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok2.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: randomUUID(),
      expectedAssignmentDigest: digest,
    });
    expect(otherIssue.cacheMeta).toMatchObject({ cacheHit: false, missReason: "no_digest_entry" });
    otherIssue.close();

    // Fail-closed: changing healthStatus (e.g. ok -> missing_secret or back) MUST invalidate
    // because connectedMcpConnectionFilter excludes unhealthy shared connections.
    await db
      .update(toolConnections)
      .set({ healthStatus: "missing_secret", updatedAt: new Date() })
      .where(eq(toolConnections.companyId, f.company.id));
    const afterHealthDrop = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok2.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      expectedAssignmentDigest: digest,
    });
    expect(afterHealthDrop.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:update:tool_connections",
    });
    afterHealthDrop.close();
    await db
      .update(toolConnections)
      .set({ healthStatus: "ok", updatedAt: new Date() })
      .where(eq(toolConnections.companyId, f.company.id));
    const afterHealthRecover = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok2.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      expectedAssignmentDigest: digest,
    });
    expect(afterHealthRecover.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:update:tool_connections",
    });
    afterHealthRecover.close();

    // Fail-closed: setting revokedAt != null inside the guard MUST still invalidate.
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(async () => {
      await db
        .update(connectionGrants)
        .set({ status: "active", revokedAt: new Date(), updatedAt: new Date() })
        .where(eq(connectionGrants.companyId, f.company.id));
    });
    const afterGuardedRevokedAt = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok2.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      expectedAssignmentDigest: digest,
    });
    expect(afterGuardedRevokedAt.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:update:connection_grants",
    });
    afterGuardedRevokedAt.close();

    // Fail-closed: a grant transitioning to needs_reauthorization MUST invalidate the
    // digest cache even if called inside the background-refresh guard.
    await withIgnoredAssignedMcpBackgroundRefreshInvalidation(async () => {
      await db
        .update(connectionGrants)
        .set({ status: "needs_reauthorization", updatedAt: new Date() })
        .where(eq(connectionGrants.companyId, f.company.id));
    });
    const afterReauthRequired = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: named.gatewayPublicId,
      bearerToken: tok2.token,
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      expectedAssignmentDigest: digest,
    });
    expect(afterReauthRequired.cacheMeta).toMatchObject({
      cacheHit: false,
      missReason: "no_digest_entry",
      lastInvalidatedBy: "local:update:connection_grants",
    });
    afterReauthRequired.close();

    console.log(`[assigned-mcp-digest-cache-bench] cold=${coldMs.toFixed(1)}ms -> warm=${warmMs.toFixed(1)}ms`);

    // Revoking tok2 fails closed even when the catalog is warm in cache.
    await db
      .update(toolMcpGatewayTokens)
      .set({ revokedAt: new Date() })
      .where(eq(toolMcpGatewayTokens.id, tok2.id));
    await expect(
      createAssignedMcpTools({
        gateway,
        gatewayPublicId: named.gatewayPublicId,
        bearerToken: tok2.token,
        companyId: f.company.id,
        agentId: f.agent.id,
        issueId: f.issue.id,
        expectedAssignmentDigest: digest,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });
});
