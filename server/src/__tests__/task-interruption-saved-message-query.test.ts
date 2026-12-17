import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, applyPendingMigrations, heartbeatRuns, issueComments, issueRecoveryActions,
  issues, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TASK_INTERRUPTION_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("task interruption saved message", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("interruption-saved-message-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("says a message is saved only when the stopped run or Retry carried a person's message", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Saved input", issuePrefix: `S${companyId.slice(0, 7)}` });
    await db.insert(agents).values([{ id: agentId, companyId, name: "Saved input agent", adapterType: "process" },
      { id: otherAgentId, companyId, name: "Commenting agent", adapterType: "process" }]);
    const tasks = await db.insert(issues).values(["timer", "person", "agent", "deleted", "other task", "notice", "queued"]
      .map(title => ({ companyId, title, status: "in_progress", assigneeAgentId: agentId }))).returning();
    const [timer, person, agentAuthored, deleted, otherTask, notice, queued] = tasks;
    const comment = (issueId: string, values: Partial<typeof issueComments.$inferInsert> = {}) => db.insert(issueComments)
      .values({ companyId, issueId, authorUserId: "board-user", authorType: "user", body: "Please continue", ...values })
      .returning().then(([row]) => row!.id);
    const refs: Record<string, Record<string, unknown>> = {
      [timer.id]: {},
      [person.id]: { wakeCommentId: await comment(person.id) },
      [agentAuthored.id]: { wakeCommentIds: [await comment(agentAuthored.id,
        { authorUserId: null, authorAgentId: otherAgentId, authorType: "agent" })] },
      [deleted.id]: { commentId: await comment(deleted.id, { deletedAt: new Date() }) },
      [otherTask.id]: { wakeCommentId: await comment(person.id) },
      [notice.id]: { wakeCommentId: await comment(notice.id, { presentation: { kind: "system_notice" } as never }) },
      [queued.id]: {},
    };
    for (const task of tasks) await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: task.id,
      status: "failed", errorCode: "adapter_failed", finishedAt: new Date(Date.now() - 60_000),
      contextSnapshot: { issueId: task.id, ...refs[task.id] } });
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "on_demand", reason: "issue_commented",
      status: "deferred_issue_execution", requestedByActorType: "user", requestedAt: new Date(Date.now() - 30_000),
      payload: { issueId: queued.id, commentId: await comment(queued.id) } });
    const presentations = await taskInterruptionPresentations(db, companyId, tasks);
    for (const task of tasks) expect(presentations.get(task.id), task.title).toMatchObject({ state: "failed", canRetry: true });
    expect(presentations.get(person.id)?.hasSavedInput).toBe(true);
    expect(presentations.get(queued.id)?.hasSavedInput).toBe(true);
    for (const task of [timer, agentAuthored, deleted, otherTask, notice])
      expect(presentations.get(task.id)?.hasSavedInput, task.title).toBeUndefined();

    const [timerRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, timer.id));
    const [personRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, person.id));
    const [queuedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, queued.id));
    for (const [task, run] of [[timer, timerRun!], [person, personRun!], [queued, queuedRun!]] as const)
      await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "on_demand", reason: "task_retry",
        status: "deferred_issue_execution", requestedByActorType: "user", requestedAt: new Date(Date.now() - 20_000),
        payload: { issueId: task.id, taskRetry: { sourceRunId: run.id }, executionWait: { reason: "remote_cleanup" } } });
    const waiting = await taskInterruptionPresentations(db, companyId, [timer, person, queued]);
    expect(waiting.get(timer.id)?.retryWait).toEqual({ reason: "remote_cleanup",
      message: "Retry is waiting for the previous environment to stop." });
    expect(waiting.get(person.id)?.retryWait).toEqual({ reason: "remote_cleanup",
      message: "Retry is waiting for the previous environment to stop. Your message is saved." });
    expect(waiting.get(queued.id)).toMatchObject({ hasSavedInput: true, retryWait: { reason: "remote_cleanup",
      message: "Retry is waiting for the previous environment to stop. Your message is saved." } });
  });

  it("keeps the saved-message sentence for an overdue automatic retry that carries a person's message", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Overdue retry", issuePrefix: `O${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Retrying agent", adapterType: "process" });
    const tasks = await db.insert(issues).values(["timer", "person"]
      .map(title => ({ companyId, title, status: "in_progress", assigneeAgentId: agentId }))).returning();
    const [timer, person] = tasks;
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: person!.id, authorUserId: "board-user",
      authorType: "user", body: "Please continue" }).returning();
    for (const task of tasks) await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: task.id,
      status: "scheduled_retry", errorCode: "adapter_failed", scheduledRetryAt: new Date(Date.now() - 60 * 60_000),
      scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure",
      contextSnapshot: { issueId: task.id, ...(task.id === person!.id ? { wakeCommentId: comment!.id } : {}) } });
    const presentations = await taskInterruptionPresentations(db, companyId, tasks);
    expect(presentations.get(person!.id)).toMatchObject({ state: "failed", canRetry: true, hasSavedInput: true });
    expect(presentations.get(timer!.id)).toMatchObject({ state: "failed", canRetry: true });
    expect(presentations.get(timer!.id)?.hasSavedInput).toBeUndefined();
  });

  it("answers a refused Retry with the saved-message sentence only when a message was saved", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Refused Retry", issuePrefix: `F${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Paused agent", adapterType: "process", status: "paused" });
    const tasks = await db.insert(issues).values(["timer", "person", "retry message"]
      .map(title => ({ companyId, title, status: "in_progress", assigneeAgentId: agentId }))).returning();
    const [timer, person, retryMessage] = tasks;
    const comment = (issueId: string) => db.insert(issueComments)
      .values({ companyId, issueId, authorUserId: "board-user", authorType: "user", body: "Please continue" })
      .returning().then(([row]) => row!.id);
    const requests = new Map<string, string>();
    for (const task of tasks) {
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: task.id,
        status: "failed", errorCode: "adapter_failed", finishedAt: new Date(Date.now() - 60_000),
        contextSnapshot: { issueId: task.id, ...(task.id === person.id ? { wakeCommentId: await comment(person.id) } : {}) } }).returning();
      const [request] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "on_demand", reason: "task_retry",
        status: "deferred_issue_execution", requestedByActorType: "user", requestedAt: new Date(Date.now() - 20_000),
        payload: { issueId: task.id, taskRetry: { sourceRunId: run!.id },
          ...(task.id === retryMessage.id ? { commentId: await comment(retryMessage.id) } : {}),
          executionWait: { reason: "previous_execution_unverified" } } }).returning();
      requests.set(task.id, request!.id);
    }
    const { taskRetryRefusal } = await import("../services/task-interruption-presentation.js");
    const presentations = await taskInterruptionPresentations(db, companyId, tasks);
    const unverified = "Retry can't continue because Paperclip can't confirm that the previous attempt stopped before it started work.";
    for (const [task, message] of [[timer, unverified], [person, `${unverified} Your message is saved.`],
      [retryMessage, `${unverified} Your message is saved.`]] as const) {
      expect(presentations.get(task.id), task.title).toMatchObject({ userAction: "resume" });
      expect(presentations.get(task.id)?.retryWait, task.title).toBeUndefined();
      expect(await taskRetryRefusal(db, companyId, requests.get(task.id)!, presentations.get(task.id)), task.title)
        .toEqual({ reason: "previous_execution_unverified", message });
    }
  });

  it("does not count a legacy agent comment stored under a board user as a person's message", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Legacy author", issuePrefix: `L${companyId.slice(0, 7)}` });
    await db.insert(agents).values([{ id: agentId, companyId, name: "Saved input agent", adapterType: "process" },
      { id: otherAgentId, companyId, name: "Legacy commenting agent", adapterType: "process" }]);
    const tasks = await db.insert(issues).values(["legacy agent", "legacy agent untyped", "person"]
      .map(title => ({ companyId, title, status: "in_progress", assigneeAgentId: agentId }))).returning();
    const [legacy, untyped, person] = tasks;
    const comment = (issueId: string, values: Partial<typeof issueComments.$inferInsert> = {}) => db.insert(issueComments)
      .values({ companyId, issueId, authorUserId: "local-board", authorType: "user", body: "Please continue", ...values })
      .returning().then(([row]) => row!.id);
    const refs: Record<string, string> = {
      [legacy!.id]: await comment(legacy!.id, { derivedAuthorAgentId: otherAgentId }),
      [untyped!.id]: await comment(untyped!.id, { authorType: null, derivedAuthorAgentId: otherAgentId }),
      [person!.id]: await comment(person!.id),
    };
    for (const task of tasks) await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: task.id,
      status: "failed", errorCode: "adapter_failed", finishedAt: new Date(Date.now() - 60_000),
      contextSnapshot: { issueId: task.id, wakeCommentId: refs[task.id] } });
    const presentations = await taskInterruptionPresentations(db, companyId, tasks);
    expect(presentations.get(person!.id)).toMatchObject({ state: "failed", canRetry: true, hasSavedInput: true });
    for (const task of [legacy!, untyped!]) {
      expect(presentations.get(task.id), task.title).toMatchObject({ state: "failed", canRetry: true });
      expect(presentations.get(task.id)?.hasSavedInput, task.title).toBeUndefined();
    }
  });

  it("says a message is saved for a workspace repair hold only when the stopped run carried one", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Repair hold", issuePrefix: `R${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Repair agent", adapterType: "paperclip_runner" });
    const tasks = await db.insert(issues).values(["timer", "person"]
      .map(title => ({ companyId, title, status: "in_progress", assigneeAgentId: agentId }))).returning();
    const [timer, person] = tasks;
    const [saved] = await db.insert(issueComments).values({ companyId, issueId: person!.id, authorUserId: "board-user",
      authorType: "user", body: "Continue after repair" }).returning();
    for (const task of tasks) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: task.id, issueId: task.id,
        scopeKind: "issue", runtimeMode: "native", status: "failed", errorCode: "adapter_failed",
        createdAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 50_000),
        contextSnapshot: { issueId: task.id, ...(task.id === person!.id ? { wakeCommentId: saved!.id } : {}) },
        runnerProfileJson: { nativeWorkspaceSync: { state: "prepared" } } });
      await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: task.id, kind: "active_run_watchdog",
        status: "resolved", outcome: "blocked", cause: "legacy_execution_requires_reconciliation", fingerprint: `blocked-${runId}`,
        nextAction: "Repair workspace.", evidence: { runId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
          workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
          workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId, stage: "verifying_stop", status: "blocked",
            attempt: 1, requestIds: [] } } });
    }
    const presentations = await taskInterruptionPresentations(db, companyId, tasks);
    const repair = "Retry is waiting for Paperclip to recover the saved files.";
    expect(presentations.get(timer!.id)).toMatchObject({ canRetry: false,
      retryWait: { reason: "workspace_repair_required", message: repair } });
    expect(presentations.get(timer!.id)?.hasSavedInput).toBeUndefined();
    expect(presentations.get(person!.id)).toMatchObject({ canRetry: false, hasSavedInput: true,
      retryWait: { reason: "workspace_repair_required", message: `${repair} Your message is saved.` } });
  });
});
