import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  createFullDatabaseResponseCapture,
  installDatabaseResponseCapture,
} from "../__tests__/helpers/full-database-response-capture.js";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";
import { heartbeatService } from "./heartbeat.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping stop blocker history tests: ${support.reason}`);

describePostgres("agent stop blockers over long run histories", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-stop-blocker-history-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await database?.cleanup(); });
  afterEach(() => runningProcesses.clear());

  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stop history", issuePrefix: `H${companyId.slice(0, 7)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "History agent", adapterType: "codex_local" }).returning();
    return { companyId, agent };
  }

  it("skips terminal history and projects only bounded stop-check columns", async () => {
    const { companyId, agent } = await fixture();
    const bulk = "x".repeat(256 * 1024);
    const [issue] = await db.insert(issues).values({ companyId, title: "Settled history" }).returning();
    const terminal = await db.insert(heartbeatRuns).values(Array.from({ length: 64 }, (_, index) => ({
      companyId, agentId: agent.id, status: index % 2 === 0 ? "succeeded" : "failed",
      runtimeMode: "legacy", finishedAt: new Date(), nativeIssueId: issue.id,
      contextSnapshot: { issueId: randomUUID(), bulk },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" }, bulk },
      resultJson: { bulk },
    }))).returning({ id: heartbeatRuns.id });
    // Settled leases and committed finalizations must not keep a terminal run
    // in the stop check.
    await db.insert(environmentLeases).values(terminal.map(run => ({
      companyId, heartbeatRunId: run.id, provider: "local",
      status: "released", releasedAt: new Date(), cleanupStatus: "success",
      metadata: { agentId: agent.id },
    })));
    await db.insert(nativeRunFinalizations).values(terminal.map(run => ({
      companyId, issueId: issue.id, runId: run.id, phase: "committed",
    })));
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "queued",
      contextSnapshot: { issueId: randomUUID(), bulk },
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" }, bulk },
    }).returning();

    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { heartbeatRuns }, capture);
    try {
      expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("run_not_terminal");
    } finally {
      capture.flush();
    }
    const entries = events.filter(event =>
      event.event === "paperclip.test_db_response_capture.entry.v1" && event.table === "heartbeat_runs");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every(event => Number(event.responseValueBytes) < 8_192)).toBe(true);
    expect(entries.reduce((total, event) => total + Number(event.rows), 0)).toBe(1);
    expect(JSON.stringify(events)).not.toContain(bulk.slice(0, 64));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, queued.id));
  });

  it("keeps terminal process and controller-lease blockers", async () => {
    const { companyId, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
    }).returning();
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBeNull();
    await db.update(heartbeatRuns).set({ processPid: process.pid }).where(eq(heartbeatRuns.id, run.id));
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("run_process_alive");
    await db.update(heartbeatRuns).set({
      processPid: null, controllerLeaseExpiresAt: new Date(Date.now() + 60_000),
    }).where(eq(heartbeatRuns.id, run.id));
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("run_controller_lease_held");
  });

  it("keeps cancelled legacy runs in the stop-proof check until acknowledged", async () => {
    const { companyId, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "cancelled", runtimeMode: "legacy",
      startedAt: new Date(), finishedAt: new Date(), executionStage: "preparing",
    }).returning();
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
    await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "acknowledged" } } })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBeNull();
  });

  it("keeps remote lease and native finalization blockers on terminal runs", async () => {
    const { companyId, agent } = await fixture();
    const [cancelled] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "cancelled", runtimeMode: "legacy", finishedAt: new Date(),
    }).returning();
    await db.insert(environmentLeases).values({
      companyId, heartbeatRunId: cancelled.id, provider: "ssh", providerLeaseId: randomUUID(),
      status: "released", releasedAt: new Date(0), cleanupStatus: "success",
    });
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("remote_stop_unconfirmed");

    const [issue] = await db.insert(issues).values({ companyId, title: "Stop finalization" }).returning();
    const [nativeRun] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "succeeded", runtimeMode: "native",
      nativeIssueId: issue.id, finishedAt: new Date(),
    }).returning();
    await db.insert(nativeRunFinalizations).values({
      companyId, issueId: issue.id, runId: nativeRun.id, phase: "executing",
      leaseOwner: "old-server", leaseExpiresAt: new Date(0),
    });
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("native_finalization_owned");
  });

  it("keeps in-process and leased terminal blockers in agentInvocationStopBlocker", async () => {
    const { companyId, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
    }).returning();
    runningProcesses.set(run.id, { child: { pid: process.pid } as never, graceSec: 4, processGroupId: null });
    const heartbeat = heartbeatService(db);
    expect(await heartbeat.agentInvocationStopBlocker([agent.id], "Test stop")).toBe("run_executing_here");
    runningProcesses.clear();
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await heartbeat.agentInvocationStopBlocker([agent.id], "Test stop")).toBe("run_controller_lease_held");
  });
});
