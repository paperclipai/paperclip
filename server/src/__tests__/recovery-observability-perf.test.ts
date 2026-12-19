import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { recoveryObservabilityService } from "../services/recovery-observability.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function instrumentDb(db: Db, delayMs = 25) {
  let inFlight = 0;
  let maxConcurrent = 0;
  let executeCount = 0;
  let selectCount = 0;

  const track = async <T>(kind: "execute" | "select", run: () => Promise<T>): Promise<T> => {
    if (kind === "execute") executeCount += 1;
    else selectCount += 1;
    inFlight += 1;
    if (inFlight > maxConcurrent) maxConcurrent = inFlight;
    try {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return await run();
    } finally {
      inFlight -= 1;
    }
  };

  const wrapSelectBuilder = (target: object): unknown =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        if (prop === "then") {
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            track("select", () => Promise.resolve(obj)).then(onFulfilled, onRejected);
        }
        const value = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const next = value.apply(obj, args);
          return next && typeof next === "object" ? wrapSelectBuilder(next) : next;
        };
      },
    });

  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return (...args: unknown[]) =>
          track("execute", () =>
            Promise.resolve((target.execute as (...a: unknown[]) => Promise<unknown>)(...args)),
          );
      }
      if (prop === "select") {
        return (...args: unknown[]) =>
          wrapSelectBuilder((target.select as (...a: unknown[]) => object)(...args));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    db: proxy as Db,
    stats: () => ({ executeCount, selectCount, totalQueries: executeCount + selectCount, maxConcurrent }),
  };
}

describeEmbeddedPostgres("recovery observability parallel wave", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const now = new Date("2026-07-15T12:00:00.000Z");
  const week1 = new Date("2026-07-01T12:00:00.000Z");
  const week2 = new Date("2026-07-08T12:00:00.000Z");
  const week3 = new Date("2026-07-14T12:00:00.000Z");
  const outOfWindow = new Date("2026-05-01T12:00:00.000Z");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-obs-perf-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueRecoveryActions);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(prefix: string) {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: `Co-${prefix}`, issuePrefix: prefix, requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([managerId, coderId].map((id, i) => ({
      id, companyId, name: `${prefix}-agent-${i}`, role: "engineer", status: "running",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    return { companyId, managerId, coderId };
  }

  async function seedAction(input: {
    companyId: string; n: number; createdAt: Date; cause: string; evidence: Record<string, unknown>;
    status: string; outcome: string | null; ownerType?: string; ownerAgentId: string | null;
    returnOwnerAgentId: string | null; finalAssigneeAgentId: string | null; finalIssueStatus: string;
  }) {
    const sourceIssueId = randomUUID();
    await db.insert(issues).values({
      id: sourceIssueId, companyId: input.companyId, title: `Issue ${input.n}`, status: input.finalIssueStatus,
      priority: "medium", assigneeAgentId: input.finalAssigneeAgentId, issueNumber: input.n, identifier: `P-${input.n}`,
    });
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(), companyId: input.companyId, sourceIssueId, kind: "stranded_assigned_issue",
      status: input.status, ownerType: input.ownerType ?? (input.ownerAgentId ? "agent" : "board"),
      ownerAgentId: input.ownerAgentId, returnOwnerAgentId: input.returnOwnerAgentId,
      previousOwnerAgentId: input.returnOwnerAgentId, cause: input.cause, fingerprint: `fp-${input.n}`,
      evidence: input.evidence, nextAction: "recover", outcome: input.outcome,
      createdAt: input.createdAt, updatedAt: input.createdAt,
    });
  }

  it("runs all 5 report queries concurrently in 1 parallel wave", async () => {
    const { companyId, managerId, coderId } = await seedCompany("PAR1");
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId, agentId: coderId, invocationSource: "assignment", status: "succeeded", createdAt: week2,
    });
    await seedAction({
      companyId, n: 1, createdAt: week2, cause: "process_lost", evidence: { latestRunErrorCode: "process_lost" },
      status: "resolved", outcome: "restored", ownerAgentId: managerId, returnOwnerAgentId: coderId,
      finalAssigneeAgentId: coderId, finalIssueStatus: "done",
    });

    const instrumented = instrumentDb(db);
    await recoveryObservabilityService(instrumented.db).report(companyId, { now, weeks: 4 });
    expect(instrumented.stats()).toEqual({ executeCount: 3, selectCount: 2, totalQueries: 5, maxConcurrent: 5 });
  });

  it("returns exact empty-company report", async () => {
    const { companyId } = await seedCompany("EMP1");
    const report = await recoveryObservabilityService(db).report(companyId, { now, weeks: 4 });
    expect(report.weekly).toEqual([
      { weekStart: "2026-06-22", runs: 0, recoveryActions: 0, ratePercent: 0 },
      { weekStart: "2026-06-29", runs: 0, recoveryActions: 0, ratePercent: 0 },
      { weekStart: "2026-07-06", runs: 0, recoveryActions: 0, ratePercent: 0 },
      { weekStart: "2026-07-13", runs: 0, recoveryActions: 0, ratePercent: 0 },
    ]);
    expect(report.alert).toMatchObject({ breached: false, breachedWeeks: [], latestWeekBreached: false });
    expect(report.byCause).toEqual([]);
    expect(report.perCauseRouting).toEqual([]);
    expect(report.handoff).toMatchObject({
      resolvedTakeovers: 0, handedBack: 0, ownerCompleted: 0, selfRecovery: 0,
      boardOwned: 0, systemOwned: 0, activeTakeovers: 0, handedBackRatio: null, ownerCompletedRatio: null,
    });
  });

  it("preserves exact parity across multi-week, NULL errorCode, handoff, and tenant boundaries", async () => {
    const { companyId, managerId, coderId } = await seedCompany("PAR2");
    const other = await seedCompany("OTH1");
    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 50 }, () => ({
        id: randomUUID(), companyId, agentId: coderId, invocationSource: "assignment", status: "succeeded", createdAt: week2,
      })),
      ...Array.from({ length: 100 }, () => ({
        id: randomUUID(), companyId, agentId: coderId, invocationSource: "assignment", status: "succeeded", createdAt: week3,
      })),
    ]);
    await seedAction({ companyId, n: 1, createdAt: week1, cause: "stranded_assigned_issue", evidence: {}, status: "cancelled", outcome: "false_positive", ownerAgentId: managerId, returnOwnerAgentId: coderId, finalAssigneeAgentId: coderId, finalIssueStatus: "in_progress" });
    await seedAction({ companyId, n: 2, createdAt: week2, cause: "stranded_assigned_issue", evidence: { latestRunErrorCode: null }, status: "resolved", outcome: "restored", ownerAgentId: managerId, returnOwnerAgentId: coderId, finalAssigneeAgentId: managerId, finalIssueStatus: "done" });
    await seedAction({ companyId, n: 3, createdAt: week2, cause: "stranded_assigned_issue", evidence: { latestRunErrorCode: "adapter_failed" }, status: "escalated", outcome: null, ownerAgentId: managerId, returnOwnerAgentId: coderId, finalAssigneeAgentId: managerId, finalIssueStatus: "in_progress" });
    await seedAction({ companyId, n: 4, createdAt: week3, cause: "process_lost", evidence: { latestRunErrorCode: "process_lost" }, status: "resolved", outcome: "restored", ownerType: "system", ownerAgentId: null, returnOwnerAgentId: coderId, finalAssigneeAgentId: coderId, finalIssueStatus: "done" });
    await seedAction({ companyId, n: 5, createdAt: outOfWindow, cause: "stale_cause", evidence: {}, status: "resolved", outcome: "restored", ownerAgentId: coderId, returnOwnerAgentId: coderId, finalAssigneeAgentId: coderId, finalIssueStatus: "done" });
    await seedAction({ companyId: other.companyId, n: 6, createdAt: week2, cause: "other_company_cause", evidence: {}, status: "active", outcome: null, ownerAgentId: other.managerId, returnOwnerAgentId: other.coderId, finalAssigneeAgentId: other.managerId, finalIssueStatus: "in_progress" });

    const report = await recoveryObservabilityService(db).report(companyId, { now, weeks: 4, thresholdPercent: 2 });
    expect(report.weekly).toEqual([
      { weekStart: "2026-06-22", runs: 0, recoveryActions: 0, ratePercent: 0 },
      { weekStart: "2026-06-29", runs: 0, recoveryActions: 1, ratePercent: 0 },
      { weekStart: "2026-07-06", runs: 50, recoveryActions: 2, ratePercent: 4 },
      { weekStart: "2026-07-13", runs: 100, recoveryActions: 1, ratePercent: 1 },
    ]);
    expect(report.alert.breached).toBe(true);
    expect(report.alert.breachedWeeks.map((w) => w.weekStart)).toEqual(["2026-07-06"]);
    expect(report.byCause).toHaveLength(3);
    expect(report.byCause[0]).toEqual({ cause: "stranded_assigned_issue", latestRunErrorCode: "(none)", count: 2, activeCount: 0, resolvedCount: 1, cancelledCount: 1 });
    expect(report.byCause.slice(1)).toEqual(expect.arrayContaining([
      { cause: "stranded_assigned_issue", latestRunErrorCode: "adapter_failed", count: 1, activeCount: 1, resolvedCount: 0, cancelledCount: 0 },
      { cause: "process_lost", latestRunErrorCode: "process_lost", count: 1, activeCount: 0, resolvedCount: 1, cancelledCount: 0 },
    ]));
    expect(report.handoff).toEqual({
      resolvedTakeovers: 2, handedBack: 1, ownerCompleted: 1, otherTakeover: 0, selfRecovery: 0,
      boardOwned: 0, systemOwned: 1, activeTakeovers: 1, handedBackRatio: 50, ownerCompletedRatio: 50,
    });
    expect(report.perCauseRouting).toEqual([
      { cause: "stranded_assigned_issue", total: 3, active: 1, retriedByOriginalSucceeded: 0, handedBack: 1, ownerCompleted: 1, escalated: 1, falsePositive: 1, cancelled: 0 },
      { cause: "process_lost", total: 1, active: 0, retriedByOriginalSucceeded: 0, handedBack: 0, ownerCompleted: 0, escalated: 0, falsePositive: 0, cancelled: 0 },
    ]);
  });
});
