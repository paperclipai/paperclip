import { randomBytes, randomUUID } from "node:crypto";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "../../__tests__/helpers/full-database-response-capture.js";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  agentTaskSessions,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { eq, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "../../__tests__/helpers/query-plan.js";
import * as legacy from "../heartbeat.js";
import { buildHostServices } from "../plugin-host-services.js";
import * as extracted from "./run-state.js";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import { readRunCancellation } from "../run-cancellation.js";
import { decideQueuedCommentQueueSteering } from "../issue-queued-comment-queue.js";
import { latestFailedRunsByAgent } from "@paperclipai/shared";
import { STORAGE_UNAVAILABLE_CODE, STORAGE_UNAVAILABLE_HELD_MESSAGE, STORAGE_UNAVAILABLE_MESSAGE } from "../../storage/storage-unavailable.js";

// SQL_ASCII needs a separate database cluster. Inspect its selected SQL here;
// the PostgreSQL tests below exercise the session queries and transactions.
function readingDatabase(serverEncoding: string, ...results: unknown[][]) {
  const scopes: unknown[][] = [];
  const columns: Record<string, unknown>[] = [];
  const offsets: number[] = [];
  const joins: SQL[] = [];
  const execute = vi.fn(async () => [{ server_encoding: serverEncoding }]);
  const select = vi.fn((projection: Record<string, unknown> = {}) => {
    columns.push(projection);
    const query = {
      from: () => query,
      innerJoin: (tableOrSubquery: unknown) => {
        if (tableOrSubquery && typeof tableOrSubquery === "object" && "queryChunks" in (tableOrSubquery as object)) {
          joins.push(tableOrSubquery as SQL);
        }
        return query;
      },
      leftJoin: () => query,
      where: (condition: SQL) => {
        scopes.push(new PgDialect().sqlToQuery(condition).params);
        return query;
      },
      orderBy: () => query,
      limit: () => query,
      offset: (value: number) => {
        offsets.push(value);
        return query;
      },
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(results.shift() ?? []).then(resolve),
    };
    return query;
  });
  const withCte = () => ({ select });
  const declareCte = () => ({ as: (subquery: unknown) => subquery });
  return { db: { execute, select, with: withCte, $with: declareCte } as unknown as Db, execute, select, columns, scopes, offsets, joins };
}

describe("heartbeat run state module", () => {
  it("preserves the legacy public helper identities", () => {
    expect(legacy.resolveNextSessionState).toBe(extracted.resolveNextSessionState);
    expect(legacy.buildExplicitResumeSessionOverride).toBe(extracted.buildExplicitResumeSessionOverride);
    expect(legacy.normalizeAdapterRunUsage).toBe(extracted.normalizeAdapterRunUsage);
    expect(legacy.resolveLedgerScopeForRun).toBe(extracted.resolveLedgerScopeForRun);
    expect(legacy.summarizeHeartbeatRunListResultJson).toBe(extracted.summarizeHeartbeatRunListResultJson);
  });

  it("constructs without queries and binds session lookups to each database", async () => {
    const first = readingDatabase("UTF8", [{ sessionDisplayId: "first" }]);
    const second = readingDatabase("UTF8", [{ sessionDisplayId: "second" }]);
    const firstState = extracted.createHeartbeatRunState(first.db);
    const secondState = extracted.createHeartbeatRunState(second.db);
    expect(first.select).not.toHaveBeenCalled();
    expect(first.execute).not.toHaveBeenCalled();
    expect(second.select).not.toHaveBeenCalled();
    expect(second.execute).not.toHaveBeenCalled();
    const [one, two] = await Promise.all([
      firstState.getTaskSession("company-one", "agent-one", "codex_local", "task-one"),
      secondState.getTaskSession("company-two", "agent-two", "claude_local", "task-two"),
    ]);
    expect(one?.sessionDisplayId).toBe("first");
    expect(two?.sessionDisplayId).toBe("second");
    expect(first.scopes[0]).toEqual(["company-one", "agent-one", "codex_local", "task-one"]);
    expect(second.scopes[0]).toEqual(["company-two", "agent-two", "claude_local", "task-two"]);
  });

  it("passes inline literal limit and offset through materialized paged_runs only when offset is set", async () => {
    const paged = readingDatabase("UTF8", [{ id: "run-3" }]);
    const pagedState = extracted.createHeartbeatRunState(paged.db);
    const page = await pagedState.listRuns("company-one", undefined, 2, { offset: 2 });
    expect(page.map((row) => row.id)).toEqual(["run-3"]);
    expect(paged.joins.length).toBeGreaterThan(0);
    const pagedJoinSql = new PgDialect().sqlToQuery(paged.joins[0]!).sql.toLowerCase();
    expect(pagedJoinSql).toContain("as materialized");
    expect(pagedJoinSql).toContain("limit 2 offset 2");

    const unpaged = readingDatabase("UTF8", [{ id: "run-1" }]);
    const unpagedState = extracted.createHeartbeatRunState(unpaged.db);
    await unpagedState.listRuns("company-one");
    expect(unpaged.joins.length).toBeGreaterThan(0);
    const unpagedJoinSql = new PgDialect().sqlToQuery(unpaged.joins[0]!).sql.toLowerCase();
    expect(unpagedJoinSql).toContain("as materialized");
    expect(unpagedJoinSql).toContain("limit 200");
    expect(unpagedJoinSql).not.toContain("offset");
  });

  it("keeps encoding caches local to each factory and preserves full-result reads", async () => {
    const ascii = readingDatabase("SQL_ASCII");
    const utf8 = readingDatabase("UTF8");
    const asciiState = extracted.createHeartbeatRunState(ascii.db);
    const utf8State = extracted.createHeartbeatRunState(utf8.db);
    await Promise.all([asciiState.getRun("ascii-one"), asciiState.getRun("ascii-two"), utf8State.getRun("utf8")]);
    const projectedSql = (column: unknown) => new PgDialect().sqlToQuery((column as SQL.Aliased).sql).sql;
    expect(ascii.execute).toHaveBeenCalledTimes(1);
    expect(utf8.execute).toHaveBeenCalledTimes(1);
    expect(projectedSql(ascii.columns[0].resultJson)).toBe("NULL");
    expect(projectedSql(utf8.columns[0].resultJson)).toContain("pg_column_size");
    await asciiState.getRun("evidence", { includeExecutionEvidence: true });
    expect(projectedSql(ascii.columns[2].resultJson)).toContain("startupPreparationSettledAt");
    // A pending reassignment Stop is read through this projection on SQL_ASCII.
    expect(projectedSql(ascii.columns[2].resultJson)).toContain("reassignmentStopRequested");
    await asciiState.getRunWorkspaceSettlement("settlement");
    expect(projectedSql(ascii.columns[3].error)).toBe("NULL");
    expect(ascii.execute).toHaveBeenCalledTimes(1);
    const raw = readingDatabase("SQL_ASCII");
    await extracted.createHeartbeatRunState(raw.db).getRun("raw", { unsafeFullResultJson: true });
    expect(raw.execute).not.toHaveBeenCalled();
    expect(raw.columns[0].resultJson).toBe(heartbeatRuns.resultJson);
  });

  it.each(["UTF8", "SQL_ASCII"])("keeps execution-wait reads company scoped with %s text handling", async encoding => {
    const reader = readingDatabase(encoding), state = extracted.createHeartbeatRunState(reader.db);
    expect(await state.getRunExecutionWait("company", "run")).toBeNull();
    expect(await state.getRunExecutionWait("other-company", "run")).toBeNull();
    expect(reader.scopes).toEqual([["company", "run"], ["other-company", "run"]]);
    expect(reader.execute).toHaveBeenCalledTimes(1);
    if (encoding === "UTF8") expect(reader.columns[0].error).toBe(heartbeatRuns.error);
    else expect(new PgDialect().sqlToQuery((reader.columns[0].error as SQL.Aliased).sql).sql).toBe("NULL");
    expect(new PgDialect().sqlToQuery((reader.columns[0].resultJson as SQL.Aliased).sql).sql).toContain("startupPreparationSettledAt");
  });

  it("loads current run status without large fields or an encoding probe", async () => {
    const binding = { id: "run", companyId: "company", agentId: "agent", status: "running" };
    const reader = readingDatabase("SQL_ASCII", [binding], []);
    const state = extracted.createHeartbeatRunState(reader.db);
    expect(await state.getRunStatus("run")).toEqual(binding);
    expect(await state.getRunStatus("missing")).toBeNull();
    expect(reader.execute).not.toHaveBeenCalled();
    expect(reader.columns).toEqual(Array(2).fill({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
    }));
    expect(reader.scopes).toEqual([["run"], ["missing"]]);
  });

  it("loads run read bindings without large fields or an encoding probe", async () => {
    const binding = { id: "run", companyId: "company", scopeKind: "issue", issueId: "issue" };
    const reader = readingDatabase("SQL_ASCII", [binding], []);
    const state = extracted.createHeartbeatRunState(reader.db);
    expect(await state.getRunReadAccess("run")).toEqual(binding);
    expect(await state.getRunReadAccess("missing")).toBeNull();
    expect(reader.execute).not.toHaveBeenCalled();
    expect(reader.columns).toEqual(Array(2).fill({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      scopeKind: heartbeatRuns.scopeKind,
      issueId: heartbeatRuns.issueId,
    }));
    expect(reader.scopes).toEqual([["run"], ["missing"]]);
  });
});

const postgresSupport = await getEmbeddedPostgresTestSupport();
const describePostgres = postgresSupport.supported ? describe : describe.skip;
if (!postgresSupport.supported) {
  console.warn(`Skipping run-state PostgreSQL tests: ${postgresSupport.reason ?? "unsupported host"}`);
}

describePostgres("heartbeat run state database wiring", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-run-state-");
    db = createDb(database.connectionString);
  }, 20_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Run state", issuePrefix: `S${companyId.slice(0, 8)}` });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Session agent", adapterType: "codex_local",
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Session task", assigneeAgentId: agent.id }).returning();
    return { companyId, agent, issue, state: extracted.createHeartbeatRunState(db) };
  }

  it("reads current execution-wait evidence without transferring saved input or output", async () => {
    const { companyId, agent, issue } = await fixture();
    const payload = randomBytes(128 * 1024).toString("base64");
    const context = { issueId: issue.id, connectionIntentResolution: "existing_connection", source: "connection_intent.resolved",
      interactionKind: "connection_intent", interactionStatus: "expired", mutation: "interaction", interactionId: randomUUID() };
    const result = { startupCancellation: { beforeNativeSelection: true, futureProof: { version: 2 } },
      startupPreparationSettledAt: "2020-01-01T00:00:00Z", cancellation: { source: "provider", expected: false,
        initiator: { type: "provider" }, reason: "Cancelled", recordedAt: "2020-01-01T00:00:00Z" },
      acpToolInventoryComplete: true, acpPendingToolCount: 0, stdout: payload };
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "cancelled", runtimeMode: "legacy",
      startedAt: new Date("2020-01-01T00:00:00Z"), finishedAt: new Date("2020-01-01T00:01:00Z"),
      contextSnapshot: { ...context, prompt: payload }, resultJson: result,
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner", adapterConfig: { prompt: payload } }, savedInput: payload },
      stdoutExcerpt: payload, stderrExcerpt: payload,
    }).returning();
    const observed = createDb(database.connectionString), events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns }, capture);
    try {
      const state = extracted.createHeartbeatRunState(observed);
      const read = await state.getRunExecutionWait(companyId, run.id);
      capture.flush();
      const summary = events.find(event => event.event === "paperclip.test_db_response_capture.summary.v1")!;
      expect(summary.completedQueries).toBe(2);
      expect(summary.responseValueBytes).toBeLessThan(4096);
      expect(read).toMatchObject({ id: run.id, companyId, agentId: agent.id, status: "cancelled", contextSnapshot: context,
        runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
        resultJson: { startupCancellation: result.startupCancellation, cancellation: result.cancellation,
          acpToolInventoryComplete: true, acpPendingToolCount: 0 } });
      expect(JSON.stringify(read)).not.toContain(payload.slice(0, 64));
      expect(read).not.toHaveProperty("stdoutExcerpt");
      expect(read).not.toHaveProperty("stderrExcerpt");
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toEqual(run);
      await db.update(heartbeatRuns).set({ status: "running", resultJson: { ...result, acpPendingToolCount: 1 },
        runnerProfileJson: { adapterDispatch: { adapterType: "process" }, savedInput: payload },
      }).where(eq(heartbeatRuns.id, run.id));
      expect(await state.getRunExecutionWait(companyId, run.id)).toMatchObject({ status: "running",
        resultJson: { acpPendingToolCount: 1 }, runnerProfileJson: { adapterDispatch: { adapterType: "process" } } });
      expect(await state.getRunExecutionWait(randomUUID(), run.id)).toBeNull();
      expect(await state.getRunExecutionWait(companyId, randomUUID())).toBeNull();
      for (const value of [null, false, 42, [], {}, { nested: true }, "task"]) {
        await db.update(heartbeatRuns).set({ contextSnapshot: { ...context, issueId: value },
          runnerProfileJson: { adapterDispatch: { adapterType: value } },
        }).where(eq(heartbeatRuns.id, run.id));
        expect(await state.getRunExecutionWait(companyId, run.id)).toMatchObject({ contextSnapshot: { issueId: value },
          runnerProfileJson: { adapterDispatch: { adapterType: value } } });
      }
    } finally { capture.flush(); await observed.$client.end(); }
  });

  it("reads current workspace access without execution snapshots and retains JSON types", async () => {
    const { companyId, agent, issue } = await fixture();
    const payload = randomBytes(128 * 1024).toString("base64"), workspaceId = randomUUID();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, scopeKind: "issue", issueId: issue.id,
      contextSnapshot: { executionWorkspaceId: workspaceId, prompt: payload }, runnerProfileJson: { instructions: payload },
      resultJson: { stdout: payload }, stdoutExcerpt: payload, stderrExcerpt: payload,
    }).returning();
    const observed = createDb(database.connectionString), events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns }, capture);
    try {
      const state = extracted.createHeartbeatRunState(observed);
      expect(await state.getRunWorkspaceAccess(run.id)).toEqual({
        id: run.id, companyId, scopeKind: "issue", issueId: issue.id, executionWorkspaceId: workspaceId,
      });
      capture.flush();
      const summary = events.find(event => event.event === "paperclip.test_db_response_capture.summary.v1")!;
      expect(summary.completedQueries).toBe(1);
      expect(summary.responseValueBytes).toBeLessThan(1024);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toEqual(run);
      for (const value of [null, true, 42, " workspace-two ", [workspaceId], { id: workspaceId }]) {
        await db.update(heartbeatRuns).set({ contextSnapshot: { executionWorkspaceId: value, prompt: payload } }).where(eq(heartbeatRuns.id, run.id));
        expect((await state.getRunWorkspaceAccess(run.id))?.executionWorkspaceId).toEqual(value);
      }
      expect(await state.getRunWorkspaceAccess(randomUUID())).toBeNull();
    } finally { capture.flush(); await observed.$client.end(); }
  });

  it("reads fresh issue control facts without transferring execution snapshots", async () => {
    const { companyId, agent, issue } = await fixture();
    const payload = randomBytes(128 * 1024).toString("base64");
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "running",
      runtimeMode: "legacy", runtimeModeResolvedAt: null,
      startedAt: new Date("2020-01-01T00:00:00Z"),
      contextSnapshot: { issueId: issue.id, prompt: payload },
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner", adapterConfig: { prompt: payload } }, savedInput: payload },
      resultJson: { stdout: payload }, stdoutExcerpt: payload, stderrExcerpt: payload,
    }).returning();
    const observed = createDb(database.connectionString);
    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns }, capture);
    try {
      const state = extracted.createHeartbeatRunState(observed);
      const direct = await state.getRunIssueControl(run.id), active = await state.getActiveRunIssueControlForAgent(agent.id);
      expect(active).toEqual(direct);
      expect(direct).toEqual({ id: run.id, companyId, agentId: agent.id, status: "running", runtimeMode: "legacy",
        runtimeModeResolvedAt: null, startedAt: run.startedAt, createdAt: run.createdAt,
        contextSnapshot: { issueId: issue.id }, runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } } });
      capture.flush();
      const summary = events.find(event => event.event === "paperclip.test_db_response_capture.summary.v1")!;
      expect(summary.completedQueries).toBe(2);
      expect(summary.responseValueBytes).toBeLessThan(2048);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toEqual(run);
      await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, run.id));
      expect((await state.getRunIssueControl(run.id))?.status).toBe("failed");
      expect(await state.getActiveRunIssueControlForAgent(agent.id)).toBeNull();
      expect(await state.getActiveRunIssueControlForAgent(randomUUID())).toBeNull();
      expect(await state.getRunIssueControl(randomUUID())).toBeNull();
    } finally { capture.flush(); await observed.$client.end(); }
  });

  it("preserves native preparation, legacy steering, and typed issue context in issue control reads", async () => {
    const { companyId, agent, issue, state } = await fixture();
    for (const mode of ["native", "legacy"] as const) {
      for (const value of [null, false, 42, [], {}, { nested: true }, "paperclip_runner", "process"]) {
        const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "running", runtimeMode: mode,
          contextSnapshot: { issueId: value }, runnerProfileJson: { adapterDispatch: { adapterType: value } },
        }).returning();
        const narrow = await state.getRunIssueControl(run.id), full = await state.getRun(run.id);
        expect(narrow?.contextSnapshot?.issueId).toEqual(value);
        expect(narrow?.runnerProfileJson).toEqual({ adapterDispatch: { adapterType: value } });
        for (const queueState of ["queued", "deferred", null] as const) {
          const facts = { state: queueState, queueRunRuntimeMode: mode, assignedAgentAdapterType: "paperclip_runner", queuedCommentCount: 1 };
          expect(decideQueuedCommentQueueSteering({ ...facts, activeRun: narrow }))
            .toEqual(decideQueuedCommentQueueSteering({ ...facts, activeRun: full }));
        }
        await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: issue.id }, runtimeModeResolvedAt: new Date("2020-01-01T00:00:00Z") })
          .where(eq(heartbeatRuns.id, run.id));
        const updated = await state.getRunIssueControl(run.id);
        expect(updated?.contextSnapshot).toEqual({ issueId: issue.id });
        expect(updated?.runtimeModeResolvedAt).toEqual(new Date("2020-01-01T00:00:00Z"));
      }
    }
  });

  it("reads cleanup and workspace settlement without transferring saved input or changing the run", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const bulk = "cleanup-saved-input-sentinel🙂".repeat(40_000);
    const sync = { schema: "paperclip.native-workspace-sync.v1", state: "prepared", resourceDisposition: "destroy" };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, issueId: issue.id, runtimeMode: "native", status: "failed",
      errorCode: "provider_transport_failed", error: "Retain saved files", nativePhase: "terminal_failure",
      runnerProfileJson: { nativeWorkspaceSync: sync, nativeResourceDisposition: "keep_running", savedInput: bulk },
      resultJson: { workspaceExportRetry: { requestId: "retry-source" }, stdout: bulk },
      contextSnapshot: { timerClaimWasFirstHeartbeat: true, savedInput: bulk },
      stdoutExcerpt: bulk, stderrExcerpt: bulk,
    }).returning();
    await state.getRunWorkspaceSettlement(run.id);
    const events: Array<Record<string, unknown>> = [];
    const now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { heartbeatRuns }, capture);
    expect(await state.getRunCleanupState(run.id)).toEqual({
      id: run.id, companyId, agentId: agent.id, runtimeMode: run.runtimeMode,
      status: run.status, errorCode: run.errorCode, nativePhase: run.nativePhase,
    });
    expect(await state.getRunWorkspaceSettlement(run.id)).toEqual({
      id: run.id, status: run.status, error: run.error,
      runnerProfileJson: { nativeWorkspaceSync: sync, nativeResourceDisposition: "keep_running" },
      resultJson: { workspaceExportRetry: { requestId: "retry-source" } },
      contextSnapshot: { timerClaimWasFirstHeartbeat: true },
    });
    capture.flush();
    const summary = events.find(event => event.event === "paperclip.test_db_response_capture.summary.v1")!;
    expect(summary.completedQueries).toBe(2);
    expect(summary.responseValueBytes).toBeLessThan(2000);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]).toEqual(run);
    expect(JSON.stringify(events)).not.toContain("cleanup-saved-input-sentinel");
    expect(await state.getRunCleanupState(randomUUID())).toBeNull();
    expect(await state.getRunWorkspaceSettlement(randomUUID())).toBeNull();
  });

  it("preserves JSON types in workspace settlement decisions", async () => {
    const { companyId, agent, state } = await fixture();
    for (const value of [null, false, true, "true", 0, [], { future: [1, "retained"] }]) {
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId: agent.id,
        runnerProfileJson: { nativeWorkspaceSync: value },
        resultJson: { workspaceExportRetry: value },
        contextSnapshot: { timerClaimWasFirstHeartbeat: value },
      }).returning({ id: heartbeatRuns.id });
      const actual = await state.getRunWorkspaceSettlement(run.id);
      expect(actual?.runnerProfileJson?.nativeWorkspaceSync).toEqual(value);
      expect(actual?.resultJson?.workspaceExportRetry).toEqual(value);
      expect(actual?.contextSnapshot?.timerClaimWasFirstHeartbeat).toEqual(value);
    }
  });

  it("retains the consumed queue identity in issue polling summaries", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId, agentId: agent.id, source: "issue", status: "claimed",
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, issueId: issue.id, status: "running",
      startedAt: new Date(), wakeupRequestId: wake.id,
      contextSnapshot: { issueId: issue.id, commentId: "delivered-message", queuedCommentSourceWakeIds: ["coalesced-queue"] },
    }).returning();
    for (const summary of [
      await state.getRunIssueSummary(run.id),
      await state.getActiveRunIssueSummaryForAgent(agent.id),
    ]) {
      expect(summary).toMatchObject({ id: run.id, wakeupRequestId: wake.id, contextCommentId: "delivered-message", queuedCommentSourceWakeIds: ["coalesced-queue"] });
    }
  });

  it("bounds history at the service boundary and keeps company and agent scope", async () => {
    const { companyId, agent, state } = await fixture();
    await db.execute(sql`insert into heartbeat_runs (company_id, agent_id, created_at)
      select ${companyId}::uuid, ${agent.id}::uuid, '2026-01-01'::timestamptz + n * interval '1 second'
      from generate_series(1, 1005) n`);
    const foreign = await fixture();
    await db.insert(heartbeatRuns).values({ companyId: foreign.companyId, agentId: foreign.agent.id });
    const rows = await state.listRuns(companyId);
    expect(rows).toHaveLength(200);
    expect(rows.every(row => row.companyId === companyId && row.agentId === agent.id)).toBe(true);
    expect(rows[0].createdAt.getTime()).toBeGreaterThan(rows[199].createdAt.getTime());
    expect(await state.listRuns(companyId, agent.id, 10000)).toHaveLength(1000);
    expect(await state.listRuns(companyId, agent.id, 1.9)).toHaveLength(1);
    expect(await state.listRuns(companyId, agent.id, -10)).toHaveLength(1);
    expect(await state.listRuns(companyId, agent.id, NaN)).toHaveLength(200);
    expect(await state.listRuns(companyId, foreign.agent.id)).toEqual([]);
  });

  it("lists a previously saved storage retry promise under native recovery truthfully", async () => {
    const { companyId, agent, state } = await fixture();
    const [held] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "failed",
      errorCode: "native_continuation_requires_reconciliation", error: STORAGE_UNAVAILABLE_MESSAGE }).returning();
    const [waiting] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "failed",
      errorCode: STORAGE_UNAVAILABLE_CODE, error: STORAGE_UNAVAILABLE_MESSAGE }).returning();
    for (const summary of [false, true]) {
      const rows = await state.listRuns(companyId, agent.id, 100, { summary });
      expect(rows.find(row => row.id === held.id)?.error).toBe(STORAGE_UNAVAILABLE_HELD_MESSAGE);
      expect(rows.find(row => row.id === waiting.id)?.error).toBe(STORAGE_UNAVAILABLE_MESSAGE);
    }
  });

  it("preserves legacy context text, native issue precedence and summary privacy", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const contexts: unknown[] = [null, [], "legacy", 3, true, {}, {
      issueId: "legacy-issue", taskId: 17, taskKey: { nested: true }, commentId: ["one", 2],
      wakeCommentId: null, wakeReason: false, wakeSource: "   ", wakeTriggerDetail: "héllo\nworld",
      secret: "never return this", prompt: randomBytes(96 * 1024).toString("hex"),
    }];
    for (const [index, contextSnapshot] of contexts.entries()) {
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId: agent.id, issueId: index === contexts.length - 1 ? issue.id : null,
        contextSnapshot: contextSnapshot as Record<string, unknown>,
      }).returning();
      const expected = (await db.execute(sql`select coalesce(issue_id::text, context_snapshot->>'issueId') as "issueId",
        context_snapshot->>'taskId' as "taskId", context_snapshot->>'taskKey' as "taskKey",
        context_snapshot->>'commentId' as "commentId", context_snapshot->>'wakeCommentId' as "wakeCommentId",
        context_snapshot->>'wakeReason' as "wakeReason", context_snapshot->>'wakeSource' as "wakeSource",
        context_snapshot->>'wakeTriggerDetail' as "wakeTriggerDetail" from heartbeat_runs where id = ${run.id}::uuid`))[0];
      for (const summary of [false, true]) {
        const actual = (await state.listRuns(companyId, agent.id, 100, { summary })).find(row => row.id === run.id)!;
        expect(actual.contextSnapshot).toEqual(extracted.summarizeHeartbeatRunContextSnapshot(expected));
        expect(actual.contextSnapshot ?? {}).not.toHaveProperty("secret");
        expect(actual.contextSnapshot ?? {}).not.toHaveProperty("prompt");
      }
    }
  });

  it("projects routine dispatch provenance without returning other context sources", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const [routine, assignment] = await db.insert(heartbeatRuns).values([
      { companyId, agentId: agent.id, issueId: issue.id, invocationSource: "assignment", contextSnapshot: { source: "routine.dispatch" } },
      { companyId, agentId: agent.id, issueId: issue.id, invocationSource: "assignment", contextSnapshot: { source: "issue.update" } },
    ]).returning();

    const rows = await state.listRuns(companyId, agent.id, 100, { summary: true });
    expect(rows.find(row => row.id === routine.id)).toHaveProperty("triggeredByRoutine", true);
    const assignmentRow = rows.find(row => row.id === assignment.id);
    expect(assignmentRow).not.toHaveProperty("triggeredByRoutine");
    expect(assignmentRow?.contextSnapshot).not.toHaveProperty("source");
  });

  it("preserves controller lease cancellation when a large result is bounded", async () => {
    const { companyId, agent, state } = await fixture();
    const cancellation = {
      source: "controller_lease", expected: false, initiator: { type: "system" },
      reason: "Legacy controller lease lost (renewal_rejected)", recordedAt: "2026-01-01T00:00:00Z",
    };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "assignment", status: "cancelled",
      resultJson: { cancellation, providerPrivateData: randomBytes(96 * 1024).toString("hex") },
    }).returning();
    const [stored] = await db.select({ size: sql<number>`pg_column_size(${heartbeatRuns.resultJson})` })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(stored.size).toBeGreaterThan(64 * 1024);
    const bounded = await state.getRun(run.id);
    expect(bounded?.resultJson).not.toHaveProperty("providerPrivateData");
    expect(readRunCancellation(bounded?.resultJson)).toEqual(cancellation);
  });

  it("resumes only the selected agent's run and task session", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const foreign = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "assignment", status: "failed",
      contextSnapshot: { issueId: issue.id }, sessionIdAfter: "our-session",
    }).returning();
    const [foreignRun] = await db.insert(heartbeatRuns).values({
      companyId: foreign.companyId, agentId: foreign.agent.id, invocationSource: "assignment",
      contextSnapshot: { issueId: foreign.issue.id }, sessionIdAfter: "foreign-session",
    }).returning();
    await state.upsertTaskSession({
      companyId, agentId: agent.id, adapterType: agent.adapterType, taskKey: issue.id,
      sessionParamsJson: { sessionId: "our-session", cwd: "/saved-workspace" },
      sessionDisplayId: "our-session", lastRunId: run.id, lastError: null,
    });
    expect(await state.resolveExplicitResumeSessionOverride(agent, { resumeFromRunId: foreignRun.id }, issue.id)).toBeNull();
    expect(await state.resolveExplicitResumeSessionOverride(agent, { resumeFromRunId: run.id }, issue.id)).toMatchObject({
      resumeFromRunId: run.id, issueId: issue.id, taskKey: issue.id,
      sessionDisplayId: "our-session", sessionParams: { sessionId: "our-session", cwd: "/saved-workspace" },
    });
    expect(await state.resolveSessionBeforeForWakeup(agent, issue.id)).toBe("our-session");
    expect(await state.getRuntimeStateWithSessions(agent.id)).toMatchObject({
      companyId, sessionDisplayId: "our-session", sessionParamsJson: { sessionId: "our-session" },
    });
    expect((await state.listRuns(companyId)).map((row) => row.id)).toEqual([run.id]);
  });

  it("pages listRuns with limit and offset in newest-first order", async () => {
    const { companyId, agent, state } = await fixture();
    const insertRun = async (createdAt: string) =>
      (await db.insert(heartbeatRuns).values({
        companyId, agentId: agent.id, invocationSource: "assignment", status: "succeeded",
        createdAt: new Date(createdAt),
      }).returning())[0];
    const oldest = await insertRun("2026-01-01T00:00:00Z");
    const middle = await insertRun("2026-01-02T00:00:00Z");
    const newest = await insertRun("2026-01-03T00:00:00Z");

    expect((await state.listRuns(companyId)).map((row) => row.id)).toEqual([newest.id, middle.id, oldest.id]);
    expect((await state.listRuns(companyId, undefined, 2)).map((row) => row.id)).toEqual([newest.id, middle.id]);
    expect((await state.listRuns(companyId, undefined, 2, { offset: 2 })).map((row) => row.id)).toEqual([oldest.id]);
    expect((await state.listRuns(companyId, undefined, undefined, { offset: 1 })).map((row) => row.id)).toEqual([middle.id, oldest.id]);
  });

  it("subtracts prior cumulative usage while excluding the current run", async () => {
    const { companyId, agent, state } = await fixture();
    await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "assignment", sessionIdAfter: "cumulative",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      usageJson: { rawInputTokens: 800, rawCachedInputTokens: 100, rawOutputTokens: 80 },
    });
    const [current] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "assignment", sessionIdAfter: "cumulative",
      createdAt: new Date("2026-01-02T00:00:00Z"),
      usageJson: { rawInputTokens: 1000, rawCachedInputTokens: 125, rawOutputTokens: 100 },
    }).returning();
    const rawUsage = { inputTokens: 1000, cachedInputTokens: 125, outputTokens: 100 };
    const input = { agentId: agent.id, runId: current.id, sessionId: "cumulative", rawUsage };
    expect(await state.resolveNormalizedUsageForSession({ ...input, usageBasis: "session_cumulative" })).toEqual({
      normalizedUsage: { inputTokens: 200, cachedInputTokens: 25, outputTokens: 20 },
      previousRawUsage: { inputTokens: 800, cachedInputTokens: 100, outputTokens: 80 },
      derivedFromSessionTotals: true,
    });
    expect(await state.resolveNormalizedUsageForSession({ ...input, usageBasis: "per_run" })).toEqual({
      normalizedUsage: rawUsage, previousRawUsage: null, derivedFromSessionTotals: false,
    });
  });

  it("uses the selected session's usage and summary for compaction", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "assignment", sessionIdAfter: "compact",
      usageJson: { rawInputTokens: 90, rawCachedInputTokens: 20, rawInputIncludesCached: false },
      resultJson: { summary: "Continue our task", providerPrivateData: "omit this" },
    }).returning();
    const foreign = await fixture();
    await db.insert(heartbeatRuns).values({
      companyId: foreign.companyId, agentId: foreign.agent.id, invocationSource: "assignment",
      sessionIdAfter: "compact", resultJson: { summary: "Foreign task" },
    });
    const decision = await state.evaluateSessionCompaction({
      agent: { ...agent, runtimeConfig: { heartbeat: { sessionCompaction: { maxRawInputTokens: 100 } } } },
      sessionId: "compact", issueId: issue.id,
    });
    expect(decision).toMatchObject({ rotate: true, reason: "session raw input reached 110 tokens (threshold 100)", previousRunId: run.id });
    expect(decision.handoffMarkdown).toContain("Continue our task");
    expect(decision.handoffMarkdown).not.toContain("Foreign task");
    expect(decision.handoffMarkdown).not.toContain("omit this");
  });

  it.each(["superseded", "cancelled"] as const)("fences %s conversation session writes and clears", async (scenario) => {
    const { companyId, agent, issue, state } = await fixture();
    await db.update(issues).set({
      conversationAgentId: agent.id, conversationUserId: "test-user", conversationState: "active",
      conversationSessionGeneration: 2,
    }).where(eq(issues.id, issue.id));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "assignment", status: "succeeded",
      contextSnapshot: { conversationSessionGeneration: 2 },
    }).returning();
    const input = {
      companyId, agentId: agent.id, adapterType: agent.adapterType, taskKey: issue.id,
      sessionParamsJson: { sessionId: "retained" }, sessionDisplayId: "retained", lastRunId: run.id, lastError: null,
    };
    const saved = await state.upsertTaskSession(input);
    expect(saved?.sessionDisplayId).toBe("retained");
    if (scenario === "superseded") {
      await db.update(issues).set({ conversationSessionGeneration: 3 }).where(eq(issues.id, issue.id));
    } else {
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
    }
    expect(await state.upsertTaskSession({ ...input, sessionDisplayId: "stale" })).toBeNull();
    expect(await state.clearTaskSessions(companyId, agent.id, { taskKey: issue.id, expectedRunId: run.id })).toBe(0);
    const [retained] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.id, saved!.id));
    expect(retained.sessionDisplayId).toBe("retained");
  });

  it("matches latestFailedRunsByAgent within the bounded window with single-pass JSONB extraction", async () => {
    const { companyId, agent: failedAgent, issue, state } = await fixture();
    const [timedOutAgent, supersededAgent, windowCutoffAgent, tiedAgent, tieSucceededWinsAgent, tieFailedWinsAgent] = await db.insert(agents).values([
      { companyId, name: "Timed out agent", adapterType: "process" },
      { companyId, name: "Superseded agent", adapterType: "process" },
      { companyId, name: "Outside window agent", adapterType: "process" },
      { companyId, name: "Tied timestamp agent", adapterType: "process" },
      { companyId, name: "Same-agent tie succeeded wins", adapterType: "process" },
      { companyId, name: "Same-agent tie failed wins", adapterType: "process" },
    ]).returning();
    const largeBlob = randomBytes(96 * 1024).toString("hex");
    const tiedAt = new Date("2026-06-01T00:00:05Z");
    const tieSucceededLowId = randomUUID().replace(/^.{8}/, "00000001");
    const tieSucceededHighId = randomUUID().replace(/^.{8}/, "fffffffe");
    const tieFailedLowId = randomUUID().replace(/^.{8}/, "00000002");
    const tieFailedHighId = randomUUID().replace(/^.{8}/, "ffffffff");
    await db.insert(heartbeatRuns).values([
      // Outside the 10-run window: should be excluded by both SQL and JS filtering.
      {
        companyId, agentId: windowCutoffAgent!.id, status: "failed", createdAt: new Date("2026-06-01T00:00:01Z"),
        resultJson: { costUsd: 9.99 },
      },
      // Superseded failure: newer succeeded run hides the older failed run.
      {
        companyId, agentId: supersededAgent!.id, status: "failed", createdAt: new Date("2026-06-01T00:00:02Z"),
        resultJson: { cost_usd: 1.5, blob: largeBlob },
        usageJson: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, totalTokens: 120 },
      },
      {
        companyId, agentId: supersededAgent!.id, status: "succeeded", createdAt: new Date("2026-06-01T00:00:04Z"),
        contextSnapshot: { issueId: issue.id, prompt: largeBlob },
        resultJson: { total_cost_usd: 2.25, blob: largeBlob },
      },
      // Active failed run with snake_case cost_usd and TOASTed context/result.
      {
        companyId, agentId: failedAgent.id, issueId: issue.id, status: "failed", createdAt: new Date("2026-06-01T00:00:03Z"),
        contextSnapshot: { issueId: issue.id, prompt: largeBlob },
        usageJson: { inputTokens: 250, cachedInputTokens: 50, outputTokens: 75, totalTokens: 325 },
        resultJson: { summary: "Failed cleanly", cost_usd: 0.42, blob: largeBlob },
      },
      // Active timed_out run with non-object usageJson/resultJson.
      {
        companyId, agentId: timedOutAgent!.id, status: "timed_out", createdAt: tiedAt,
        usageJson: ["legacy-array"] as never,
        resultJson: ["legacy-array"] as never,
      },
      // Timestamp tie on another agent with total_cost_usd fallback.
      {
        companyId, agentId: tiedAgent!.id, status: "failed", createdAt: tiedAt,
        resultJson: { total_cost_usd: "0.75" },
      },
      // Same-agent timestamp tie: higher UUID succeeded hides lower UUID failed deterministically.
      {
        id: tieSucceededLowId, companyId, agentId: tieSucceededWinsAgent!.id, status: "failed", createdAt: tiedAt,
      },
      {
        id: tieSucceededHighId, companyId, agentId: tieSucceededWinsAgent!.id, status: "succeeded", createdAt: tiedAt,
      },
      // Same-agent timestamp tie: higher UUID failed wins over lower UUID succeeded deterministically.
      {
        id: tieFailedLowId, companyId, agentId: tieFailedWinsAgent!.id, status: "succeeded", createdAt: tiedAt,
      },
      {
        id: tieFailedHighId, companyId, agentId: tieFailedWinsAgent!.id, status: "failed", createdAt: tiedAt,
      },
      // Newer succeeded run on a different agent inside the window.
      {
        companyId, agentId: supersededAgent!.id, status: "succeeded", createdAt: new Date("2026-06-01T00:00:06Z"),
      },
    ]);

    for (const summary of [true, false]) {
      const fullWindow = await state.listRuns(companyId, undefined, 10, { summary });
      const expected = latestFailedRunsByAgent(fullWindow);
      const actual = await state.listRuns(companyId, undefined, 10, { summary, latestFailuresOnly: true });
      expect(actual).toEqual(expected);
      expect(actual.map((row) => row.agentId)).not.toContain(supersededAgent!.id);
      expect(actual.map((row) => row.agentId)).not.toContain(windowCutoffAgent!.id);
      expect(actual.map((row) => row.agentId)).not.toContain(tieSucceededWinsAgent!.id);
      expect(actual.find((row) => row.agentId === tieFailedWinsAgent!.id)?.id).toBe(tieFailedHighId);
      const failedRow = actual.find((row) => row.agentId === failedAgent.id)!;
      expect(Number(failedRow.costUsd)).toBeCloseTo(0.42);
      expect(Number(failedRow.inputTokens)).toBe(250);
      expect(Number(failedRow.totalTokens)).toBe(325);
      const timedOutRow = actual.find((row) => row.agentId === timedOutAgent!.id)!;
      expect(timedOutRow.costUsd).toBeNull();
      expect(timedOutRow.inputTokens).toBeNull();
      const tiedRow = actual.find((row) => row.agentId === tiedAgent!.id)!;
      expect(Number(tiedRow.costUsd)).toBeCloseTo(0.75);
      // Agent-scoped latestFailuresOnly returns empty when the agent's latest run succeeded.
      expect(await state.listRuns(companyId, supersededAgent!.id, 10, { summary, latestFailuresOnly: true })).toEqual([]);
      expect(await state.listRuns(companyId, failedAgent.id, 10, { summary, latestFailuresOnly: true }))
        .toEqual(latestFailedRunsByAgent(await state.listRuns(companyId, failedAgent.id, 10, { summary })));
    }
  });

  it("extracts resultJson and preloads secret redactions in a single pass without leaking registry data", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const secretValue = `sk-live-${randomBytes(12).toString("hex")}`;
    const longSummary = "x".repeat(600);
    const [withSecret] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      scopeKind: "issue",
      issueId: issue.id,
      status: "failed",
      error: `boom ${secretValue}`,
      resultJson: {
        summary: `${longSummary} ${secretValue}`,
        result: `res ${secretValue}`,
        message: "msg",
        error: "err",
        total_cost_usd: 0.75,
        cost_usd: 0.5,
        costUsd: 0.25,
      },
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_assigned" },
    }).returning();
    const nonObjectResults: unknown[] = [null, [], 123, "legacy", true];
    const nonObjectRunIds: string[] = [];
    for (const value of nonObjectResults) {
      const [inserted] = await db.insert(heartbeatRuns).values({
        companyId,
        agentId: agent.id,
        status: "succeeded",
        resultJson: value as Record<string, unknown>,
      }).returning();
      nonObjectRunIds.push(inserted.id);
    }

    const redactions = createRunSecretRedactionRegistry(db);
    await redactions.register(companyId, withSecret.id, secretValue);

    const listed = await state.listRuns(companyId, agent.id, 20);
    const targetRow = listed.find((row) => row.id === withSecret.id)!;
    expect(targetRow).toBeDefined();
    expect(targetRow.contextSnapshot ?? {}).not.toHaveProperty("paperclipSecretRedactions");
    expect(targetRow).not.toHaveProperty("contextSecretRedactions");
    expect(targetRow.resultJson).toEqual({
      summary: "x".repeat(500),
      result: `res ${secretValue}`,
      message: "msg",
      error: "err",
      total_cost_usd: 0.75,
      cost_usd: 0.5,
      costUsd: 0.25,
    });
    expect(Number(targetRow.costUsd)).toBeCloseTo(0.25);

    for (const runId of nonObjectRunIds) {
      const row = listed.find((entry) => entry.id === runId)!;
      expect(row.resultJson).toBeNull();
      expect(row.costUsd).toBeNull();
    }

    const preloadedRegistries = extracted.readPreloadedHeartbeatRunRedactions(listed);
    expect(preloadedRegistries).toBeDefined();
    expect(preloadedRegistries?.size).toBe(listed.length);

    const noDb = {
      select: vi.fn(() => {
        throw new Error("unexpected database query during preloaded redaction");
      }),
    } as unknown as Db;
    const redacted = await createRunSecretRedactionRegistry(noDb).redactForRuns(
      companyId,
      listed,
      null,
      { preloadedRegistries },
    );
    const redactedTarget = redacted.find((row) => row.id === withSecret.id)!;
    expect(redactedTarget.error).not.toContain(secretValue);
    expect(JSON.stringify(redactedTarget)).not.toContain(secretValue);
  });

  it("does not re-create a plugin session row after the plugin closed the session", async () => {
    const { companyId, agent, state } = await fixture();
    const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {}, clear: () => {} }) };
    const host = buildHostServices(db, randomUUID(), "paperclip.boardroom-test", eventBus as never);
    const { sessionId } = await host.agentSessions.create({ companyId, agentId: agent.id });
    const [created] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.id, sessionId));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, invocationSource: "automation", status: "running",
      contextSnapshot: { taskKey: created.taskKey },
    }).returning();
    const input = {
      companyId, agentId: agent.id, adapterType: agent.adapterType, taskKey: created.taskKey,
      sessionParamsJson: { sessionId: "provider-session" }, sessionDisplayId: "provider-session",
      lastRunId: run.id, lastError: null,
    };

    // A run of an open session still saves its session state on the plugin's row.
    expect(await state.upsertTaskSession(input)).toMatchObject({ id: sessionId, sessionDisplayId: "provider-session" });

    // The plugin closes the session on the terminal run event, before run
    // finalization writes the session state again.
    await host.agentSessions.close({ companyId, sessionId });
    expect(await state.upsertTaskSession({ ...input, sessionDisplayId: "late-finalization" })).toBeNull();
    expect(await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.taskKey, created.taskKey))).toEqual([]);
    host.dispose();
  });

  it("materializes paged_runs with inline literal LIMIT and extracts 200 TOASTed runs without jsonb_path_query_first or jsonb_to_record", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const toastPrompt = randomBytes(24 * 1024).toString("hex");
    const toastStdout = randomBytes(24 * 1024).toString("hex");
    const baseMs = Date.parse("2026-07-01T00:00:00.000Z");

    const rowsToInsert = Array.from({ length: 230 }, (_, idx) => ({
      companyId,
      agentId: agent.id,
      scopeKind: "issue" as const,
      issueId: issue.id,
      status: idx % 7 === 0 ? ("failed" as const) : ("succeeded" as const),
      createdAt: new Date(baseMs + idx * 1000),
      startedAt: new Date(baseMs + idx * 1000),
      finishedAt: new Date(baseMs + idx * 1000 + 500),
      usageJson: { inputTokens: 100 + idx, cachedInputTokens: 10, outputTokens: 25, totalTokens: 125 + idx },
      contextSnapshot: {
        issueId: issue.id,
        wakeReason: "issue_assigned",
        ...(idx === 229 ? { source: "routine.dispatch" } : {}),
        prompt: idx < 30 || idx >= 210 ? toastPrompt : "short",
      },
      resultJson: {
        summary: `${"s".repeat(520)}-${idx}`,
        costUsd: 0.12,
        stdout: idx < 30 || idx >= 210 ? toastStdout : "ok",
      },
    }));
    for (let offset = 0; offset < rowsToInsert.length; offset += 50) {
      await db.insert(heartbeatRuns).values(rowsToInsert.slice(offset, offset + 50));
    }
    await db.execute(sql`analyze heartbeat_runs;`);

    const captured = await captureClientQueries(db, () => state.listRuns(companyId, agent.id, 200));
    expect(captured.result).toHaveLength(200);
    expect(captured.result[0]?.triggeredByRoutine).toBe(true);
    expect((captured.result[0]?.resultJson as Record<string, unknown> | null)?.summary).toBe("s".repeat(500));
    expect(Number(captured.result[0]?.costUsd)).toBeCloseTo(0.12);

    const listQuery = captured.queries.find((q) => q.query.toLowerCase().includes("paged_runs"))!;
    expect(listQuery).toBeDefined();
    expect(listQuery.query.toLowerCase()).toContain("as materialized");
    expect(listQuery.query.toLowerCase()).toContain("limit 200");
    expect(listQuery.query.toLowerCase()).not.toMatch(/limit\s+\$\d+/);
    expect(listQuery.query.toLowerCase()).not.toContain("jsonb_path_query_first");
    expect(listQuery.query.toLowerCase()).not.toContain("jsonb_to_record");

    const reserved = await (db.$client as unknown as { reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }> }).reserve();
    let genericPlan: Awaited<ReturnType<typeof explainGenericPlan>>;
    try {
      const pinnedDb = { $client: Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => {
        let text = strings[0] ?? "";
        vals.forEach((_v, idx) => { text += `$${idx + 1}${strings[idx + 1] ?? ""}`; });
        return reserved.unsafe(text, vals);
      }, { unsafe: reserved.unsafe.bind(reserved) }) } as unknown as typeof db;
      genericPlan = await explainGenericPlan(pinnedDb, listQuery);
    } finally {
      reserved.release();
    }
    expect(genericPlan.some((node) => node.type === "CTE Scan")).toBe(true);

    const preloadedRegistries = extracted.readPreloadedHeartbeatRunRedactions(captured.result);
    const noDb = {
      select: vi.fn(() => {
        throw new Error("unexpected database query");
      }),
    } as unknown as Db;
    const redacted = await createRunSecretRedactionRegistry(noDb).redactForRuns(
      companyId,
      captured.result,
      null,
      { preloadedRegistries },
    );
    expect(redacted).toHaveLength(200);
    expect(redacted[0]).toBe(captured.result[0]);
  });

  it("detoasts result_json and context_snapshot via single-pass lateral extraction in summary and default listRuns", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const secretValue = "sk-lateral-detoast-secret-9999999999";
    const [richRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      scopeKind: "issue",
      issueId: issue.id,
      status: "failed",
      usageJson: {
        inputTokens: 400,
        cachedInputTokens: 100,
        outputTokens: 50,
        totalTokens: 450,
        provider: "openai",
        model: "gpt-5",
        billingType: "metered_api",
        costUsdExact: "0.0425",
      },
      contextSnapshot: {
        issueId: issue.id,
        taskId: "task-1",
        taskKey: "key-1",
        commentId: "comment-1",
        wakeCommentId: "wake-comment-1",
        wakeReason: "issue_assigned",
        wakeSource: "assignment",
        wakeTriggerDetail: "manual",
        source: "routine.dispatch",
      },
      resultJson: {
        summary: `${"a".repeat(110)} ${secretValue} tail`,
        result: "fallback result ignored when summary present",
        billingType: "metered_api",
        cacheAdjustedCostUsd: 0.03,
        costUsdExact: "0.0425",
        costUsd: 0.0425,
        cost_usd: 0.0425,
        total_cost_usd: 0.0425,
        providerAccounting: { externallyBilled: true, usage: null, cost: null },
        sourceResolvedWatchdogFold: {
          sourceIssueId: issue.id,
          sourceIssueIdentifier: "TSK-1",
          sourceIssueStatus: "done",
          sameRunEvidenceKind: "comment",
          sameRunEvidenceId: "ev-1",
          sameRunEvidenceAt: "2026-07-01T00:00:00.000Z",
          silenceStartedAt: "2026-07-01T00:00:00.000Z",
          silenceAgeMs: 12000,
          evaluationIssueId: issue.id,
          evaluationIssueIdentifier: "TSK-1",
          cleanup: {
            attempted: true,
            outcome: "terminated",
            adapterType: "codex_local",
            pid: 1234,
            processGroupId: 1234,
            error: "none",
          },
        },
        stdout: randomBytes(16 * 1024).toString("hex"),
      },
    }).returning();

    const [fallbackResultRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      status: "succeeded",
      contextSnapshot: { wakeReason: "timer" },
      resultJson: {
        summary: "   ",
        result: `${"r".repeat(140)}`,
        cost_usd: 0.15,
      },
    }).returning();

    const [nonObjectRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      status: "succeeded",
      contextSnapshot: "legacy-string" as unknown as Record<string, unknown>,
      resultJson: 123 as unknown as Record<string, unknown>,
    }).returning();

    await createRunSecretRedactionRegistry(db).register(companyId, richRun.id, secretValue);

    const summaryCapture = await captureClientQueries(db, () =>
      state.listRuns(companyId, agent.id, 50, { summary: true }),
    );
    const summarySql = summaryCapture.queries.find((q) => q.query.toLowerCase().includes("paged_runs"))!.query;
    const resultJsonRefs = (summarySql.match(/"heartbeat_runs"\."result_json"/g) ?? []).length;
    const contextSnapshotRefs = (summarySql.match(/"heartbeat_runs"\."context_snapshot"/g) ?? []).length;
    expect(summarySql.toLowerCase()).toContain("left join lateral");
    expect(summarySql.toLowerCase()).not.toContain("jsonb_to_record");
    expect(summarySql.toLowerCase()).not.toContain("jsonb_path_query_first");
    expect(resultJsonRefs).toBeLessThanOrEqual(2);
    expect(contextSnapshotRefs).toBeLessThanOrEqual(2);

    const richSummary = summaryCapture.result.find((row) => row.id === richRun.id)!;
    expect(richSummary.triggeredByRoutine).toBe(true);
    expect(Number(richSummary.costUsd)).toBeCloseTo(0.0425);
    expect(richSummary.contextSnapshot).toEqual({
      issueId: issue.id,
      taskId: "task-1",
      taskKey: "key-1",
      commentId: "comment-1",
      wakeCommentId: "wake-comment-1",
      wakeReason: "issue_assigned",
      wakeSource: "assignment",
      wakeTriggerDetail: "manual",
    });
    const richResult = richSummary.resultJson as Record<string, unknown>;
    expect(String(richResult.summary)).not.toContain(secretValue);
    expect(String(richResult.summary).length).toBeLessThanOrEqual(120);
    expect(richResult.billingType).toBe("metered_api");
    expect(richResult.cacheAdjustedCostUsd).toBe(0.03);
    expect(richResult.costUsdExact).toBe("0.0425");
    expect(richResult.providerAccounting).toEqual({ externallyBilled: true, usage: null, cost: null });
    expect(richResult.sourceResolvedWatchdogFold).toEqual({
      sourceIssueId: issue.id,
      sourceIssueIdentifier: "TSK-1",
      sourceIssueStatus: "done",
      sameRunEvidenceKind: "comment",
      sameRunEvidenceId: "ev-1",
      sameRunEvidenceAt: "2026-07-01T00:00:00.000Z",
      silenceStartedAt: "2026-07-01T00:00:00.000Z",
      silenceAgeMs: 12000,
      evaluationIssueId: issue.id,
      evaluationIssueIdentifier: "TSK-1",
      cleanup: {
        attempted: true,
        outcome: "terminated",
        adapterType: "codex_local",
        pid: 1234,
        processGroupId: 1234,
        error: "none",
      },
    });

    const fallbackSummary = summaryCapture.result.find((row) => row.id === fallbackResultRun.id)!;
    expect(fallbackSummary.resultJson).toEqual({
      result: "r".repeat(120),
      cost_usd: 0.15,
    });
    expect(Number(fallbackSummary.costUsd)).toBeCloseTo(0.15);

    const nonObjectSummary = summaryCapture.result.find((row) => row.id === nonObjectRun.id)!;
    expect(nonObjectSummary.contextSnapshot).toBeNull();
    expect(nonObjectSummary.resultJson).toBeNull();
    expect(nonObjectSummary.costUsd).toBeNull();

    const latestFailuresCapture = await captureClientQueries(db, () =>
      state.listRuns(companyId, undefined, 50, { summary: true, latestFailuresOnly: true }),
    );
    const latestFailuresSql = latestFailuresCapture.queries.find((q) => q.query.toLowerCase().includes("latest_failures"))!.query;
    expect(latestFailuresSql.toLowerCase()).toContain("left join lateral");
    expect((latestFailuresSql.match(/"heartbeat_runs"\."result_json"/g) ?? []).length).toBeLessThanOrEqual(2);
    expect((latestFailuresSql.match(/"heartbeat_runs"\."context_snapshot"/g) ?? []).length).toBeLessThanOrEqual(2);
  });
});
