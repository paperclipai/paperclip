import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  completionContracts,
  createDb,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  statusDecisionEffects,
  statusDecisions,
  workAssessments,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import {
  CONTROL_PLANE_CONFORMANCE_RESULT,
  CONTROL_PLANE_CONFORMANCE_TERMINAL,
} from "../../vendor/paperclip-runner/testing.js";

vi.mock("../../telemetry.ts", () => ({
  getTelemetryClient: () => ({
    track: vi.fn(),
    hashPrivateRef: vi.fn((value: string) => `hashed:${value}`),
  }),
}));

vi.mock("../muse-runner-broker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../muse-runner-broker.js")>()),
  museRunnerBroker: () => ({
    reconcileTerminalAssignments: vi.fn(async () => undefined),
  }),
}));

import { meterDatabaseStatements } from "../../__tests__/helpers/database-statement-meter.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { nativePullRequestCompletionReferences } from "./native-pull-request-completion.js";
import { finalizeNativeRun } from "./native-run-finalizer.js";
import { commitNativeStatusDecision } from "./status-decision-committer.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION, type NativeStatusEffect } from "./status-arbiter.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("native-run-finalizer parallel pre-commit and post-commit execution", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("native-finalizer-parallel-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Native Finalizer Parallel Co",
      issuePrefix: `NF${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Parallel Finalizer Agent",
      adapterType: "paperclip_runner",
      status: "idle",
      adapterConfig: {},
      runtimeConfig: {},
    });
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedAndCompleteRun() {
    const issueId = randomUUID();
    const contractId = randomUUID();
    const runId = randomUUID();
    const sessionId = randomUUID();
    const runnerInstanceId = randomUUID();
    const contractSha256 = `contract-${contractId}`;
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Parallel finalizer fixture",
      status: "in_progress",
      assigneeAgentId: agentId,
      workMode: "standard",
    });
    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "parallel-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: {
        revision: "parallel-v1",
        objective: "Complete fixture",
        criteria: [{ id: "objective", requirement: "Complete the task" }],
      },
      canonicalSha256: contractSha256,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      nativeSessionId: sessionId,
      runnerInstanceId,
      completionContractId: contractId,
      completionContractSha256: contractSha256,
      contextSnapshot: { issueId },
    });
    const port = new PaperclipControlPlanePort(db, {
      companyId,
      issueId,
      runId,
      agentId,
      sessionId,
      completionContractId: contractId,
      completionContractSha256: contractSha256,
      sourceInstanceId: runnerInstanceId,
      controlPlaneSourceInstanceId: "parallel-test",
    });
    await port.openRun({
      identity: { runId, sessionId, companyId, issueId, agentId },
      backendKind: "mock",
      sourceInstanceId: runnerInstanceId,
    });
    await port.completeRun({
      result: CONTROL_PLANE_CONFORMANCE_RESULT,
      terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL,
      callerResultId: `${runId}:result`,
    });
    return { issueId, runId };
  }

  function wrapDbWithLatency(latencyMs: number) {
    let inFlight = 0;
    let maxConcurrent = 0;
    let selectCount = 0;
    const wrapBuilder = (obj: Record<string, unknown>): Record<string, unknown> =>
      new Proxy(obj, {
        get(bTarget, bProp, bReceiver) {
          if (bProp === "then" && typeof bTarget.then === "function") {
            return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
              selectCount += 1;
              inFlight += 1;
              if (inFlight > maxConcurrent) maxConcurrent = inFlight;
              return new Promise((resolve) => setTimeout(resolve, latencyMs))
                .then(() => Promise.resolve(bTarget))
                .finally(() => { inFlight -= 1; })
                .then(onFulfilled, onRejected);
            };
          }
          const val = Reflect.get(bTarget, bProp, bReceiver);
          if (typeof val === "function") {
            return (...fnArgs: unknown[]) => {
              const next = val.apply(bTarget, fnArgs);
              if (next && typeof next === "object") return wrapBuilder(next as Record<string, unknown>);
              return next;
            };
          }
          return val;
        },
      });
    const proxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) =>
            wrapBuilder((target.select as unknown as (...a: unknown[]) => Record<string, unknown>)(...args));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return {
      proxy,
      stats: () => ({ maxConcurrent, selectCount }),
    };
  }

  it("finalizes a live conversation without transferring its run context twice", async () => {
    const { issueId, runId } = await seedAndCompleteRun();
    const history = "x".repeat(256 * 1024);
    await db.update(issues).set({
      conversationAgentId: agentId, conversationUserId: "board-user", conversationState: "active",
      executionRunId: runId,
    }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({
      responsibleUserId: "board-user",
      contextSnapshot: { issueId, history },
    }).where(eq(heartbeatRuns.id, runId));

    const client = createDb(tempDb!.connectionString);
    const meter = meterDatabaseStatements(client, tempDb!.connectionString);
    try {
      const finalized = await finalizeNativeRun({ db: client, runId, workspaceFinalizeStatus: "succeeded" });
      const received = meter.read().bytesReceived;
      expect(finalized.phase).toBe("committed");
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run).toMatchObject({
        status: "running", nativePhase: "committed", finishedAt: null,
        resultJson: { finalizationReasonCode: "conversation_turn_finished", decisionId: finalized.decisionId },
      });
      expect(run?.contextSnapshot?.history).toBe(history);
      expect(received).toBeGreaterThan(0);
      expect(received).toBeLessThan(2 * history.length);
    } finally {
      meter.uninstall();
      await client.$client.end();
    }
  });

  it("checks the current PR source without transferring unused conversation context", async () => {
    const { issueId, runId } = await seedAndCompleteRun();
    const binding = { companyId, issueId, runId };
    const history = "x".repeat(128 * 1024);
    const report = { artifacts: [{ kind: "pull_request", ref: "https://github.com/example/project/pull/42" }] };
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId, history } }).where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({
      conversationAgentId: agentId, conversationUserId: "chat-user", conversationState: "active",
    }).where(eq(issues.id, issueId));

    const client = createDb(tempDb!.connectionString);
    const meter = meterDatabaseStatements(client, tempDb!.connectionString);
    try {
      expect(await nativePullRequestCompletionReferences(client, binding, report)).toEqual([]);
      const received = meter.read().bytesReceived;
      expect(received).toBeGreaterThan(0);
      expect(received).toBeLessThan(history.length);
      await expect(nativePullRequestCompletionReferences(client, { ...binding, runId: randomUUID() }, report))
        .rejects.toThrow("Pull request completion source is unavailable");
      await db.update(issues).set({
        conversationAgentId: null, conversationUserId: null, conversationState: null,
      }).where(eq(issues.id, issueId));
      expect(await nativePullRequestCompletionReferences(client, binding, report)).toMatchObject([
        { owner: "example", repo: "project", number: 42 },
      ]);
    } finally {
      meter.uninstall();
      await client.$client.end();
    }
  });

  it("parallelizes independent pre-commit reads while preserving atomic status, decision, effects, and activity", async () => {
    const { issueId, runId } = await seedAndCompleteRun();
    const { proxy, stats } = wrapDbWithLatency(25);
    const startedAt = performance.now();
    const coordinator = await finalizeNativeRun({
      db: proxy,
      runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    const elapsedMs = performance.now() - startedAt;
    const { maxConcurrent, selectCount } = stats();
    console.info(JSON.stringify({
      metric: "native_result_finalize_parallel",
      maxConcurrent,
      selectCount,
      elapsedMs: Math.round(elapsedMs),
    }));

    expect(coordinator.phase).toBe("committed");
    expect(maxConcurrent).toBeGreaterThanOrEqual(4);

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.lastStatusDecisionId).toBe(coordinator.decisionId);

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.status).toBe("succeeded");
    expect(run?.nativePhase).toBe("committed");

    const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.applicationState).toBe("applied");
    expect(issue?.status).toBe(decisions[0]?.toStatus);

    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(activities.some((a) => a.action === "issue.status_decision_recorded" || a.action === "issue.updated")).toBe(true);
  });

  it("preserves exact missing-issue error precedence during parallel Wave A reads", async () => {
    const { issueId, runId } = await seedAndCompleteRun();
    const missingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            const builder = (target.select as unknown as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
            const origFrom = builder.from.bind(builder);
            builder.from = (table: unknown) => {
              if (table === issues) {
                return {
                  where: () => ({
                    limit: () => Promise.resolve([]),
                    then: (res: (v: unknown) => unknown) => Promise.resolve([]).then(res),
                  }),
                };
              }
              return origFrom(table);
            };
            return builder;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(finalizeNativeRun({
      db: missingDb,
      runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    })).rejects.toThrow("native_finalization_issue_missing");
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("in_progress");
  });

  it("replays already-committed finalization idempotently with parallel post-commit settlement", async () => {
    const { issueId, runId } = await seedAndCompleteRun();
    const first = await finalizeNativeRun({
      db,
      runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    expect(first.phase).toBe("committed");

    const replayed = await finalizeNativeRun({
      db,
      runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    expect(replayed.phase).toBe("committed");
    expect(replayed.decisionId).toBe(first.decisionId);

    const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
  });

  it("batches large statusDecisionEffects inserts across chunks while preserving ordinals and delivery fields", async () => {
    const { issueId, runId } = await seedAndCompleteRun();
    const [coord] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issueId));
    const assessmentId = randomUUID();
    await db.insert(workAssessments).values({
      id: assessmentId,
      companyId,
      issueId,
      runId,
      turnId: "turn-1",
      contractId: contract!.id,
      resultId: coord!.resultId!,
      triggerKind: "run_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      assessmentJson: {},
      inputDigest: `assessment-sha-${assessmentId}`,
    });

    const effects: NativeStatusEffect[] = [
      { kind: "release_checkout" },
      ...Array.from({ length: 501 }, (): NativeStatusEffect => ({ kind: "record_shadow_decision" })),
    ];

    const committed = await commitNativeStatusDecision({
      db,
      companyId,
      issueId,
      runId,
      assessmentId,
      priorStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      decision: {
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        statusAction: "preserve",
        toStatus: "in_progress",
        reasonCode: "prior_status_preserved_no_live_path",
        unblockDescriptor: null,
        effects,
      },
    });

    const saved = await db
      .select()
      .from(statusDecisionEffects)
      .where(eq(statusDecisionEffects.decisionId, committed.decision.id))
      .orderBy(asc(statusDecisionEffects.ordinal));

    expect(saved).toHaveLength(502);
    expect(saved[0]).toMatchObject({
      ordinal: 1,
      effectKind: "release_checkout",
      targetType: "issue_checkout",
      targetId: issueId,
      idempotencyKey: `native-status:${committed.decision.id}:1`,
      deliveryState: "delivered",
      attemptCount: 1,
      lastError: null,
    });
    expect(saved[0]?.deliveredAt).toBeInstanceOf(Date);
    expect(saved[501]).toMatchObject({
      ordinal: 502,
      effectKind: "record_shadow_decision",
      targetType: "heartbeat_run",
      targetId: runId,
      idempotencyKey: `native-status:${committed.decision.id}:502`,
      deliveryState: "delivered",
      attemptCount: 1,
      lastError: null,
    });
    expect(saved[501]?.deliveredAt).toBeInstanceOf(Date);
  });
});
