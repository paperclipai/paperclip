import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  chatConversations,
  chatEndpoints,
  companyMemberships,
  heartbeatRuns,
  issueComments,
  issues,
  projects,
  toolApplications,
  toolConnections,
  toolPolicies,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import * as connectorRuntime from "../services/connector-runtime.js";
import { bindHeartbeatRunnerHomeMode } from "../services/heartbeat/execution-configuration.js";
import { prefetchHeartbeatWarmExecutionConfiguration } from "../services/heartbeat/warm-prepare-speculation.js";
import { WarmTurnPrepareCache } from "../services/heartbeat/warm-turn-prepare-cache.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { createWarmTurnPrepareTestHarness, type WarmTurnPrepareFixture } from "./helpers/warm-turn-prepare-cache-fixture.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("Agent-scoped pre-compiled runtime snapshots on brand-new tasks", () => {
  let harness: Awaited<ReturnType<typeof createWarmTurnPrepareTestHarness>>;

  beforeAll(async () => {
    harness = await createWarmTurnPrepareTestHarness("warm-agent-snapshots-");
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function insertNewIssue(
    f: WarmTurnPrepareFixture,
    issueNumber: number,
    overrides?: {
      title?: string;
      description?: string;
      projectId?: string;
      assigneeAgentId?: string;
      responsibleUserId?: string;
    },
  ): Promise<WarmTurnPrepareFixture> {
    const issueId = randomUUID();
    const projectId = overrides?.projectId ?? f.projectId;
    const agentId = overrides?.assigneeAgentId ?? f.agentId;
    const userId = overrides?.responsibleUserId ?? f.userId;
    await harness.db.insert(issues).values({
      id: issueId,
      companyId: f.companyId,
      projectId,
      title: overrides?.title ?? `Brand-new task #${issueNumber}`,
      description: overrides?.description ?? `Independent task body #${issueNumber}`,
      status: "todo",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
      issueNumber,
    });
    return { ...f, issueId, projectId, agentId, userId };
  }

  it("populates agent-scoped snapshot on Task #1 and hits on brand-new Task #2 (plus speculative prefetch and Turn 2)", async () => {
    const task1 = await harness.seedFixture();
    const task2 = await insertNewIssue(task1, 2, {
      description: "Completely different task description without skill mentions",
    });
    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    const run1 = await harness.runPrepare(task1, cache);
    expect(run1.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    expect(cache.agentSnapshotSize).toBe(1);
    connectorSpy.mockClear();

    const [agent] = await harness.db.select().from(agents).where(eq(agents.id, task2.agentId));
    const [prefetchRun] = await harness.db.insert(heartbeatRuns).values({
      companyId: task2.companyId,
      agentId: task2.agentId,
      issueId: task2.issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: { issueId: task2.issueId },
    }).returning();
    const prefetched = prefetchHeartbeatWarmExecutionConfiguration(harness.db, {
      run: prefetchRun!,
      agent: agent!,
      issueId: task2.issueId,
      context: { issueId: task2.issueId },
      responsibleUserId: task2.userId,
      acceptedPlanContinuationWake: false,
      taskProjectContext: null,
      routineEnvContext: { routineId: null, env: null },
      sourceWorkspaceConfig: agent!.adapterConfig as Record<string, unknown>,
      aiBinding: undefined,
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false,
        explicitTaskDirectory: false,
        requestedExecutionWorkspaceMode: "agent_default" as const,
      },
      environment: {
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        persistedNativeExecutionInput: null,
      },
      warmPrepareCache: cache,
      bindHomeMode: bindHeartbeatRunnerHomeMode,
    });
    expect(prefetched).not.toBeNull();

    const run2 = await harness.runPrepare(task2, cache, { prefetchedWarm: prefetched });
    expect(run2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    expect(cache.size).toBe(2);
    if (run2.prepared.prepared) {
      const lookupSpan = run2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(lookupSpan?.attributes).toMatchObject({ outcome: "hit", reason: "hit_agent_snapshot" });
    }

    const run2Turn2 = await harness.runPrepare(task2, cache);
    expect(run2Turn2.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    if (run2Turn2.prepared.prepared) {
      const lookupSpan = run2Turn2.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(lookupSpan?.attributes).toMatchObject({ outcome: "hit", reason: "hit" });
    }
  });

  it("never shares agent-scoped snapshots across different companies, agents, acting users, or projects", async () => {
    const task1 = await harness.seedFixture();
    const otherCompanyTask = await harness.seedFixture();
    const otherAgentId = randomUUID();
    await harness.db.insert(agents).values({
      id: otherAgentId,
      companyId: task1.companyId,
      name: "Second Agent",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: { provider: "codex", model: "agent-model", paperclipSkillSync: { desiredSkills: [] } },
      runtimeConfig: {},
    });
    const otherAgentTask = await insertNewIssue(task1, 2, { assigneeAgentId: otherAgentId });

    const otherUserId = `other-user-${randomUUID()}`;
    await harness.db.insert(authUsers).values({
      id: otherUserId,
      name: "Second User",
      email: `${otherUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await harness.db.insert(companyMemberships).values({
      companyId: task1.companyId,
      principalId: otherUserId,
      principalType: "user",
      status: "active",
      membershipRole: "member",
    });
    const otherUserTask = await insertNewIssue(task1, 3, { responsibleUserId: otherUserId });

    const otherProjectId = randomUUID();
    await harness.db.insert(projects).values({
      id: otherProjectId,
      companyId: task1.companyId,
      name: "Second Project",
    });
    const otherProjectTask = await insertNewIssue(task1, 4, { projectId: otherProjectId });

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await harness.runPrepare(task1, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    connectorSpy.mockClear();

    for (const isolatedTask of [otherCompanyTask, otherAgentTask, otherUserTask]) {
      const res = await harness.runPrepare(isolatedTask, cache);
      expect(res.prepared.prepared).toBe(true);
      expect(connectorSpy).toHaveBeenCalledTimes(1);
      if (res.prepared.prepared) {
        const lookupSpan = res.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
        expect(lookupSpan?.attributes).toMatchObject({ outcome: "miss", reason: "no_entry" });
      }
      connectorSpy.mockClear();
    }

    const otherProjectRes = await harness.runPrepare(otherProjectTask, cache);
    expect(otherProjectRes.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (otherProjectRes.prepared.prepared) {
      const lookupSpan = otherProjectRes.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(lookupSpan?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_scope_mismatch",
      });
    }
  });

  it("fails closed on issue-specific overrides (skill mentions, issue profile bindings, chat conversations) without evicting the agent snapshot", async () => {
    const task1 = await harness.seedFixture();
    const skillMentionTask = await insertNewIssue(task1, 2, {
      description: "Run [custom](skill://00000000-0000-0000-0000-000000000001) here",
    });
    const issueBindingTask = await insertNewIssue(task1, 3);
    const [issueProfile] = await harness.db.insert(toolProfiles).values({
      companyId: task1.companyId,
      name: "Issue Scoped Profile",
      profileKey: `issue-profile-${issueBindingTask.issueId.slice(0, 8)}`,
    }).returning();
    await harness.db.insert(toolProfileBindings).values({
      companyId: task1.companyId,
      profileId: issueProfile!.id,
      targetType: "issue",
      targetId: issueBindingTask.issueId,
    });

    const chatTask = await insertNewIssue(task1, 4);
    const [chatApp] = await harness.db.insert(toolApplications).values({
      companyId: task1.companyId,
      name: "Chat App",
      type: "mcp_http",
    }).returning();
    const [chatConn] = await harness.db.insert(toolConnections).values({
      companyId: task1.companyId,
      applicationId: chatApp!.id,
      name: "Chat Conn",
      uid: `chat-conn-${randomUUID().slice(0, 8)}`,
      transport: "mcp_remote",
    }).returning();
    const [endpoint] = await harness.db.insert(chatEndpoints).values({
      companyId: task1.companyId,
      connectionId: chatConn!.id,
      provider: "slack",
      publicId: `ep-${randomUUID().slice(0, 8)}`,
      assignedAgentId: task1.agentId,
    }).returning();
    await harness.db.insert(chatConversations).values({
      companyId: task1.companyId,
      endpointId: endpoint!.id,
      externalConversationId: `C-${randomUUID().slice(0, 8)}`,
      externalThreadId: `1700000000.${randomUUID().slice(0, 6)}`,
      externalLabel: "#general",
      issueId: chatTask.issueId,
      state: "active",
    });

    const ordinaryTask5 = await insertNewIssue(task1, 5);

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await harness.runPrepare(task1, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.agentSnapshotSize).toBe(1);
    connectorSpy.mockClear();

    const rSkill = await harness.runPrepare(skillMentionTask, cache);
    expect(rSkill.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (rSkill.prepared.prepared) {
      const span = rSkill.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_skill_mentions",
      });
    }
    connectorSpy.mockClear();

    const rBinding = await harness.runPrepare(issueBindingTask, cache);
    expect(rBinding.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (rBinding.prepared.prepared) {
      const span = rBinding.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_profile_bindings",
      });
    }
    connectorSpy.mockClear();

    const rChat = await harness.runPrepare(chatTask, cache);
    expect(rChat.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (rChat.prepared.prepared) {
      const span = rChat.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_chat_conversation",
      });
    }
    connectorSpy.mockClear();

    const rOrdinary = await harness.runPrepare(ordinaryTask5, cache);
    expect(rOrdinary.prepared.prepared).toBe(true);
    expect(connectorSpy).not.toHaveBeenCalled();
    if (rOrdinary.prepared.prepared) {
      const span = rOrdinary.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "hit", reason: "hit_agent_snapshot" });
    }
  });

  it("does not populate the agent-scoped snapshot from an issue with issue-targeted profile bindings and invalidates on agent policy mutation", async () => {
    const task1 = await harness.seedFixture();
    const [issueProfile] = await harness.db.insert(toolProfiles).values({
      companyId: task1.companyId,
      name: "Populating Issue Profile",
      profileKey: `pop-issue-${task1.issueId.slice(0, 8)}`,
    }).returning();
    await harness.db.insert(toolProfileBindings).values({
      companyId: task1.companyId,
      profileId: issueProfile!.id,
      targetType: "issue",
      targetId: task1.issueId,
    });
    const task2 = await insertNewIssue(task1, 2);
    const task3 = await insertNewIssue(task1, 3);

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await harness.runPrepare(task1, cache);
    expect(cache.size).toBe(1);
    expect(cache.agentSnapshotSize).toBe(0);
    connectorSpy.mockClear();

    await harness.runPrepare(task2, cache);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    expect(cache.agentSnapshotSize).toBe(1);
    connectorSpy.mockClear();

    const [agentProfile] = await harness.db.insert(toolProfiles).values({
      companyId: task1.companyId,
      name: "New Agent Policy",
      profileKey: `agent-policy-${task1.agentId.slice(0, 8)}`,
    }).returning();
    await harness.db.insert(toolProfileBindings).values({
      companyId: task1.companyId,
      profileId: agentProfile!.id,
      targetType: "agent",
      targetId: task1.agentId,
    });

    const r3 = await harness.runPrepare(task3, cache);
    expect(r3.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (r3.prepared.prepared) {
      const span = r3.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({ outcome: "miss", reason: "fingerprint_changed" });
    }
  });

  it("fails closed when a skill mention appears only in issue title or a non-wake comment, or when an enabled issue-scoped tool policy exists", async () => {
    const task1 = await harness.seedFixture();
    const titleSkillTask = await insertNewIssue(task1, 2, {
      title: "Use [skill](skill://00000000-0000-0000-0000-000000000002) for this",
      description: "Plain description",
    });
    const commentSkillTask = await insertNewIssue(task1, 3, {
      title: "Plain title",
      description: "Plain description",
    });
    await harness.db.insert(issueComments).values({
      companyId: task1.companyId,
      issueId: commentSkillTask.issueId,
      authorUserId: task1.userId,
      body: "Earlier comment mentioning [skill](skill://00000000-0000-0000-0000-000000000003)",
    });
    const policyTask = await insertNewIssue(task1, 4);

    const cache = new WarmTurnPrepareCache();
    const connectorSpy = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");

    await harness.runPrepare(task1, cache);
    expect(cache.agentSnapshotSize).toBe(1);
    connectorSpy.mockClear();

    const rTitle = await harness.runPrepare(titleSkillTask, cache);
    expect(rTitle.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (rTitle.prepared.prepared) {
      const span = rTitle.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_skill_mentions",
      });
    }
    connectorSpy.mockClear();

    const rComment = await harness.runPrepare(commentSkillTask, cache);
    expect(rComment.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (rComment.prepared.prepared) {
      const span = rComment.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_skill_mentions",
      });
    }
    connectorSpy.mockClear();

    await harness.db.insert(toolPolicies).values({
      companyId: task1.companyId,
      policyType: "require_approval",
      name: "Issue-scoped approval",
      priority: 100,
      enabled: true,
      selectors: { issueId: policyTask.issueId },
      config: {},
    });

    const rPolicy = await harness.runPrepare(policyTask, cache);
    expect(rPolicy.prepared.prepared).toBe(true);
    expect(connectorSpy).toHaveBeenCalledTimes(1);
    if (rPolicy.prepared.prepared) {
      const span = rPolicy.prepared.nativeRunnerPreparationSpans.find((s) => s.name === "warm_prepare_cache");
      expect(span?.attributes).toMatchObject({
        outcome: "miss",
        reason: "agent_snapshot_issue_override",
        detail: "issue_scoped_tool_policies",
      });
    }
  });

  it("reuses a matching checkout-overlapped early fingerprint prefetch with zero extra DB queries and falls back fail-closed on mismatch", async () => {
    const task1 = await harness.seedFixture();
    const task2 = await insertNewIssue(task1, 2);
    const task3 = await insertNewIssue(task1, 3);
    const cache = new WarmTurnPrepareCache();

    // Cold cache: startEarlyFingerprintPrefetch returns null and issues zero DB queries.
    const coldPrefetch = cache.startEarlyFingerprintPrefetch(harness.db, {
      key: { companyId: task1.companyId, agentId: task1.agentId, issueId: task1.issueId },
      selectedEnvironmentId: null,
      wakeCommentIds: [],
    });
    expect(coldPrefetch).toBeNull();

    // Populate agent snapshot via task1.
    const r1 = await harness.runPrepare(task1, cache);
    expect(r1.prepared.prepared).toBe(true);
    expect(cache.agentSnapshotSize).toBe(1);
    const [agentRow] = await harness.db.select().from(agents).where(eq(agents.id, task1.agentId));
    expect(agentRow).toBeDefined();
    const sharedPolicy = {
      trustPreset: { kind: "standard" as const, preset: "standard" as const, boundary: null, sourcePresets: {} },
      useIsolatedTaskDirectory: false,
      explicitTaskDirectory: false,
      requestedExecutionWorkspaceMode: "agent_default" as const,
    };

    // Start early prefetch for brand-new task2 (matching environment & wakeCommentIds).
    const earlyMatch = cache.startEarlyFingerprintPrefetch(harness.db, {
      key: { companyId: task2.companyId, agentId: task2.agentId, issueId: task2.issueId },
      selectedEnvironmentId: null,
      wakeCommentIds: [],
    });
    expect(earlyMatch).not.toBeNull();
    expect(earlyMatch!.scope).toBe("agent");
    await earlyMatch!.validationPromise;
    await earlyMatch!.availablePromise;

    // Consuming the matching early prefetch inside prefetchHeartbeatWarmExecutionConfiguration
    // must hit the agent snapshot with zero additional DB statements.
    const meter = meterDatabaseStatements(harness.db, harness.connectionString);
    try {
      const beforeMatch = meter.read();
      const speculation = prefetchHeartbeatWarmExecutionConfiguration(harness.db, {
        run: { ...r1.run, id: randomUUID(), contextSnapshot: { issueId: task2.issueId } },
        agent: agentRow!,
        issueId: task2.issueId,
        context: { issueId: task2.issueId },
        responsibleUserId: task2.userId,
        acceptedPlanContinuationWake: false,
        taskProjectContext: null,
        routineEnvContext: { routineId: null, env: null },
        sourceWorkspaceConfig: agentRow!.adapterConfig as Record<string, unknown>,
        aiBinding: undefined,
        policy: sharedPolicy,
        environment: {
          selectedEnvironmentId: null,
          selectedEnvironmentForConfig: null,
          persistedNativeExecutionInput: null,
        },
        warmPrepareCache: cache,
        earlyFingerprintPrefetch: earlyMatch,
        bindHomeMode: bindHeartbeatRunnerHomeMode,
      });
      expect(speculation).not.toBeNull();
      const consumed = await speculation!.consume();
      const afterMatch = meter.read();
      expect(consumed.lookup.hit).toBe(true);
      if (consumed.lookup.hit) expect(consumed.lookup.scope).toBe("agent");
      expect(afterMatch.statements - beforeMatch.statements).toBe(0);

      // Mismatched selectedEnvironmentId on early prefetch must fail closed and run a fresh DB query.
      const earlyMismatch = cache.startEarlyFingerprintPrefetch(harness.db, {
        key: { companyId: task3.companyId, agentId: task3.agentId, issueId: task3.issueId },
        selectedEnvironmentId: randomUUID(),
        wakeCommentIds: [],
      });
      expect(earlyMismatch).not.toBeNull();
      await earlyMismatch!.drain();

      const beforeMismatch = meter.read();
      const mismatchSpec = prefetchHeartbeatWarmExecutionConfiguration(harness.db, {
        run: { ...r1.run, id: randomUUID(), contextSnapshot: { issueId: task3.issueId } },
        agent: agentRow!,
        issueId: task3.issueId,
        context: { issueId: task3.issueId },
        responsibleUserId: task3.userId,
        acceptedPlanContinuationWake: false,
        taskProjectContext: null,
        routineEnvContext: { routineId: null, env: null },
        sourceWorkspaceConfig: agentRow!.adapterConfig as Record<string, unknown>,
        aiBinding: undefined,
        policy: sharedPolicy,
        environment: {
          selectedEnvironmentId: null,
          selectedEnvironmentForConfig: null,
          persistedNativeExecutionInput: null,
        },
        warmPrepareCache: cache,
        earlyFingerprintPrefetch: earlyMismatch,
        bindHomeMode: bindHeartbeatRunnerHomeMode,
      });
      expect(mismatchSpec).not.toBeNull();
      const consumedMismatch = await mismatchSpec!.consume();
      const afterMismatch = meter.read();
      expect(consumedMismatch.lookup.hit).toBe(true);
      expect(afterMismatch.statements - beforeMismatch.statements).toBeGreaterThanOrEqual(1);
    } finally {
      meter.uninstall();
    }
  });
});
