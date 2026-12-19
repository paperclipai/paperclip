import { randomUUID } from "node:crypto";
import {
  agents,
  agentWakeupRequests,
  chatConversations,
  chatEndpoints,
  companies,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { getExecutionBlocker, listExecutionBlockersForIssues } from "../services/execution-blocker.js";
import {
  getConversationOwnershipBlocker,
  listConversationOwnershipBlockers,
} from "../services/conversation-continuation.js";
import { effectiveReconciliationHoldPredicate } from "../services/pre-dispatch-execution-evidence.js";
import { unreconciledNativeExportRowCandidateSql } from "../services/execution-blocker-candidates.js";
import { createHeartbeatRunControl } from "../services/heartbeat/run-control.js";
import { callbacks } from "../services/heartbeat/__tests__/run-control-fixtures.js";
import { settleSlackConversation } from "../services/slack-conversation-lifecycle.js";

vi.mock("../services/slack-conversation-lifecycle.js", () => ({
  settleSlackConversation: vi.fn(async () => undefined),
}));

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("execution blockers, conversation ownership, and releaseIssueExecutionAndPromote prepared statements", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("l4-exec-blockers-prep-");
      db = createDb(temporary.connectionString);
    }
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seedCompanyAndAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Perf Co", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Perf Agent", adapterType: "codex_local", status: "active" });
    return { companyId, agentId };
  }

  it("emits literal SQL constants for effectiveReconciliationHoldPredicate and unreconciledNativeExportRowCandidateSql", () => {
    const effective = db.select({ id: issueRecoveryActions.id })
      .from(issueRecoveryActions)
      .where(effectiveReconciliationHoldPredicate())
      .toSQL();
    expect(effective.params).toEqual([]);
    expect(effective.sql).toContain("'active', 'escalated'");

    const exportCandidate = db.select({ id: issueRecoveryActions.id })
      .from(issueRecoveryActions)
      .where(unreconciledNativeExportRowCandidateSql())
      .toSQL();
    expect(exportCandidate.params).toEqual([]);
    expect(exportCandidate.sql).toContain("'active', 'escalated'");
    expect(exportCandidate.sql).toContain("'new_source_execution_path'");
  });

  it("reuses prepared statements and skips issues query on unblocked getExecutionBlocker and listExecutionBlockersForIssues", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId1 = randomUUID();
    const issueId2 = randomUUID();
    await db.insert(issues).values([
      { id: issueId1, companyId, title: "Healthy 1", status: "todo", assigneeAgentId: agentId },
      { id: issueId2, companyId, title: "Healthy 2", status: "todo", assigneeAgentId: agentId },
    ]);

    // Warm single and multi shapes.
    expect(await getExecutionBlocker(db, companyId, issueId1)).toBeNull();
    expect([...(await listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2])).values()]).toEqual([null, null]);

    // Repeat calls must build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      expect(await getExecutionBlocker(db, companyId, issueId1)).toBeNull();
      const batch = await listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2]);
      expect(batch.get(issueId1)).toBeNull();
      expect(batch.get(issueId2)).toBeNull();
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }

    // Unblocked calls must not query the issues table at all (only recovery actions + ownership).
    const singleCapture = await captureClientQueries(db, () => getExecutionBlocker(db, companyId, issueId1));
    expect(singleCapture.queries).toHaveLength(2);
    expect(singleCapture.queries.some((q) => q.query.includes('from "issues"'))).toBe(false);

    const multiCapture = await captureClientQueries(db, () => listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2]));
    expect(multiCapture.queries).toHaveLength(2);
    expect(multiCapture.queries.some((q) => q.query.includes('from "issues"'))).toBe(false);
  });

  it("reuses prepared statements across blocked getExecutionBlocker and listExecutionBlockersForIssues with SQL verification, wakeups, saved comments, and chat bindings", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId1 = randomUUID();
    const issueId2 = randomUUID();
    await db.insert(issues).values([
      { id: issueId1, companyId, title: "Blocked 1", status: "blocked", assigneeAgentId: agentId },
      { id: issueId2, companyId, title: "Blocked 2", status: "blocked", assigneeAgentId: agentId },
    ]);

    const [run1, run2] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        status: "failed",
        runtimeMode: "legacy",
        startedAt: new Date("2020-01-01T00:00:00Z"),
        finishedAt: new Date("2020-01-01T00:01:00Z"),
        errorCode: "adapter_failed",
        error: "Run 1 failed",
        contextSnapshot: { issueId: issueId1 },
        runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
      },
      {
        companyId,
        agentId,
        status: "failed",
        runtimeMode: "legacy",
        startedAt: new Date("2020-01-01T00:02:00Z"),
        finishedAt: new Date("2020-01-01T00:03:00Z"),
        errorCode: "adapter_failed",
        error: "Run 2 failed",
        contextSnapshot: { issueId: issueId2 },
        runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
      },
    ]).returning();

    const [action1, action2] = await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: issueId1,
        kind: "active_run_watchdog",
        cause: "legacy_execution_requires_reconciliation",
        fingerprint: run1!.id,
        status: "active",
        nextAction: "Inspect run 1.",
        evidence: { runId: run1!.id },
      },
      {
        companyId,
        sourceIssueId: issueId2,
        kind: "active_run_watchdog",
        cause: "legacy_execution_requires_reconciliation",
        fingerprint: run2!.id,
        status: "active",
        nextAction: "Inspect run 2.",
        evidence: { runId: run2!.id },
      },
    ]).returning();

    const [comment1] = await db.insert(issueComments).values({
      companyId,
      issueId: issueId1,
      authorType: "user",
      authorUserId: "user-1",
      body: "Saved follow-up message",
    }).returning();

    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      status: "deferred_issue_execution",
      payload: { issueId: issueId1, commentId: comment1!.id },
    });

    const [app] = await db.insert(toolApplications).values({
      companyId,
      name: "Chat",
      applicationKey: randomUUID(),
      type: "chat",
    }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId,
      applicationId: app!.id,
      name: "Slack",
      uid: randomUUID(),
      transport: "chat_sdk",
      connectionPurpose: "channel",
      status: "active",
      enabled: true,
    }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({
      companyId,
      connectionId: conn!.id,
      assignedAgentId: agentId,
      provider: "slack",
      publicId: randomUUID(),
      status: "active",
    }).returning();
    await db.insert(chatConversations).values({
      companyId,
      endpointId: endpoint!.id,
      issueId: issueId1,
      externalConversationId: "C-1",
      externalThreadId: `T-${companyId.slice(0, 8)}`,
      externalLabel: "Perf",
      state: "active",
    });

    // Warm single, multi, and restoreHoldsOnly shapes.
    const firstSingle = await getExecutionBlocker(db, companyId, issueId1);
    expect(firstSingle).toMatchObject({
      recoveryActionId: action1!.id,
      runId: run1!.id,
      savedMessageCount: 1,
      canRetry: false,
    });
    const firstBatch = await listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2]);
    expect(firstBatch.get(issueId1)).toEqual(firstSingle);
    expect(firstBatch.get(issueId2)).toMatchObject({
      recoveryActionId: action2!.id,
      runId: run2!.id,
      savedMessageCount: 0,
      canRetry: true,
    });
    await listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2], { restoreHoldsOnly: true });

    // Repeat calls must build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      const secondSingle = await getExecutionBlocker(db, companyId, issueId1);
      expect(secondSingle).toEqual(firstSingle);
      const secondBatch = await listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2]);
      expect(secondBatch.get(issueId1)).toEqual(firstSingle);
      expect(secondBatch.get(issueId2)).toEqual(firstBatch.get(issueId2));
      const restoreOnly = await listExecutionBlockersForIssues(db, companyId, [issueId1, issueId2], { restoreHoldsOnly: true });
      expect(restoreOnly.get(issueId1)).toBeNull();
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("reuses prepared statements across listConversationOwnershipBlockers and getConversationOwnershipBlocker shapes", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId1 = randomUUID();
    const issueId2 = randomUUID();
    await db.insert(issues).values([
      { id: issueId1, companyId, title: "Owned 1", status: "in_progress", assigneeAgentId: agentId },
      { id: issueId2, companyId, title: "Owned 2", status: "in_progress", assigneeAgentId: agentId },
    ]);

    // Ambiguous run (no runnerProfileJson.adapterDispatch) that requires adapter.invoke event lookup + unsettled lease.
    const [run1] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      nativeIssueId: issueId1,
      status: "failed",
      runtimeMode: "legacy",
      startedAt: new Date("2020-01-01T00:00:00Z"),
      finishedAt: new Date("2020-01-01T00:01:00Z"),
      contextSnapshot: { issueId: issueId1 },
    }).returning();
    await db.insert(heartbeatRunEvents).values({
      companyId,
      runId: run1!.id,
      agentId,
      seq: 1,
      eventType: "adapter.invoke",
      payload: { adapterType: "codex_local" },
    });
    await db.insert(environmentLeases).values({
      companyId,
      issueId: issueId1,
      heartbeatRunId: run1!.id,
      leasePolicy: "ephemeral",
      status: "active",
      provider: "local",
    });

    // Warm single_uuid, multi_uuid, single_ctx, multi_ctx, and invokeRunIds statements.
    const firstSingle = await getConversationOwnershipBlocker(db, companyId, issueId1);
    expect(firstSingle).toMatchObject({ runId: run1!.id, agentId, cause: "execution_owner_active" });
    const firstMulti = await listConversationOwnershipBlockers(db, companyId, [issueId1, issueId2]);
    expect(firstMulti.get(issueId1)).toEqual(firstSingle);
    expect(firstMulti.get(issueId2)).toBeUndefined();
    expect((await listConversationOwnershipBlockers(db, companyId, ["non-uuid-1"])).size).toBe(0);
    expect((await listConversationOwnershipBlockers(db, companyId, ["non-uuid-1", "non-uuid-2"])).size).toBe(0);

    // Repeat calls across all shapes must build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      expect(await getConversationOwnershipBlocker(db, companyId, issueId1)).toEqual(firstSingle);
      const secondMulti = await listConversationOwnershipBlockers(db, companyId, [issueId1, issueId2]);
      expect(secondMulti.get(issueId1)).toEqual(firstSingle);
      expect((await listConversationOwnershipBlockers(db, companyId, ["non-uuid-1"])).size).toBe(0);
      expect((await listConversationOwnershipBlockers(db, companyId, ["non-uuid-1", "non-uuid-2"])).size).toBe(0);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("reuses prepared statements in releaseIssueExecutionAndPromote", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Release task", status: "in_progress", assigneeAgentId: agentId });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      nativeIssueId: issueId,
      status: "succeeded",
      runtimeMode: "legacy",
      contextSnapshot: { issueId },
    }).returning();

    const deps = callbacks(db);
    const control = createHeartbeatRunControl(db, deps);
    vi.mocked(settleSlackConversation).mockClear();

    // Warm both prepared statements.
    await control.releaseIssueExecutionAndPromote(run!);
    expect(deps.wakeQueue.releaseIssueExecution).toHaveBeenCalledTimes(1);
    expect(settleSlackConversation).toHaveBeenCalledWith(db, companyId, issueId);

    // Repeat call must build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      await control.releaseIssueExecutionAndPromote(run!);
      expect(deps.wakeQueue.releaseIssueExecution).toHaveBeenCalledTimes(2);
      expect(settleSlackConversation).toHaveBeenCalledTimes(2);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });
});
