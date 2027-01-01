import { beginIdleTrackedWork, idleWorkSnapshot } from "../services/task-admission.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  agents, agentApiKeys, agentWakeupRequests, budgetPolicies, companies,
  feedbackExports, feedbackVotes, companySkills, companySkillVersions, companySkillRepositorySnapshots,
  heartbeatRuns, issues, issueThreadInteractions, issueQuestionResponseDeliveries,
  routines, routineTriggers, type Db,
} from "@paperclipai/db";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";
import {
  createIdleSleepDurableWorkHarness,
  emptyLocal,
  getIdleSleepPostgresSupport,
  held,
  none,
  now,
  owned,
  ownerId,
  present,
  unknown,
} from "./helpers/idle-sleep-safety-harness.js";

describe("idle backup checkpoint", () => {
  const database = (blocked = false) => {
    const transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run({ select: () => ({ from: () => ({ where: async () => [] }) }), execute: async () => [{ blocked }] }));
    return { db: { transaction } as unknown as Db, transaction };
  };
  const backup = (work: () => Promise<boolean> = async () => true) => vi.fn(async () => {
    const finish = beginIdleTrackedWork();
    try { return await work(); } finally { finish(); }
  });
  it("backs up after durable inspection and rechecks local work before authorizing sleep", async () => {
    const { db, transaction } = database();
    const local = vi.fn(emptyLocal);
    const checkpoint = backup(async () => {
      expect(transaction).toHaveBeenCalledOnce();
      expect(idleWorkSnapshot().active).toBe(1);
      return true;
    });
    expect(await readIdleSleepSafety(db, owned, () => now, ownerId, local, undefined, checkpoint)).toEqual(none);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(local).toHaveBeenCalledTimes(2);
  });
  it.each(["present", "unknown"] as const)("avoids DB probes and backups for known local %s work", async state => {
    const { db, transaction } = database();
    const checkpoint = backup();
    const plugins = vi.fn();
    expect(await readIdleSleepSafety(db, owned, () => now, ownerId, async () => state, plugins, checkpoint))
      .toEqual({ version: 1, backgroundWork: state });
    expect(transaction).not.toHaveBeenCalled();
    expect(plugins).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
  });
  it("does not start a backup for durable work or an unowned hold", async () => {
    const checkpoint = backup();
    expect(await readIdleSleepSafety(database(true).db, owned, () => now, ownerId, emptyLocal, undefined, checkpoint)).toEqual(present);
    expect(await readIdleSleepSafety(database().db, owned, () => now, "stale", emptyLocal, undefined, checkpoint)).toEqual(unknown);
    expect(checkpoint).not.toHaveBeenCalled();
  });
  it.each(["failed", "threw", "untracked", "concurrent", "expired", "replaced"])("keeps the instance awake when the backup is %s", async kind => {
    let clock = now;
    let status = owned();
    const work = async () => {
      if (kind === "threw") throw new Error("private archive path");
      if (kind === "concurrent") { const finish = beginIdleTrackedWork(); finish(); }
      if (kind === "expired") clock += 60_000;
      if (kind === "replaced") status = { ...status, ownerId: "replacement" };
      return kind !== "failed";
    };
    const checkpoint = kind === "untracked" ? work : backup(work);
    expect(await readIdleSleepSafety(database().db, () => status, () => clock, ownerId, emptyLocal, undefined, checkpoint)).toEqual(unknown);
    expect(idleWorkSnapshot().active).toBe(0);
  });
  it("retains actual backup work after the owning hold expires", async () => {
    let finishBackup!: () => void;
    const pending = new Promise<void>(resolve => { finishBackup = resolve; });
    const checkpoint = backup(async () => { await pending; return true; });
    let clock = now;
    const scan = readIdleSleepSafety(database().db, owned, () => clock, ownerId, emptyLocal, undefined, checkpoint);
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    clock += 60_000;
    expect(idleWorkSnapshot().active).toBe(1);
    expect(await readIdleSleepSafety(database().db, owned, () => clock, ownerId, emptyLocal)).toEqual(unknown);
    finishBackup();
    expect(await scan).toEqual(unknown);
    expect(idleWorkSnapshot().active).toBe(0);
  });
});


describe("idle sleep safety failure boundaries", () => {
  it.each([
    { draining: false }, { activeRuns: 1 }, { pendingWakes: 1 },
    { startedAt: null }, { expiresAt: new Date(now) },
  ])("does not query durable work without a quiet admission hold: %j", async (change) => {
    const transaction = vi.fn();
    expect(await readIdleSleepSafety({ transaction } as unknown as Db, () => ({ ...held(), ...change }), () => now))
      .toEqual(unknown);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("fails closed when the database is unavailable", async () => {
    const db = { transaction: vi.fn().mockRejectedValue(new Error("private connection detail")) } as unknown as Db;
    expect(await readIdleSleepSafety(db, held, () => now, undefined, emptyLocal)).toEqual(unknown);
  });

  it.each([
    { draining: false }, { startedAt: new Date(now) }, { expiresAt: new Date(now) },
    { activeRuns: 1 }, { pendingWakes: 1 },
  ])("rejects a report when the hold changes during the durable scan: %j", async (change) => {
    const getStatus = vi.fn().mockReturnValueOnce(held()).mockReturnValue({ ...held(), ...change });
    const execute = vi.fn().mockResolvedValue([{ blocked: true }]);
    const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ select: () => ({ from: () => ({ where: async () => [] }) }), execute }));
    expect(await readIdleSleepSafety({ transaction } as unknown as Db, getStatus, () => now, undefined, emptyLocal)).toEqual(unknown);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
  });

  it("reports persisted work when the admission hold remains unchanged", async () => {
    const execute = vi.fn().mockResolvedValue([{ blocked: true }]);
    const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ select: () => ({ from: () => ({ where: async () => [] }) }), execute }));
    expect(await readIdleSleepSafety({ transaction } as unknown as Db, held, () => now, undefined, emptyLocal)).toEqual(present);
  });
});

describe("idle sleep admission and local work", () => {
  const emptyDb = () => ({ transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ select: () => ({ from: () => ({ where: async () => [] }) }), execute: async () => [{ blocked: false }] }) }) as unknown as Db;
  it("requires the exact current idle owner and a bounded expiry", async () => {
    expect(await readIdleSleepSafety(emptyDb(), held, () => now, undefined, emptyLocal)).toEqual(unknown);
    expect(await readIdleSleepSafety(emptyDb(), owned, () => now, "old-owner", emptyLocal)).toEqual(unknown);
    expect(await readIdleSleepSafety(emptyDb(), () => ({ ...owned(), expiresAt: null }), () => now, ownerId, emptyLocal)).toEqual(unknown);
    expect(await readIdleSleepSafety(emptyDb(), owned, () => now, ownerId, emptyLocal)).toEqual(none);
  });
  it.each(["present", "unknown"] as const)("retains local work reported as %s", async state => {
    expect(await readIdleSleepSafety(emptyDb(), owned, () => now, ownerId, async () => state))
      .toEqual({ version: 1, backgroundWork: state });
  });
  it("refuses sleep while accepted work remains in flight", async () => {
    const done = beginIdleTrackedWork();
    try { expect(await readIdleSleepSafety(emptyDb(), owned, () => now, ownerId, emptyLocal)).toEqual(unknown); }
    finally { done(); }
    expect(await readIdleSleepSafety(emptyDb(), owned, () => now, ownerId, emptyLocal)).toEqual(none);
  });
  it("invalidates a scan even when concurrent work finishes before the final check", async () => {
    const inspect = async () => { const done = beginIdleTrackedWork(); done(); return "none" as const; };
    expect(await readIdleSleepSafety(emptyDb(), owned, () => now, ownerId, inspect)).toEqual(unknown);
  });
  it("rechecks owner identity after disk inspection, including same-millisecond replacement", async () => {
    let status = owned();
    const inspect = async () => { status = { ...status, ownerId: "replacement" }; return "none" as const; };
    expect(await readIdleSleepSafety(emptyDb(), () => status, () => now, ownerId, inspect)).toEqual(unknown);
  });
  it("rechecks expiry after disk inspection and hides inspection errors", async () => {
    let clock = now;
    expect(await readIdleSleepSafety(emptyDb(), owned, () => clock, ownerId, async () => {
      clock += 60_000; return "none";
    })).toEqual(unknown);
    expect(await readIdleSleepSafety(emptyDb(), owned, () => now, ownerId, async () => { throw new Error("private spool path"); })).toEqual(unknown);
  });
});

const support = await getIdleSleepPostgresSupport();
if (!support.supported) console.warn(`Skipping idle sleep Postgres tests: ${support.reason}`);
(support.supported ? describe : describe.skip)("idle sleep durable work", () => {
  const harness = createIdleSleepDurableWorkHarness("idle-sleep-safety-");
  const { read, readScheduled, seed } = harness;

  it.each(["true", "false"])("lets optional conversion retries sleep with package storage %s", async enabled => {
    const previous = process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED;
    process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED = enabled;
    try {
      const { companyId } = await seed();
      const [skill] = await harness.db.insert(companySkills).values({ companyId, key: "legacy", slug: "legacy", name: "Legacy", markdown: "original" }).returning();
      await harness.db.insert(companySkillVersions).values({ companyId, companySkillId: skill!.id, revisionNumber: 1,
        fileInventory: [{ path: "SKILL.md", kind: "skill", content: "original" }], migrationAt: new Date(Date.now() + 60 * 60_000) });
      await harness.db.insert(companySkillRepositorySnapshots).values({ companyId, contentHash: "a".repeat(64),
        fileInventory: [{ path: "SKILL.md", kind: "skill", content: "original" }], migrationAt: new Date(0) });
      expect(await read()).toEqual(none);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED;
      else process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED = previous;
    }
  });

  it("keeps a failed startup intent awake after its local worker counter settles", async () => {
    const f = await seed();
    expect(await read()).toEqual(none);
    const finish = beginIdleTrackedWork();
    await harness.db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativePhase: "observed",
      runnerProfileJson: { nativeStartupContext: { contextId: randomUUID(), deadlineAtMs: now - 1 } } }).where(eq(heartbeatRuns.id, f.runId));
    finish();
    expect(idleWorkSnapshot().active).toBe(0);
    expect(await read()).toEqual(present);
    await harness.db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId));
    expect(await read()).toEqual(none);
  });

  it("treats an origin-agent self-cancelled decision as settled while a failed human continuation stays awake", async () => {
    const { companyId, agentId, runId } = await seed();
    const issueId = randomUUID();
    await harness.db.insert(issues).values({ id: issueId, companyId, title: "Decision origin", status: "done", assigneeAgentId: agentId });
    await harness.db.update(heartbeatRuns).set({ contextSnapshot: { issueId }, finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    const { decisionService } = await import("../services/decisions.js");
    let wakeAvailable = false;
    let wakeCalls = 0;
    const service = decisionService(harness.db, { wakeOriginAgent: async () => {
      wakeCalls += 1;
      if (!wakeAvailable) throw new Error("wake unavailable");
    } });
    const createDecision = (title: string) => service.create({
      companyId,
      agentId,
      runId,
      actor: { type: "agent", companyId, agentId, runId, source: "agent_jwt" },
      title,
      body: title,
      continuationPolicy: "wake_origin_agent",
      options: [{ id: "yes", label: "Yes", effects: [] }],
    });

    const selfCancelled = await createDecision("Replace decision");
    await service.cancel(selfCancelled.id, { actorType: "agent", actorId: agentId, runId });
    expect(await service.get(selfCancelled.id)).toMatchObject({ status: "cancelled", metadata: { continuationPending: false, continuationSkippedAt: expect.any(String) } });
    expect(wakeCalls).toBe(0);
    expect(await read()).toEqual(none);

    const humanCancelled = await createDecision("Human cancellation");
    await expect(service.cancel(humanCancelled.id, { actorType: "user", actorId: "human-reviewer" })).rejects.toThrow("wake unavailable");
    expect(wakeCalls).toBe(1);
    expect(await read()).toEqual(present);

    wakeAvailable = true;
    await service.sweepContinuations();
    expect(wakeCalls).toBe(2);

    expect(await read()).toEqual(none);
  });

  it("retains committed budget stop intent until its exact generation is delivered", async () => {
    const f = await seed();
    const [policy] = await harness.db.insert(budgetPolicies).values({ companyId: f.companyId, scopeType: "company", scopeId: f.companyId,
      windowKind: "calendar_month_utc", enforcementVersion: 2, enforcementDeliveredVersion: 1 }).returning();
    expect(await read()).toEqual(present);
    await harness.db.update(budgetPolicies).set({ enforcementDeliveredVersion: 2 }).where(eq(budgetPolicies.id, policy.id));
    expect(await read()).toEqual(none);
  });

  it("retains company hold projection and lifecycle operations through admission drain", async () => {
    const f = await seed();
    await harness.db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.companyId));
    expect(await read()).toEqual(present);
    await harness.db.update(agents).set({ status: "paused", lifecycleState: "pausing", lifecycleHolds: ["company_paused"] }).where(eq(agents.id, f.agentId));
    expect(await read()).toEqual(present);
    await harness.db.update(agents).set({ lifecycleState: "paused" }).where(eq(agents.id, f.agentId));
    expect(await read()).toEqual(none);
  });

  it("retains a committed budget Stop after terminal status until delivery is acknowledged", async () => {
    const f = await seed();
    const intent = { companyId: f.companyId, scopeType: "agent", scopeId: f.agentId, policyId: randomUUID(), version: 1 };
    await harness.db.update(heartbeatRuns).set({ status: "cancelled", resultJson: { startupCancellation: { budgetEnforcement: intent } } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await read()).toEqual(present);
    await harness.db.update(heartbeatRuns).set({ resultJson: { startupCancellation: { budgetEnforcement: { ...intent, deliveredAt: new Date(now).toISOString() } } } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await read()).toEqual(none);
  });

  async function feedbackHistory(status: string, change: Partial<typeof feedbackExports.$inferInsert> = {}) {
    const f = await seed();
    const [issue] = await harness.db.insert(issues).values({ companyId: f.companyId, title: "Finished fixture", status: "done" }).returning();
    const [vote] = await harness.db.insert(feedbackVotes).values({ companyId: f.companyId, issueId: issue.id,
      targetType: "issue", targetId: issue.id, authorUserId: "fixture-user", vote: "up" }).returning();
    await harness.db.insert(feedbackExports).values({ companyId: f.companyId, feedbackVoteId: vote.id,
      issueId: issue.id, authorUserId: "fixture-user", targetType: "issue", targetId: issue.id,
      vote: "up", status, targetSummary: {}, ...change });
  }

  it("permits saved private feedback without sharing or deleting its history", async () => {
    await feedbackHistory("local_only");
    expect(await read()).toEqual(none);
    expect(await harness.db.select({ status: feedbackExports.status }).from(feedbackExports)).toEqual([{ status: "local_only" }]);
  });

  it("permits an acknowledged feedback upload and preserves its receipt", async () => {
    await feedbackHistory("sent", { exportedAt: new Date(now), failureReason: null });
    expect(await read()).toEqual(none);
    expect(await harness.db.select({ status: feedbackExports.status, exportedAt: feedbackExports.exportedAt }).from(feedbackExports))
      .toEqual([{ status: "sent", exportedAt: new Date(now) }]);
  });

  it.each(["pending", "failed", "unfamiliar"])("keeps %s feedback work awake even with an old completion stamp", async status => {
    await feedbackHistory(status, { exportedAt: new Date(now), failureReason: null });
    expect(await read()).toEqual(present);
  });

  it.each([
    { exportedAt: null, failureReason: null },
    { exportedAt: new Date(now), failureReason: "unconfirmed delivery" },
  ])("keeps inconsistent sent feedback awake: %j", async change => {
    await feedbackHistory("sent", change);
    expect(await read()).toEqual(present);
  });

  async function scheduledRoutine(at = now + 600_000) {
    const fixture = await seed();
    const [routine] = await harness.db.insert(routines).values({ companyId: fixture.companyId,
      title: "Scheduled fixture", status: "active", assigneeAgentId: fixture.agentId }).returning();
    const [trigger] = await harness.db.insert(routineTriggers).values({ companyId: fixture.companyId,
      routineId: routine!.id, kind: "schedule", cronExpression: "*/15 * * * *", timezone: "UTC",
      nextRunAt: new Date(at), enabled: true, archived: false, setupPending: false }).returning();
    return { ...fixture, routine: routine!, trigger: trigger! };
  }

  it("scheduled routines require the opt-in report and retain their durable definitions", async () => {
    const f = await scheduledRoutine();
    expect(await read()).toEqual(present);
    const result = await readScheduled();
    expect(result).toMatchObject({ version: 2, backgroundWork: "none", scheduledWake: {
      kind: "routines", version: 1, nextWakeAt: new Date(now + 600_000).toISOString(),
    } });
    expect(result.scheduledWake?.generation).toMatch(/^[a-f0-9]{64}$/);
    expect(await harness.db.select().from(routineTriggers).where(eq(routineTriggers.id, f.trigger.id)))
      .toMatchObject([{ nextRunAt: f.trigger.nextRunAt, cronExpression: f.trigger.cronExpression }]);
    expect((await readScheduled()).scheduledWake).toEqual(result.scheduledWake);
  });
  it("scheduled routines cover all companies and invalidate a moved-earlier alarm", async () => {
    await scheduledRoutine(now + 900_000);
    const f = await scheduledRoutine(now + 600_000);
    const first = await readScheduled();
    expect(first.scheduledWake?.nextWakeAt).toBe(new Date(now + 600_000).toISOString());
    await harness.db.update(routineTriggers).set({ nextRunAt: new Date(now + 300_000) }).where(eq(routineTriggers.id, f.trigger.id));
    const edited = await readScheduled();
    expect(edited.scheduledWake?.nextWakeAt).toBe(new Date(now + 300_000).toISOString());
    expect(edited.scheduledWake?.generation).not.toBe(first.scheduledWake?.generation);
  });
  it.each([
    { kind: "webhook" }, { setupPending: true }, { nextRunAt: null },
    { nextRunAt: new Date(now) }, { cronExpression: "bad" }, { timezone: "Unknown/Zone" },
  ])("scheduled routines retain unsupported or due work: %j", async change => {
    const f = await scheduledRoutine();
    await harness.db.update(routineTriggers).set(change).where(eq(routineTriggers.id, f.trigger.id));
    expect(await readScheduled()).toEqual(present);
  });
  it("scheduled routines cannot exempt external API credentials or an unowned hold", async () => {
    const f = await scheduledRoutine();
    expect(await readIdleSleepSafety(harness.db, owned, () => now, "stale", emptyLocal, undefined, undefined, true)).toEqual(unknown);
    await harness.db.insert(agentApiKeys).values({ companyId: f.companyId, agentId: f.agentId,
      name: "Fixture external automation", keyHash: "fixture-hash" });
    expect(await readScheduled()).toEqual(present);
  });
  it("scheduled routines ignore disabled triggers and fail closed on unknown routine states", async () => {
    const f = await scheduledRoutine();
    await harness.db.update(routineTriggers).set({ enabled: false }).where(eq(routineTriggers.id, f.trigger.id));
    expect(await readScheduled()).toEqual(none);
    await harness.db.update(routines).set({ status: "unknown" }).where(eq(routines.id, f.routine.id));
    expect(await readScheduled()).toEqual(present);
  });
  it("scheduled routines reject a trigger with a different company", async () => {
    const f = await scheduledRoutine();
    const other = await seed();
    await harness.db.update(routineTriggers).set({ companyId: other.companyId }).where(eq(routineTriggers.id, f.trigger.id));
    expect(await readScheduled()).toEqual(present);
  });
  it.each(["checkpoint", "local inspection"])("keeps a routine awake when it becomes due during %s", async stage => {
    await scheduledRoutine(now + 1000);
    let clock = now;
    let inspections = 0;
    const inspect = async () => {
      if (++inspections === 2 && stage === "local inspection") clock += 1000;
      return "none" as const;
    };
    const checkpoint = stage === "checkpoint" ? async () => {
      const done = beginIdleTrackedWork();
      clock += 1000;
      done();
      return true;
    } : undefined;
    expect(await readIdleSleepSafety(harness.db, owned, () => clock, ownerId, inspect, undefined, checkpoint, true)).toEqual(present);
    expect(idleWorkSnapshot().active).toBe(0);
  });

  it.each(["succeeded", "failed", "cancelled", "timed_out", "interrupted"])(
    "permits a finished %s run with a consumed retry date without changing history", async status => {
      const { runId } = await seed();
      const scheduledRetryAt = new Date(now - 1000);
      await harness.db.update(heartbeatRuns).set({ status, finishedAt: new Date(now), scheduledRetryAt }).where(eq(heartbeatRuns.id, runId));
      expect(await read()).toEqual(none);
      expect(await harness.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))
        .toMatchObject([{ status, scheduledRetryAt }]);
    },
  );

  it.each([
    { status: "scheduled_retry", finishedAt: new Date(now) },
    { status: "queued", finishedAt: new Date(now) },
    { status: "running", finishedAt: new Date(now) },
    { status: "failed", finishedAt: null },
    { status: "failed", finishedAt: new Date(now), costAccountingPending: true },
    { status: "failed", finishedAt: new Date(now - 2000) },
  ])("retains retry work without terminal consumption proof: %j", async change => {
    const { runId } = await seed();
    await harness.db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(now - 1000), ...change }).where(eq(heartbeatRuns.id, runId));
    expect(await read()).toEqual(present);
  });

  it("keeps a live retry child awake after its parent's schedule is consumed", async () => {
    const { companyId, agentId, runId } = await seed();
    await harness.db.update(heartbeatRuns).set({ finishedAt: new Date(now), scheduledRetryAt: new Date(now - 1000) }).where(eq(heartbeatRuns.id, runId));
    await harness.db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "on_demand", status: "scheduled_retry", retryOfRunId: runId, scheduledRetryAt: new Date(now + 1000) });
    expect(await read()).toEqual(present);
  });

  async function seedQuestionDelivery(change: Partial<typeof issueQuestionResponseDeliveries.$inferInsert> = {}) {
    const seeded = await seed();
    await harness.db.update(heartbeatRuns).set({ finishedAt: new Date(now) }).where(eq(heartbeatRuns.id, seeded.runId));
    const issueId = randomUUID();
    const interactionId = randomUUID();
    await harness.db.insert(issues).values({ id: issueId, companyId: seeded.companyId, title: "Finished question", status: "done" });
    await harness.db.insert(issueThreadInteractions).values({
      id: interactionId, companyId: seeded.companyId, issueId,
      kind: "ask_user_questions", status: "answered", payload: { version: 1, questions: [] },
    });
    await harness.db.insert(issueQuestionResponseDeliveries).values({
      companyId: seeded.companyId, issueId, interactionId, sourceRunId: seeded.runId,
      targetRunId: seeded.runId, correlationId: randomUUID(), payloadSha256: "fixture",
      status: "fallback_queued", deliveryMode: "wake_fallback", acknowledgedAt: new Date(now), ...change,
    });
    return { ...seeded, issueId, interactionId };
  }

  async function seedQuestionWake(
    delivery: Awaited<ReturnType<typeof seedQuestionDelivery>>,
    change: Partial<typeof agentWakeupRequests.$inferInsert> = {},
  ) {
    await harness.db.insert(agentWakeupRequests).values({
      companyId: delivery.companyId, agentId: delivery.agentId, source: "automation",
      idempotencyKey: `question-response:${delivery.interactionId}`,
      status: "completed", finishedAt: new Date(now), ...change,
    });
  }

  it.each(["pending", "delivering"])("keeps a %s question delivery awake", async status => {
    await seedQuestionDelivery({ status, acknowledgedAt: null });
    expect(await read()).toEqual(present);
  });

  it.each(["delivered", "fallback_queued"])("permits acknowledged %s history after its target run finishes", async status => {
    await seedQuestionDelivery({ status });
    expect(await read()).toEqual(none);
  });

  it.each(["delivered", "fallback_queued"])("keeps an unacknowledged %s question delivery awake", async status => {
    await seedQuestionDelivery({ status, acknowledgedAt: null });
    expect(await read()).toEqual(present);
  });

  it.each([
    ["queued", { status: "queued", finishedAt: null }],
    ["running", { status: "running", finishedAt: null }],
    ["unfinished", { finishedAt: null }],
    ["retry", { scheduledRetryAt: new Date(now + 1000) }],
    ["accounting", { costAccountingPending: true }],
  ] as const)("keeps an acknowledged question delivery awake with %s target evidence", async (_name, change) => {
    const { runId } = await seedQuestionDelivery();
    await harness.db.update(heartbeatRuns).set(change).where(eq(heartbeatRuns.id, runId));
    expect(await read()).toEqual(present);
  });

  it("does not accept a foreign company's finished question target", async () => {
    const foreign = await seedQuestionDelivery({ status: "failed", targetRunId: null });
    await seedQuestionDelivery({ targetRunId: foreign.runId });
    expect(await read()).toEqual(present);
  });

  it("keeps delivered history with a missing target awake", async () => {
    await seedQuestionDelivery({ status: "delivered", targetRunId: null });
    expect(await read()).toEqual(present);
  });

  it("keeps fallback history without a durable wake receipt awake", async () => {
    await seedQuestionDelivery({ targetRunId: null });
    expect(await read()).toEqual(present);
  });

  it.each(["completed", "failed", "cancelled", "skipped", "timed_out"])(
    "permits fallback history after its exact durable wake is %s and finished", async status => {
      const delivery = await seedQuestionDelivery({ targetRunId: null });
      await seedQuestionWake(delivery, { status });
      expect(await read()).toEqual(none);
    },
  );

  it.each(["queued", "deferred_issue_execution", "coalesced"])("keeps an unresolved %s question wake awake", async status => {
    const delivery = await seedQuestionDelivery({ targetRunId: null });
    await seedQuestionWake(delivery, { status, finishedAt: null });
    expect(await read()).toEqual(present);
  });

  it("keeps a terminal question wake without completion evidence awake", async () => {
    const delivery = await seedQuestionDelivery({ targetRunId: null });
    await seedQuestionWake(delivery, { finishedAt: null });
    expect(await read()).toEqual(present);
  });

  it("permits a deferred question fallback after its coalesced continuation finishes", async () => {
    const delivery = await seedQuestionDelivery({ targetRunId: null });
    await seedQuestionWake(delivery, { status: "deferred_issue_execution", finishedAt: null });
    expect(await read()).toEqual(present);
    await harness.db.update(agentWakeupRequests).set({
      status: "coalesced", runId: delivery.runId, finishedAt: new Date(now),
    }).where(eq(agentWakeupRequests.companyId, delivery.companyId));
    expect(await read()).toEqual(none);
  });

  it.each(["missing_run", "wrong_company", "wrong_agent", "unfinished", "retry", "accounting"])(
    "keeps a coalesced question fallback awake with %s linked-run evidence", async kind => {
      const delivery = await seedQuestionDelivery({ targetRunId: null });
      let runId = delivery.runId;
      if (kind === "missing_run") runId = randomUUID();
      if (kind === "wrong_company") runId = (await seedQuestionDelivery({ status: "failed", targetRunId: null })).runId;
      if (kind === "wrong_agent") {
        const otherAgent = randomUUID();
        await harness.db.insert(agents).values({ id: otherAgent, companyId: delivery.companyId, name: "Other", role: "engineer", status: "idle", adapterType: "process" });
        await harness.db.update(heartbeatRuns).set({ agentId: otherAgent }).where(eq(heartbeatRuns.id, runId));
      }
      if (kind === "unfinished") await harness.db.update(heartbeatRuns).set({ finishedAt: null }).where(eq(heartbeatRuns.id, runId));
      if (kind === "retry") await harness.db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(now + 1000) }).where(eq(heartbeatRuns.id, runId));
      if (kind === "accounting") await harness.db.update(heartbeatRuns).set({ costAccountingPending: true }).where(eq(heartbeatRuns.id, runId));
      await seedQuestionWake(delivery, { status: "coalesced", runId });
      expect(await read()).toEqual(present);
    },
  );

  it("does not accept another interaction's or company's question wake receipt", async () => {
    const delivery = await seedQuestionDelivery({ targetRunId: null });
    await seedQuestionWake(delivery, { idempotencyKey: `question-response:${randomUUID()}` });
    const foreign = await seedQuestionDelivery({ status: "failed", targetRunId: null });
    await seedQuestionWake(delivery, { companyId: foreign.companyId, agentId: foreign.agentId });
    expect(await read()).toEqual(present);
  });

  it("permits failed question-delivery history without a pending target", async () => {
    await seedQuestionDelivery({ status: "failed", targetRunId: null, acknowledgedAt: null });
    expect(await read()).toEqual(none);
  });

  it("still blocks other work after a question handoff finishes", async () => {
    const { issueId } = await seedQuestionDelivery();
    await harness.db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    expect(await read()).toEqual(present);
  });

  it("requires a current quiet owner even with completed question history", async () => {
    await seedQuestionDelivery();
    expect(await readIdleSleepSafety(harness.db, owned, () => now, "stale-owner", emptyLocal)).toEqual(unknown);
    expect(await readIdleSleepSafety(harness.db, owned, () => now + 60_001, ownerId, emptyLocal)).toEqual(unknown);
  });

});
