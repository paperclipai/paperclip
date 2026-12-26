import os from "node:os";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  subscribeDatabaseWork,
  type Db,
} from "@paperclipai/db";
import {
  createActivityDetailsRedactor,
  logActivitiesBatch,
  logActivity,
  persistActivity,
  resolveResponsibleUserIdForActivity,
  type ActivityPublication,
  type LogActivityInput,
} from "../services/activity-log.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

type TableRows = Map<unknown, Array<Record<string, unknown>>>;

const companyId = "00000000-0000-4000-8000-000000000001";
const agentId = "00000000-0000-4000-8000-000000000002";
const issueId = "00000000-0000-4000-8000-000000000003";
const runId = "00000000-0000-4000-8000-000000000004";
const missingRunId = "00000000-0000-4000-8000-000000000005";
const agentApiKeyId = "00000000-0000-4000-8000-000000000006";
const missingAgentApiKeyId = "00000000-0000-4000-8000-000000000007";

function createReader(rowsByTable: TableRows) {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          expect(condition).toBeDefined();
          return Promise.resolve(rowsByTable.get(table) ?? []);
        },
      }),
    }),
  } as unknown as Db;
}

function activityInput(overrides: Partial<LogActivityInput> = {}): LogActivityInput {
  return {
    companyId,
    actorType: "agent",
    actorId: agentId,
    action: "issue.updated",
    entityType: "issue",
    entityId: issueId,
    agentId,
    ...overrides,
  };
}

describe("resolveResponsibleUserIdForActivity", () => {
  it("attributes user actions directly without database lookups", async () => {
    const db = {
      select: () => {
        throw new Error("user attribution should not query the database");
      },
    } as unknown as Db;

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      actorType: "user",
      actorId: "user-1",
      entityType: "company",
      entityId: companyId,
    }))).resolves.toBe("user-1");
  });

  it("prefers the heartbeat run responsible user", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [heartbeatRuns, [{ responsibleUserId: "run-user" }]],
      [issues, [{ responsibleUserId: "issue-user", createdByUserId: null }]],
      [agentApiKeys, [{ responsibleUserId: "key-user" }]],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      runId,
      agentApiKeyId,
    }))).resolves.toBe("run-user");
  });

  it("falls back to issue attribution when the run is unavailable", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [heartbeatRuns, []],
      [issues, [{ responsibleUserId: "issue-user", createdByUserId: "creator-user" }]],
      [agentApiKeys, [{ responsibleUserId: "key-user" }]],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      runId: missingRunId,
      agentApiKeyId,
    }))).resolves.toBe("issue-user");
  });

  it("uses explicit issue context for non-issue activity", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [issues, [{ responsibleUserId: "issue-user", createdByUserId: null }]],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      entityType: "heartbeat_run",
      entityId: runId,
      issueId,
    }))).resolves.toBe("issue-user");
  });

  it("uses the active agent API key responsible user for no-run actions", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [agentApiKeys, [{ responsibleUserId: "key-user" }]],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      entityType: "agent",
      entityId: agentId,
      agentApiKeyId,
    }))).resolves.toBe("key-user");
  });

  it("falls back to the company default responsible user", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [agentApiKeys, []],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      entityType: "company",
      entityId: companyId,
      agentApiKeyId: missingAgentApiKeyId,
    }))).resolves.toBe("default-user");
  });

  it("uses issue creator attribution when responsibleUserId is absent", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [issues, [{ responsibleUserId: null, createdByUserId: "creator-user" }]],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput())).resolves.toBe("creator-user");
  });

  it("ignores malformed UUID-backed identifiers", async () => {
    const db = createReader(new Map<unknown, Array<Record<string, unknown>>>([
      [heartbeatRuns, [{ responsibleUserId: "run-user" }]],
      [issues, [{ responsibleUserId: "issue-user", createdByUserId: null }]],
      [agentApiKeys, [{ responsibleUserId: "key-user" }]],
      [companies, [{ defaultResponsibleUserId: "default-user" }]],
    ]));

    await expect(resolveResponsibleUserIdForActivity(db, activityInput({
      runId: "not-a-run-uuid",
      entityId: "not-an-issue-uuid",
      agentApiKeyId: "not-a-key-uuid",
      details: { issueId },
    }))).resolves.toBe("default-user");
  });
});

describe("persistActivity lock-contention retry", () => {
  it("waits only while holding no parent lock and waits next for a busy NOWAIT parent", async () => {
    const calls: string[] = [];
    const lockError = (code: string) => Object.assign(new Error("Failed query"), { cause: { code } });
    const tableName = (table: unknown) =>
      table === heartbeatRuns ? "run" : table === agents ? "agent" : table === companies ? "company" : "other";
    let agentBusy = true;
    const tx = {
      select: () => ({ from: (table: unknown) => ({ where: () => ({
        for: async (strength: string, options?: { noWait?: boolean }) => {
          calls.push(`${tableName(table)}:${strength}${options?.noWait ? ":nowait" : ""}`);
          if (tableName(table) === "agent" && options?.noWait && agentBusy) {
            agentBusy = false;
            throw lockError("55P03");
          }
          return [{ id: "parent" }];
        },
      }) }) }),
      insert: () => ({ values: () => ({ returning: async () => {
        calls.push("insert");
        return [{ id: "activity-1" }];
      } }) }),
    };
    const db = {
      insert: () => ({ values: () => ({ returning: async () => {
        calls.push("plain insert");
        throw lockError("40P01");
      } }) }),
      transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    } as unknown as Db;

    const { activity } = await persistActivity(db, activityInput({
      actorType: "user", actorId: "user-1", agentId, runId,
      action: "agent.updated", entityType: "agent", entityId: agentId,
    }));

    expect(activity).toEqual({ id: "activity-1" });
    expect(calls).toEqual([
      "plain insert",
      "run:key share",
      "agent:key share:nowait",
      "agent:key share",
      "run:key share:nowait",
      "company:key share:nowait",
      "insert",
    ]);
  });

  it("does not retry an error that is not lock contention", async () => {
    const insert = vi.fn(async () => {
      throw Object.assign(new Error("Failed query"), { cause: { code: "23503" } });
    });
    const transaction = vi.fn();
    const db = { insert: () => ({ values: () => ({ returning: insert }) }), transaction } as unknown as Db;

    await expect(persistActivity(db, activityInput({
      actorType: "user", actorId: "user-1", agentId, runId,
      action: "agent.updated", entityType: "agent", entityId: agentId,
    }))).rejects.toThrow("Failed query");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("logActivity responsible-user stamping", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-activity-responsible-user-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("persists API-key attribution for an out-of-run action", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const agentApiKeyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "default-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(agentApiKeys).values({
      id: agentApiKeyId,
      companyId,
      agentId,
      name: "test",
      keyHash: `hash-${agentApiKeyId}`,
      responsibleUserId: "key-user",
    });

    const postCommitPublications: ActivityPublication[] = [];
    await logActivity(db, activityInput({
      companyId,
      actorId: agentId,
      agentId,
      entityType: "agent",
      entityId: agentId,
      agentApiKeyId,
    }), postCommitPublications);

    expect(postCommitPublications).toHaveLength(1);
    expect(postCommitPublications[0]).toMatchObject({
      companyId,
      payload: {
        action: "issue.updated",
        entityType: "agent",
        entityId: agentId,
      },
    });

    const row = await db
      .select({ responsibleUserId: activityLog.responsibleUserId })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId))
      .then((rows) => rows[0]);

    expect(row?.responsibleUserId).toBe("key-user");
  });

  it("reuses a supplied redactor and skips nested savepoints when persistActivity runs inside a PgTransaction", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const currentUsername = os.userInfo().username;

    await db.insert(companies).values({
      id: companyId,
      name: "TxActivityCo",
      issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "tx-owner",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Transactional activity issue",
      status: "todo",
      scope: "board",
      responsibleUserId: "tx-owner",
    });

    await instanceSettingsService(db).updateGeneral({
      censorUsernameInLogs: true,
    });
    try {
      const redactor = await createActivityDetailsRedactor(db);
      const settledHints: string[] = [];
      const unsubscribe = subscribeDatabaseWork(
        db,
        DELIVERY_QUEUES.mcpEvents,
        (event, hints) => {
          if (event === "settled" && hints) {
            settledHints.push(...hints);
          }
        },
      );

      try {
        await db.transaction(async (tx) => {
          const nestedTxSpy = vi.spyOn(tx, "transaction");
          await persistActivity(
            tx as unknown as Db,
            {
              companyId,
              actorType: "user",
              actorId: "tx-owner",
              action: "issue.comment_added",
              entityType: "issue",
              entityId: issueId,
              issueId,
              responsibleUserIdOverride: "tx-owner",
              details: {
                workspacePath: `/Users/${currentUsername}/project`,
              },
            },
            undefined,
            { redactor },
          );
          expect(nestedTxSpy).not.toHaveBeenCalled();
        });
      } finally {
        unsubscribe();
      }

      expect(settledHints).toContain(`task:${issueId}`);
      const [stored] = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId));
      const workspacePath = String(
        (stored?.details as Record<string, unknown> | null)?.workspacePath ?? "",
      );
      expect(workspacePath).not.toContain(currentUsername);
    } finally {
      await instanceSettingsService(db).updateGeneral({
        censorUsernameInLogs: false,
      });
    }
  });

  // PAPERCLIP-BACKEND-AT lost the deadlock in the issue activity transaction
  // that this module opens. PAPERCLIP-BACKEND-B7 lost it in the single
  // autocommit insert used for other activity (agent.updated on another agent).
  it.each([
    { label: "issue activity in its own transaction", entity: "issue" as const },
    { label: "agent activity as one autocommit insert", entity: "agent" as const },
  ])("retries self-owned $label that loses a deadlock instead of failing it", async ({ entity }) => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const targetAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Deadlock", issuePrefix: `D${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Writer", adapterType: "process", status: "running", permissions: {} },
      { id: targetAgentId, companyId, name: "Target", adapterType: "process", status: "idle", permissions: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Target", status: "in_progress" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running",
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: {} });

    // The activity insert takes foreign-key share locks on the company, agent
    // and run rows in turn. The competitor holds the run row and then asks for
    // the agent row, which the insert already share-locked, so Postgres aborts
    // one side with 40P01. The competitor's longer deadlock_timeout makes the
    // activity write the deterministic loser, as in the production events.
    let runLocked!: () => void, activityBlocked!: () => void;
    const runLock = new Promise<void>(resolve => { runLocked = resolve; });
    const blocked = new Promise<void>(resolve => { activityBlocked = resolve; });
    const competitor = db.transaction(async tx => {
      await tx.execute(sql`set local deadlock_timeout = '30s'`);
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
      runLocked();
      await blocked;
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
    });
    await runLock;

    const entityId = entity === "issue" ? issueId : targetAgentId;
    const publications: ActivityPublication[] = [];
    const write = logActivity(db, activityInput(entity === "issue"
      ? { companyId, actorId: agentId, agentId, runId, action: "issue.comment_added", entityId,
        details: { commentId: "comment-1" } }
      : { companyId, actorId: agentId, agentId, runId, action: "agent.updated", entityType: "agent", entityId,
        details: { changedTopLevelKeys: ["adapterConfig"] } }), publications);
    const settled = write.then(() => null, (error: unknown) => error);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await db.execute<{ count: number }>(sql`
          select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query ilike 'insert into "activity_log"%'`);
        expect(waiting?.count).toBe(1);
      }, { timeout: 10_000, interval: 25 });
    } finally {
      // Release the competitor even when the wait check fails, so no
      // transaction keeps its row locks into later tests.
      activityBlocked();
      await Promise.allSettled([competitor, settled]);
    }
    await competitor;

    expect(await settled).toBeNull();
    const saved = await write;
    const rows = await db.select({ id: activityLog.id, runId: activityLog.runId })
      .from(activityLog).where(eq(activityLog.entityId, entityId));
    expect(rows).toEqual([{ id: saved!.id, runId }]);
    expect(publications).toHaveLength(1);
  }, 30_000);

  // PAPERCLIP-BACKEND-D1 (agent.updated) and -D4 (agent.hire_created): one
  // agent run sent a burst of parallel runner API mutations. Each mutation's
  // runner authorization locks the run row and then the actor agent row
  // FOR UPDATE, so every retry of the route's activity insert met a new
  // competitor in the same order and lost all of its attempts. The batch case
  // checks that an owned multi-row write collects every row's parents.
  it.each([
    { label: "issue activity in its own transaction", shape: "issue" as const },
    { label: "agent.updated activity as one autocommit insert", shape: "agent.updated" as const },
    { label: "agent.hire_created activity as one autocommit insert", shape: "agent.hire_created" as const },
    { label: "batch whose rows have different agent and run parents", shape: "batch" as const },
  ])("keeps self-owned $label from losing every retry to repeated run-then-agent lockers", async ({ shape }) => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const targetAgentId = randomUUID(), targetRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Burst", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Hirer", adapterType: "process", status: "running", permissions: {} },
      { id: targetAgentId, companyId, name: "Report", adapterType: "process", status: "idle", permissions: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Hiring", status: "in_progress" });
    await db.insert(heartbeatRuns).values([
      { id: runId, companyId, agentId, status: "running",
        invocationSource: "assignment", triggerDetail: "system", contextSnapshot: {} },
      { id: targetRunId, companyId, agentId: targetAgentId, status: "running",
        invocationSource: "assignment", triggerDetail: "system", contextSnapshot: {} },
    ]);

    let writeSettled = false;
    let firstRunLocked!: () => void;
    const runLock = new Promise<void>(resolve => { firstRunLocked = resolve; });
    // Each competitor holds the run row, waits until the activity writer is
    // blocked on a row lock, and then asks for the agent row. Its longer
    // deadlock_timeout makes the activity write the loser of any cycle.
    const competeOnce = (first: boolean) => db.transaction(async tx => {
      await tx.execute(sql`set local deadlock_timeout = '30s'`);
      const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
      if (first) firstRunLocked();
      await vi.waitFor(async () => {
        if (writeSettled) return;
        const [waiting] = await db.execute<{ count: number }>(sql`
          select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and pid <> ${self!.pid}`);
        expect(waiting?.count).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 10 });
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
    });
    const competitors = (async () => {
      for (let round = 0; round < 8 && !writeSettled; round += 1) await competeOnce(round === 0);
    })();
    await runLock;

    const entityId = shape === "issue" ? issueId : targetAgentId;
    const agentUpdated = activityInput({ companyId, actorId: agentId, agentId, runId, action: "agent.updated",
      entityType: "agent", entityId, details: { changedTopLevelKeys: ["reportsTo"] } });
    const hireCreated = activityInput({ companyId, actorId: agentId, agentId, runId, action: "agent.hire_created",
      entityType: "agent", entityId, details: { name: "Report", requiresApproval: false, approvalId: null } });
    const inputs = shape === "issue"
      ? [activityInput({ companyId, actorId: agentId, agentId, runId, action: "issue.comment_added", entityId,
        details: { commentId: "comment-1" } })]
      : shape === "agent.updated"
        ? [agentUpdated]
        : shape === "agent.hire_created"
          ? [hireCreated]
          : [hireCreated, { ...agentUpdated, actorId: targetAgentId, agentId: targetAgentId, runId: targetRunId }];
    const publications: ActivityPublication[] = [];
    const write = inputs.length === 1
      ? logActivity(db, inputs[0]!, publications).then(saved => (saved ? [saved] : []))
      : logActivitiesBatch(db, inputs, publications);
    const settled = write.then(() => null, (error: unknown) => error).finally(() => { writeSettled = true; });
    const [competition] = await Promise.allSettled([competitors, settled]);

    expect(competition.status).toBe("fulfilled");
    expect(await settled).toBeNull();
    const saved = await write;
    const rows = await db.select({ id: activityLog.id, action: activityLog.action, runId: activityLog.runId })
      .from(activityLog).where(eq(activityLog.entityId, entityId));
    type RunKeyed = { runId?: string | null };
    const byRun = (a: RunKeyed, b: RunKeyed) => (a.runId ?? "").localeCompare(b.runId ?? "");
    expect(rows.map(({ action, runId }) => ({ action, runId })).sort(byRun))
      .toEqual(inputs.map(({ action, runId }) => ({ action, runId })).sort(byRun));
    expect(rows.map(row => row.id).sort()).toEqual(saved.map(row => row!.id).sort());
    // Publications are added once per row, and only after the write commits.
    expect(publications.map(publication => publication.payload.action).sort())
      .toEqual(inputs.map(input => input.action).sort());
  }, 60_000);

  it("persists multi-row batches via logActivitiesBatch with redaction, attribution, and mcpEvents notifications", async () => {
    const companyId = randomUUID();
    const issueA = randomUUID();
    const issueB = randomUUID();
    const currentUsername = os.userInfo().username;

    await db.insert(companies).values({
      id: companyId,
      name: "BatchActivityCo",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "batch-default-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values([
      {
        id: issueA,
        companyId,
        title: "Batch issue A",
        status: "todo",
        scope: "channel",
        responsibleUserId: "owner-a",
      },
      {
        id: issueB,
        companyId,
        title: "Batch issue B",
        status: "todo",
        scope: "channel",
        responsibleUserId: "owner-b",
      },
    ]);

    await instanceSettingsService(db).updateGeneral({
      censorUsernameInLogs: true,
    });
    try {
      const redactor = await createActivityDetailsRedactor(db);
      const publications: ActivityPublication[] = [];
      const settledHints: string[] = [];
      const unsubscribe = subscribeDatabaseWork(
        db,
        DELIVERY_QUEUES.mcpEvents,
        (event, hints) => {
          if (event === "settled" && hints) {
            settledHints.push(...hints);
          }
        },
      );

      try {
        await db.transaction(async (tx) => {
          const nestedTxSpy = vi.spyOn(tx, "transaction");
          const inserted = await logActivitiesBatch(
            tx as unknown as Db,
            [
              {
                companyId,
                actorType: "user",
                actorId: "owner-a",
                action: "channel.post_created",
                entityType: "issue",
                entityId: issueA,
                issueId: issueA,
                responsibleUserIdOverride: "owner-a",
                details: {
                  identifier: "BAT-1",
                  path: `/Users/${currentUsername}/alpha`,
                },
              },
              {
                companyId,
                actorType: "user",
                actorId: "owner-b",
                action: "issue.created",
                entityType: "issue",
                entityId: issueB,
                issueId: issueB,
                responsibleUserIdOverride: "owner-b",
                details: {
                  identifier: "BAT-2",
                  path: `/Users/${currentUsername}/beta`,
                },
              },
            ],
            publications,
            { redactor },
          );
          expect(inserted).toHaveLength(2);
          expect(nestedTxSpy).not.toHaveBeenCalled();
        });
      } finally {
        unsubscribe();
      }

      expect(settledHints).toContain(`task:${issueA}`);
      expect(settledHints).toContain(`task:${issueB}`);
      expect(publications).toHaveLength(2);
      expect(publications.map((p) => p.payload.entityId)).toEqual([issueA, issueB]);

      const stored = await db
        .select({
          entityId: activityLog.entityId,
          responsibleUserId: activityLog.responsibleUserId,
          details: activityLog.details,
        })
        .from(activityLog)
        .where(eq(activityLog.companyId, companyId));
      expect(stored).toHaveLength(2);
      const responsibleByEntity = new Map(
        stored.map((row) => [row.entityId, row.responsibleUserId]),
      );
      expect(responsibleByEntity.get(issueA)).toBe("owner-a");
      expect(responsibleByEntity.get(issueB)).toBe("owner-b");
      for (const row of stored) {
        const serialized = JSON.stringify(row.details ?? {});
        expect(serialized).not.toContain(currentUsername);
      }
    } finally {
      await instanceSettingsService(db).updateGeneral({
        censorUsernameInLogs: false,
      });
    }
  });
});
