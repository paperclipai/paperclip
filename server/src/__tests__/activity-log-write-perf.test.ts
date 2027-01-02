import os from "node:os";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog, agents, companies, createDb, heartbeatRuns, instanceSettings, issues, type Db,
} from "@paperclipai/db";
import {
  logActivitiesBatch, logActivity, type ActivityPublication, type LogActivityInput,
} from "../services/activity-log.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const companyId = "00000000-0000-4000-8000-000000000011";
const agentId = "00000000-0000-4000-8000-000000000012";
const runId = "00000000-0000-4000-8000-000000000013";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeInput(overrides: Partial<LogActivityInput> = {}): LogActivityInput {
  return {
    companyId, actorType: "agent", actorId: agentId, action: "agent.updated",
    entityType: "agent", entityId: agentId, agentId, runId, ...overrides,
  };
}

function defaultSettingsRow() {
  return [{
    id: randomUUID(),
    singletonKey: "default",
    general: { censorUsernameInLogs: false },
    experimental: {},
  }];
}

function createTrackingDb(onSelect?: (table: unknown) => Promise<Array<Record<string, unknown>>>) {
  const queriedTables: unknown[] = [];
  const insertedRows: Array<Record<string, unknown>> = [];
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          queriedTables.push(table);
          if (onSelect) return onSelect(table);
          if (table === instanceSettings) return Promise.resolve(defaultSettingsRow());
          if (table === heartbeatRuns) return Promise.resolve([{ responsibleUserId: "run-owner" }]);
          return Promise.resolve([]);
        },
      }),
    }),
    insert: () => ({
      values: (rows: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const list = Array.isArray(rows) ? rows : [rows];
        insertedRows.push(...list);
        return { returning: () => Promise.resolve(list.map((_, i) => ({ id: `act-${i + 1}` }))) };
      },
    }),
  } as unknown as Db;
  return { db, queriedTables, insertedRows };
}

async function runOverlapCheck(run: (db: Db) => Promise<void>) {
  const settingsGate = deferred<Array<Record<string, unknown>>>();
  const runGate = deferred<Array<Record<string, unknown>>>();
  let settingsStarted = false;
  let runStarted = false;
  const bothStarted = deferred<void>();
  const tracking = createTrackingDb((table) => {
    if (table === instanceSettings) {
      settingsStarted = true;
      if (settingsStarted && runStarted) bothStarted.resolve();
      return settingsGate.promise;
    }
    if (table === heartbeatRuns) {
      runStarted = true;
      if (settingsStarted && runStarted) bothStarted.resolve();
      return runGate.promise;
    }
    return Promise.resolve([]);
  });
  const pending = run(tracking.db);
  const mode = await Promise.race([
    bothStarted.promise.then(() => "parallel"),
    new Promise<string>((resolve) => setTimeout(() => resolve("serial"), 50)),
  ]);
  settingsGate.resolve(defaultSettingsRow());
  runGate.resolve([{ responsibleUserId: "run-owner" }]);
  await pending;
  return { mode, insertedRows: tracking.insertedRows };
}

describe("activity-log write wave performance", () => {
  it("skips instance_settings lookup in logActivity when details are null or omitted", async () => {
    const { db, queriedTables, insertedRows } = createTrackingDb();
    const publications: ActivityPublication[] = [];
    await logActivity(db, makeInput({ details: null }), publications);
    await logActivity(db, makeInput({ details: undefined }), publications);
    expect(queriedTables.filter((t) => t === instanceSettings)).toHaveLength(0);
    expect(insertedRows.map((r) => [r.details, r.responsibleUserId])).toEqual([
      [null, "run-owner"],
      [null, "run-owner"],
    ]);
  });

  it("skips instance_settings lookup in logActivitiesBatch when all inputs have null details", async () => {
    const { db, queriedTables, insertedRows } = createTrackingDb();
    await logActivitiesBatch(db, [
      makeInput({ entityId: "00000000-0000-4000-8000-000000000021", details: null }),
      makeInput({ entityId: "00000000-0000-4000-8000-000000000022", details: undefined }),
    ], []);
    expect(queriedTables.filter((t) => t === instanceSettings)).toHaveLength(0);
    expect(insertedRows.map((r) => [r.details, r.responsibleUserId])).toEqual([
      [null, "run-owner"],
      [null, "run-owner"],
    ]);
  });

  it("overlaps instance_settings redactor lookup with responsible-user resolution in logActivity", async () => {
    const { mode, insertedRows } = await runOverlapCheck(async (db) => {
      await logActivity(db, makeInput({ details: { note: "hello" } }), []);
    });
    expect(mode).toBe("parallel");
    expect(insertedRows[0]?.responsibleUserId).toBe("run-owner");
    expect(insertedRows[0]?.details).toEqual({ note: "hello" });
  });

  it("overlaps instance_settings redactor lookup with responsible-user resolution in logActivitiesBatch", async () => {
    const { mode, insertedRows } = await runOverlapCheck(async (db) => {
      await logActivitiesBatch(db, [
        makeInput({ entityId: "00000000-0000-4000-8000-000000000031", details: { seq: 1 } }),
        makeInput({ entityId: "00000000-0000-4000-8000-000000000032", details: null }),
      ], []);
    });
    expect(mode).toBe("parallel");
    expect(insertedRows.map((r) => r.details)).toEqual([{ seq: 1 }, null]);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("activity-log parallel preparation inside db.transaction", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-activity-write-perf-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("commits logActivity and logActivitiesBatch inside db.transaction with identical redaction and attribution", async () => {
    const testCompanyId = randomUUID();
    const testAgentId = randomUUID();
    const testIssueId = randomUUID();
    const testRunId = randomUUID();
    const currentUsername = os.userInfo().username;

    await db.insert(companies).values({
      id: testCompanyId,
      name: "TxPerfCo",
      issuePrefix: `P${testCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "default-owner",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: testAgentId,
      companyId: testCompanyId,
      name: "PerfAgent",
      role: "engineer",
      status: "running",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: testIssueId,
      companyId: testCompanyId,
      title: "TxPerf issue",
      status: "in_progress",
      scope: "board",
      responsibleUserId: "issue-owner",
    });
    await db.insert(heartbeatRuns).values({
      id: testRunId,
      companyId: testCompanyId,
      agentId: testAgentId,
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: {},
      responsibleUserId: "run-owner",
    });

    await instanceSettingsService(db).updateGeneral({ censorUsernameInLogs: true });
    try {
      const publications: ActivityPublication[] = [];
      const base = { companyId: testCompanyId, actorType: "agent" as const, actorId: testAgentId, agentId: testAgentId, runId: testRunId };
      await db.transaction(async (tx) => {
        await logActivity(tx as unknown as Db, { ...base, action: "issue.updated", entityType: "issue", entityId: testIssueId, details: { workspacePath: `/Users/${currentUsername}/single` } }, publications);
        await logActivity(tx as unknown as Db, { ...base, action: "agent.updated", entityType: "agent", entityId: testAgentId, details: null }, publications);
        await logActivitiesBatch(tx as unknown as Db, [
          { ...base, action: "issue.comment_added", entityType: "issue", entityId: testIssueId, details: { workspacePath: `/Users/${currentUsername}/batch` } },
          { ...base, action: "agent.updated", entityType: "agent", entityId: testAgentId, details: null },
        ], publications);
      });

      expect(publications).toHaveLength(4);
      const rows = await db
        .select({ responsibleUserId: activityLog.responsibleUserId, details: activityLog.details })
        .from(activityLog)
        .where(eq(activityLog.companyId, testCompanyId));

      expect(rows).toHaveLength(4);
      expect(rows.every((r) => r.responsibleUserId === "run-owner")).toBe(true);
      const withDetails = rows.filter((r) => r.details !== null);
      expect(withDetails).toHaveLength(2);
      expect(rows.filter((r) => r.details === null)).toHaveLength(2);
      for (const row of withDetails) {
        expect(JSON.stringify(row.details)).not.toContain(currentUsername);
      }
    } finally {
      await instanceSettingsService(db).updateGeneral({ censorUsernameInLogs: false });
    }
  }, 20_000);
});
