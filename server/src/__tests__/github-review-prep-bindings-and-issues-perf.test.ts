import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentTaskSessions,
  authUsers,
  chatActions,
  chatDeliveries,
  chatGitHubReviews,
  companies,
  createDb,
  dotAgentBindings,
  dotRunnerAssignments,
  heartbeatRuns,
  issues,
  mcpEventSubscriptions,
  mcpOauthClients,
  mcpOauthGrants,
  museAgentBindings,
  type Db,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureReviewWaitQueries, seedGitHubReviewCheck, type CapturedReviewWaitQuery } from "./helpers/github-review-wait.js";
import { githubReviewCheckState } from "../services/chat-channels/github/review-check-state.js";
import { heldInterruptedPreparationWhere, settleHeldInterruptedPreparation } from "../services/interrupted-preparation-hold-settlement.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { dotRunnerBroker } from "../modules/external-agents/dot.js";
import { museExternalAgents } from "../modules/external-agents/muse.js";
import { isCanonicalUuid, textAsUuid } from "../database-id-filter.js";

function planHasSeqScanOn(plan: unknown, relationName: string): boolean {
  if (!plan || typeof plan !== "object") return false;
  if (Array.isArray(plan)) return plan.some((item) => planHasSeqScanOn(item, relationName));
  const node = plan as Record<string, unknown>;
  if (node["Node Type"] === "Seq Scan" && node["Relation Name"] === relationName) return true;
  return Object.values(node).some((value) => planHasSeqScanOn(value, relationName));
}

function planHasIndexScanOn(plan: unknown, relationName: string): boolean {
  if (!plan || typeof plan !== "object") return false;
  if (Array.isArray(plan)) return plan.some((item) => planHasIndexScanOn(item, relationName));
  const node = plan as Record<string, unknown>;
  const nodeType = node["Node Type"];
  if (
    (nodeType === "Index Scan" || nodeType === "Index Only Scan") &&
    node["Relation Name"] === relationName
  ) {
    return true;
  }
  return Object.values(node).some((value) => planHasIndexScanOn(value, relationName));
}

describe("githubReviewCheckState, heldInterruptedPreparationWhere, bindingForAgent, and issues PK lookups", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("l3-github-prep-bindings-");
      db = createDb(temporary.connectionString);
    }
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("reuses prepared statements in githubReviewCheckState and skips unused chat_deliveries lookup when review exists", async () => {
    const f = await seedGitHubReviewCheck(db);
    await db.update(chatGitHubReviews).set({ runId: f.wakeRunId, state: "running" }).where(eq(chatGitHubReviews.id, f.reviewId));

    // Warm prepared statements on db.
    const first = await githubReviewCheckState(db, f.action);
    expect(first).toMatchObject({ disposition: "publish", state: "running", status: "in_progress" });

    // Repeat call must build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      const second = await githubReviewCheckState(db, f.action);
      expect(second).toMatchObject({ disposition: "publish", state: "running", status: "in_progress" });
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }

    // When a review with runId exists, chat_deliveries must not be queried at all.
    const queriesWithReview: CapturedReviewWaitQuery[] = [];
    await githubReviewCheckState(captureReviewWaitQueries(db, queriesWithReview), f.action);
    expect(queriesWithReview.some((q) => q.sql.includes('"chat_deliveries"'))).toBe(false);

    // When no review exists and the action was admitted, filtered delivery still maps to manual_required.
    const filteredDeliveryId = randomUUID();
    const filteredEvent = { ...f.event, deliveryId: filteredDeliveryId, headSha: "9".repeat(40) };
    await db.insert(chatDeliveries).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      providerEventId: filteredDeliveryId,
      deduplicationKey: filteredDeliveryId,
      eventKind: "message",
      state: "filtered",
      normalizedEvent: { githubAutomatic: { context: filteredEvent } },
    });
    const [filteredAction] = await db.insert(chatActions).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      kind: "github_review_check",
      providerActionId: `github_review_check:${filteredDeliveryId}`,
      payload: { event: filteredEvent, admitted: true, runtimeGeneration: 0 },
    }).returning();
    expect(await githubReviewCheckState(db, filteredAction!)).toMatchObject({
      disposition: "publish",
      state: "manual_required",
      status: "completed",
    });

    // When no review exists and admitted is false, chat_deliveries is skipped and state is still manual_required.
    const unadmittedAction = {
      ...filteredAction!,
      payload: { ...filteredAction!.payload, admitted: false },
    };
    const queriesUnadmitted: CapturedReviewWaitQuery[] = [];
    const unadmittedState = await githubReviewCheckState(captureReviewWaitQueries(db, queriesUnadmitted), unadmittedAction);
    expect(unadmittedState).toMatchObject({ disposition: "publish", state: "manual_required", status: "completed" });
    expect(queriesUnadmitted.some((q) => q.sql.includes('"chat_deliveries"'))).toBe(false);
  });

  it("reuses prepared statements for heldInterruptedPreparationWhere, runKind, and issue lock ownership kinds with literal predicates", async () => {
    // Verify heldInterruptedPreparationWhere uses literal constants (0 bound parameters).
    const whereSql = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(heldInterruptedPreparationWhere()).toSQL();
    expect(whereSql.params).toEqual([]);
    expect(whereSql.sql).toContain("'interrupted', 'failed'");
    expect(whereSql.sql).toContain("'legacy'");
    expect(whereSql.sql).toContain("'preparing'");

    const heldKind = OWNABLE_KINDS.find((k) => k.id === "legacy_interrupted_preparation_hold")!;
    const leaseKind = OWNABLE_KINDS.find((k) => k.id === "legacy_controller_lease")!;
    const execLockKind = OWNABLE_KINDS.find((k) => k.id === "issue_execution_lock")!;
    const checkoutLockKind = OWNABLE_KINDS.find((k) => k.id === "issue_checkout_lock")!;

    // Warm prepared statements on db.
    await heldKind.listInProgress!(db, 20, 0);
    await leaseKind.listInProgress!(db, 20, 0);
    await execLockKind.listInProgress!(db, 20, 0);
    await checkoutLockKind.listInProgress!(db, 20, 0);
    const missingRecord = {
      recordId: randomUUID(),
      companyId: randomUUID(),
      runId: randomUUID(),
      issueId: null,
      owner: { kind: "none" as const },
      updatedAt: new Date(),
    };
    await settleHeldInterruptedPreparation(db, missingRecord, {
      now: new Date(),
      proof: { gone: true, reason: "owner_gone" } as never,
    });

    // Repeat calls build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      await heldKind.listInProgress!(db, 20, 0);
      await leaseKind.listInProgress!(db, 20, 0);
      await execLockKind.listInProgress!(db, 20, 0);
      await checkoutLockKind.listInProgress!(db, 20, 0);
      const settled = await settleHeldInterruptedPreparation(db, missingRecord, {
        now: new Date(),
        proof: { gone: true, reason: "owner_gone" } as never,
      });
      expect(settled).toEqual({ settled: false, reason: "no_longer_a_held_preparation" });
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("reuses prepared statements in dot and muse bindingForAgent for both hits and misses", async () => {
    const companyId = randomUUID();
    const dotAgentId = randomUUID();
    const museAgentId = randomUUID();
    const missingAgentId = randomUUID();
    const grantId = randomUUID();
    const dotBindingId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();

    const now = new Date();
    await db.insert(authUsers).values({
      id: "operator",
      name: "Operator",
      email: `operator-${companyId.slice(0, 8)}@paperclip.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
    await db.insert(companies).values({ id: companyId, name: "Binding Perf Co", issuePrefix: `BP${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: dotAgentId, companyId, name: "Dot Agent", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } },
      { id: museAgentId, companyId, name: "Muse Agent", adapterType: "paperclip_runner", adapterConfig: { provider: "muse" } },
      { id: missingAgentId, companyId, name: "Plain Agent", adapterType: "process" },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Dot Task", assigneeAgentId: dotAgentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: dotAgentId, nativeIssueId: issueId, status: "running" });
    await db.insert(mcpOauthClients).values({
      id: "client-1",
      name: "Dot",
      redirectUris: ["https://dot.test/callback"],
    }).onConflictDoNothing();
    await db.insert(mcpOauthGrants).values({
      id: grantId,
      companyId,
      userId: "operator",
      clientId: "client-1",
      resource: "https://paperclip.test/mcp/runner",
      purpose: "agent",
      agentId: dotAgentId,
      scopes: ["paperclip:agent"],
    });
    await db.insert(dotAgentBindings).values({
      id: dotBindingId,
      companyId,
      agentId: dotAgentId,
      operatorId: "operator",
      grantId,
      providerKind: "openai_dot",
      status: "ready",
      readyAt: new Date(),
    });
    await db.insert(mcpEventSubscriptions).values({
      id: `sub-${randomUUID()}`,
      companyId,
      grantId,
      name: "paperclip.dot.mailbox_updated",
      bindingId: dotBindingId,
      arguments: {},
      deliveryMaterial: {},
      verifiedAt: now,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
    await db.insert(dotRunnerAssignments).values({
      companyId,
      agentId: dotAgentId,
      bindingId: dotBindingId,
      bindingGeneration: 1,
      runId,
      normalizedSessionId: `session-${runId}`,
      turnId: `turn-${runId}`,
      controllerGeneration: 1,
      catalogDigest: "digest-1",
      status: "accepted",
      projection: {},
      acceptBy: new Date("2099-01-01T00:00:00.000Z"),
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
    await db.insert(museAgentBindings).values({
      companyId,
      agentId: museAgentId,
      operatorId: "operator",
      generation: 1,
      status: "ready",
      pairedAt: new Date(),
      receiverContactAt: new Date(),
      verifiedReplyAt: new Date(),
    });

    const dotBroker = dotRunnerBroker(db);
    const museBroker = museExternalAgents(db);

    // Warm prepared statements for hits and misses.
    const dotHit = await dotBroker.bindingForAgent(companyId, dotAgentId);
    expect(dotHit).toMatchObject({
      id: dotBindingId,
      status: "ready",
      subscriptionVerified: true,
      wakeVerified: true,
      assignment: { runId, status: "accepted" },
    });
    expect(await dotBroker.bindingForAgent(companyId, missingAgentId)).toBeNull();
    const museMiss = await museBroker.bindingForAgent(companyId, missingAgentId);
    expect(museMiss).toBeNull();
    const museHit = await museBroker.bindingForAgent(companyId, museAgentId);
    expect(museHit).toMatchObject({ status: "ready", paired: true, receiverDetected: true, backgroundReplyVerified: true });

    // Repeat calls to dot bindingForAgent (hit + miss) and muse bindingForAgent (miss) build 0 new Drizzle select ASTs.
    const selectSpy = vi.spyOn(db, "select");
    try {
      const dotHit2 = await dotBroker.bindingForAgent(companyId, dotAgentId);
      expect(dotHit2).toMatchObject({ id: dotBindingId, subscriptionVerified: true, wakeVerified: true });
      expect(await dotBroker.bindingForAgent(companyId, missingAgentId)).toBeNull();
      expect(await museBroker.bindingForAgent(companyId, missingAgentId)).toBeNull();
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("uses issues_pkey index instead of Seq Scan when joining or filtering issues.id against text keys", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const targetIssueId = randomUUID();
    const targetRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Issues Index Co", issuePrefix: `II${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "process" });
    await db.insert(issues).values({
      id: targetIssueId,
      companyId,
      title: "Target Issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.$client.unsafe(
      `insert into issues (company_id, title, status)
       select $1::uuid, 'Bulk Issue ' || g, 'done'
       from generate_series(1, 600) g`,
      [companyId],
    );
    await db.insert(heartbeatRuns).values({
      id: targetRunId,
      companyId,
      agentId,
      nativeIssueId: targetIssueId,
      status: "running",
      contextSnapshot: { issueId: targetIssueId },
    });
    await db.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "process",
      taskKey: targetIssueId,
      goalDesiredState: "active",
      goalStatus: "active",
    });
    await db.$client.unsafe("analyze issues");
    await db.$client.unsafe("analyze heartbeat_runs");
    await db.$client.unsafe("analyze agent_task_sessions");

    expect(isCanonicalUuid(targetIssueId)).toBe(true);
    expect(isCanonicalUuid(targetIssueId.toUpperCase())).toBe(false);
    expect(isCanonicalUuid("default")).toBe(false);
    expect(isCanonicalUuid("plugin:foo:bar")).toBe(false);

    // 0. Baseline proof: casting issues.id::text = $1 defeats the PK index and forces a Seq Scan on issues.
    const castQuery = db.select().from(issues).where(sql`${issues.id}::text = ${targetIssueId}`).toSQL();
    const [castPlan] = await db.$client.unsafe(`explain (format json) ${castQuery.sql}`, castQuery.params as never[]);
    expect(planHasSeqScanOn(castPlan, "issues")).toBe(true);

    // 1. Direct PK lookup with eq(issues.id, taskKey) uses PK/unique index (no Seq Scan).
    const pkQuery = db.select().from(issues).where(and(eq(issues.id, targetIssueId), eq(issues.companyId, companyId))).toSQL();
    const [pkPlan] = await db.$client.unsafe(`explain (format json) ${pkQuery.sql}`, pkQuery.params as never[]);
    expect(planHasSeqScanOn(pkPlan, "issues")).toBe(false);
    expect(planHasIndexScanOn(pkPlan, "issues")).toBe(true);

    // 2. Join with eq(issues.id, textAsUuid(agentTaskSessions.taskKey)) uses index scan (no Seq Scan on issues).
    const sessionJoinQuery = db
      .select({ id: agentTaskSessions.id, issueId: agentTaskSessions.taskKey })
      .from(agentTaskSessions)
      .innerJoin(
        issues,
        and(
          eq(issues.id, textAsUuid(agentTaskSessions.taskKey)),
          eq(issues.companyId, agentTaskSessions.companyId),
          eq(issues.assigneeAgentId, agentTaskSessions.agentId),
        ),
      )
      .where(and(eq(agentTaskSessions.goalDesiredState, "active"), eq(agentTaskSessions.goalStatus, "active")))
      .toSQL();
    const [sessionJoinPlan] = await db.$client.unsafe(
      `explain (format json) ${sessionJoinQuery.sql}`,
      sessionJoinQuery.params as never[],
    );
    expect(planHasSeqScanOn(sessionJoinPlan, "issues")).toBe(false);
    expect(planHasIndexScanOn(sessionJoinPlan, "issues")).toBe(true);

    // 3. Left join from heartbeatRuns with eq(issues.id, textAsUuid(...)) uses index scan (no Seq Scan on issues).
    const runJoinQuery = db
      .select({ runId: heartbeatRuns.id, workMode: issues.workMode })
      .from(heartbeatRuns)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, heartbeatRuns.companyId),
          eq(issues.id, textAsUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)),
        ),
      )
      .where(and(eq(heartbeatRuns.id, targetRunId), eq(heartbeatRuns.companyId, companyId)))
      .toSQL();
    const [runJoinPlan] = await db.$client.unsafe(`explain (format json) ${runJoinQuery.sql}`, runJoinQuery.params as never[]);
    expect(planHasSeqScanOn(runJoinPlan, "issues")).toBe(false);
    expect(planHasIndexScanOn(runJoinPlan, "issues")).toBe(true);

    // 4. Partial indexes on execution_run_id / checkout_run_id serve ownership_registry issue lock queries without Seq Scan.
    const execLockQuery = db.select({ id: issues.id }).from(issues).where(sql`${issues.executionRunId} is not null`).limit(201).toSQL();
    const [execLockPlan] = await db.$client.unsafe(`explain (format json) ${execLockQuery.sql}`, execLockQuery.params as never[]);
    expect(planHasSeqScanOn(execLockPlan, "issues")).toBe(false);
    expect(planHasIndexScanOn(execLockPlan, "issues")).toBe(true);
  });
});
