import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  costEvents,
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));

import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres lease-release terminalization tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("heartbeat terminalizeRunOnLeaseRelease", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-lease-release-terminal-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(issues);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(input: { issueStatus: string; runStatus: string }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Terminalize on lease release",
      status: input.issueStatus,
      priority: "high",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: input.runStatus,
      invocationSource: "manual",
      startedAt: new Date(),
      contextSnapshot: { issueId },
    });

    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);

    return { companyId, agentId, issueId, runId, run };
  }

  it("forces a still-running run to succeeded when the issue already reached done", async () => {
    // This reproduces the defect: the agent PATCHed the issue to done, but the
    // teardown released the environment lease before the run-terminal write.
    const { issueId, runId, run } = await seed({ issueStatus: "done", runStatus: "running" });

    const heartbeat = heartbeatService(db);
    const terminal = await heartbeat.terminalizeRunOnLeaseRelease(run);

    expect(terminal.status).toBe("succeeded");

    const runStatus = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]?.status);
    expect(runStatus).toBe("succeeded");

    const issueStatus = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]?.status);
    expect(issueStatus).toBe("done");

    const event = await db
      .select({ message: heartbeatRunEvents.message, payload: heartbeatRunEvents.payload })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId))
      .then((rows) => rows[0]);
    expect(event?.message).toContain("lease release");
    expect((event?.payload as { terminalStatus?: string } | null)?.terminalStatus).toBe("succeeded");
  });

  it("forces a still-running run to interrupted when the issue is not terminal", async () => {
    const { runId, run } = await seed({ issueStatus: "in_progress", runStatus: "running" });

    const heartbeat = heartbeatService(db);
    const terminal = await heartbeat.terminalizeRunOnLeaseRelease(run);

    expect(terminal.status).toBe("interrupted");

    const row = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(row?.status).toBe("interrupted");
    expect(row?.errorCode).toBe("lease_released_before_terminal");
  });

  it.each(["in_progress", "done"])("preserves acknowledged Stop when teardown wins the finalizer race (%s)", async (issueStatus) => {
    const { companyId, issueId, runId } = await seed({ issueStatus, runStatus: "running" });
    const [run] = await db.update(heartbeatRuns).set({
      nativeIssueId: issueId,
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "board", nativeCancellation: {
        schema: "paperclip.native-cancellation.v1", runId, companyId, issueId, scope: "run",
        reasonCode: "cancellation_run_only", dispatched: true, dispatchState: "acknowledged",
        intentAuditId: randomUUID(), acknowledgementAuditId: randomUUID(),
      } },
    }).where(eq(heartbeatRuns.id, runId)).returning();
    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(run!);
    expect(terminal).toMatchObject({ status: "cancelled", error: null, errorCode: null });
  });

  function personCancelRequest(input: { companyId: string; issueId: string; runId: string }) {
    const requestedAt = new Date().toISOString();
    return {
      cancellation: { reason: "Cancelled by a user", source: "operator", expected: true,
        initiator: { id: "board-user", type: "user" }, recordedAt: requestedAt },
      cancelledByUserId: "board-user",
      cancelledByActorType: "user",
      executionCancellation: { state: "requested", requestedAt },
      startupCancellation: { errorCode: "cancelled", requestedAt, beforeNativeSelection: false },
      nativeCancellation: {
        schema: "paperclip.native-cancellation.v1", runId: input.runId, companyId: input.companyId, issueId: input.issueId,
        scope: "run", reasonCode: "cancellation_run_only", effects: ["release_run_resources"], dispatched: false,
        dispatchState: "pending", intentId: `native-cancellation:${randomUUID()}`, intentAuditId: randomUUID(),
        recordedAt: requestedAt,
      },
    };
  }

  it("ends a run cancelled when a person's Stop was recorded before teardown read the run", async () => {
    const { companyId, issueId, runId } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    const [run] = await db.update(heartbeatRuns).set({
      nativeIssueId: issueId,
      resultJson: personCancelRequest({ companyId, issueId, runId }),
    }).where(eq(heartbeatRuns.id, runId)).returning();

    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(run!);

    expect(terminal).toMatchObject({ status: "cancelled", errorCode: null });
    const row = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]);
    expect(row?.status).toBe("cancelled");
    expect(row?.resultJson).toMatchObject({ cancelledByActorType: "user", cancelledByUserId: "board-user" });
  });

  it("ends a run cancelled when a person's Stop lands after teardown read the run", async () => {
    const { companyId, issueId, runId, run: staleRun } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    await db.update(heartbeatRuns).set({
      nativeIssueId: issueId,
      resultJson: personCancelRequest({ companyId, issueId, runId }),
    }).where(eq(heartbeatRuns.id, runId));

    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(staleRun);

    expect(terminal).toMatchObject({ status: "cancelled", errorCode: null });
    const row = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]);
    expect(row).toEqual({ status: "cancelled", errorCode: null });
  });

  it("ends a run cancelled when a person's Stop commits while teardown's write waits", async () => {
    const { companyId, issueId, runId, run: staleRun } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    const other = createDb(tempDb!.connectionString);
    let locked!: () => void, release!: () => void;
    const lockHeld = new Promise<void>(resolve => { locked = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const stop = other.transaction(async tx => {
        await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
        locked();
        await gate;
        await tx.update(heartbeatRuns).set({ nativeIssueId: issueId, resultJson: personCancelRequest({ companyId, issueId, runId }) })
          .where(eq(heartbeatRuns.id, runId));
      });
      await lockHeld;
      const teardown = heartbeatService(db).terminalizeRunOnLeaseRelease(staleRun);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database() and query ilike '%heartbeat_runs%'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      release();
      await stop;
      expect(await teardown).toMatchObject({ status: "cancelled", errorCode: null });
    } finally {
      release();
      await other.$client.end();
    }
  });

  it("ends a run cancelled when an authorized agent's Stop lands after teardown read the run", async () => {
    const { companyId, issueId, runId, run: staleRun } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    await db.update(heartbeatRuns).set({
      nativeIssueId: issueId,
      resultJson: { ...personCancelRequest({ companyId, issueId, runId }), cancelledByActorType: "agent",
        cancelledByUserId: undefined, cancelledByAgentId: randomUUID(), agentStopRequested: true },
    }).where(eq(heartbeatRuns.id, runId));

    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(staleRun);

    expect(terminal).toMatchObject({ status: "cancelled", errorCode: null });
  });

  it("still reports interruption after a conditional agent cancellation that is not a Stop", async () => {
    const { companyId, issueId, runId } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    const request = personCancelRequest({ companyId, issueId, runId });
    const [run] = await db.update(heartbeatRuns).set({
      resultJson: { ...request, cancelledByActorType: "agent", cancelledByUserId: undefined },
    }).where(eq(heartbeatRuns.id, runId)).returning();

    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(run!);

    expect(terminal).toMatchObject({ status: "interrupted", errorCode: "lease_released_before_terminal" });
  });

  it("preserves an acknowledged agent termination Stop when teardown wins the finalizer race", async () => {
    const { companyId, issueId, runId } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    const [run] = await db.update(heartbeatRuns).set({
      nativeIssueId: issueId,
      resultJson: {
        cancellation: { reason: "Agent lifecycle stop requested", source: "control_plane", expected: true,
          initiator: { type: "system" }, recordedAt: new Date().toISOString() },
        nativeCancellation: {
          schema: "paperclip.native-cancellation.v1", runId, companyId, issueId, scope: "run",
          reasonCode: "cancellation_run_only", dispatched: true, dispatchState: "acknowledged",
          intentAuditId: randomUUID(), acknowledgementAuditId: randomUUID(),
        },
      },
    }).where(eq(heartbeatRuns.id, runId)).returning();
    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(run!);
    expect(terminal).toMatchObject({ status: "cancelled", error: null, errorCode: null });
  });

  const githubSupersessionCancelResult = (input: { companyId: string; issueId: string; runId: string }) => ({
    cancellation: {
      reason: "Superseded by a newer GitHub review push.",
      source: "control_plane",
      expected: true,
      initiator: { type: "system" },
      recordedAt: new Date().toISOString(),
    },
    startupCancellation: {
      reason: "Superseded by a newer GitHub review push.",
      errorCode: "github_review_superseded",
      recordedAt: new Date().toISOString(),
    },
    nativeCancellation: {
      schema: "paperclip.native-cancellation.v1",
      runId: input.runId,
      companyId: input.companyId,
      issueId: input.issueId,
      scope: "run",
      reasonCode: "cancellation_run_only",
      dispatched: true,
      dispatchState: "acknowledged",
      intentAuditId: randomUUID(),
      acknowledgementAuditId: randomUUID(),
    },
  });

  it("preserves an acknowledged GitHub review supersession Stop when teardown wins the finalizer race", async () => {
    const { companyId, issueId, runId } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    const [run] = await db.update(heartbeatRuns).set({
      nativeIssueId: issueId,
      resultJson: githubSupersessionCancelResult({ companyId, issueId, runId }),
    }).where(eq(heartbeatRuns.id, runId)).returning();
    const terminal = await heartbeatService(db).terminalizeRunOnLeaseRelease(run!);
    expect(terminal).toMatchObject({ status: "cancelled", error: null, errorCode: "github_review_superseded" });
  });

  it("ends a run cancelled when an acknowledged GitHub supersession Stop commits while teardown's write waits", async () => {
    const { companyId, issueId, runId, run: staleRun } = await seed({ issueStatus: "in_progress", runStatus: "running" });
    const other = createDb(tempDb!.connectionString);
    let locked!: () => void, release!: () => void;
    const lockHeld = new Promise<void>(resolve => { locked = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const stop = other.transaction(async tx => {
        await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
        locked();
        await gate;
        await tx.update(heartbeatRuns).set({
          nativeIssueId: issueId,
          resultJson: githubSupersessionCancelResult({ companyId, issueId, runId }),
        }).where(eq(heartbeatRuns.id, runId));
      });
      await lockHeld;
      const teardown = heartbeatService(db).terminalizeRunOnLeaseRelease(staleRun);
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database() and query ilike '%heartbeat_runs%'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      release();
      await stop;
      expect(await teardown).toMatchObject({ status: "cancelled", error: null, errorCode: "github_review_superseded" });
    } finally {
      release();
      await other.$client.end();
    }
  });

  it("forces a still-queued run to interrupted when the lease releases before it starts", async () => {
    // A queued run holds a lease but never reached "running". The teardown
    // released the lease, so the run must not stay queued and show a phantom
    // live run. A running-only update would miss it.
    const { runId, run } = await seed({ issueStatus: "in_progress", runStatus: "queued" });

    const heartbeat = heartbeatService(db);
    const terminal = await heartbeat.terminalizeRunOnLeaseRelease(run);

    expect(terminal.status).toBe("interrupted");

    const row = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(row?.status).toBe("interrupted");
    expect(row?.errorCode).toBe("lease_released_before_terminal");
  });

  it("forces a still-queued run to succeeded when the issue already reached done", async () => {
    const { runId, run } = await seed({ issueStatus: "done", runStatus: "queued" });

    const heartbeat = heartbeatService(db);
    const terminal = await heartbeat.terminalizeRunOnLeaseRelease(run);

    expect(terminal.status).toBe("succeeded");

    const runStatus = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]?.status);
    expect(runStatus).toBe("succeeded");
  });

  it("keeps an already-terminal run authoritative and records no new event", async () => {
    const { runId, run } = await seed({ issueStatus: "done", runStatus: "failed" });

    const heartbeat = heartbeatService(db);
    const terminal = await heartbeat.terminalizeRunOnLeaseRelease(run);

    expect(terminal.status).toBe("failed");

    const runStatus = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]?.status);
    expect(runStatus).toBe("failed");

    const eventCount = await db
      .select({ id: heartbeatRunEvents.id })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId))
      .then((rows) => rows.length);
    expect(eventCount).toBe(0);
  });
});
