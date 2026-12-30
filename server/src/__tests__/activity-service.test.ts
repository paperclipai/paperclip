import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  companySkillSources,
  createDb,
  documentRevisions,
  documents,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issues,
  projectSkillSources,
  projects,
  recordDatabases,
  records,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { activityRoutes } from "../routes/activity.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { textAsUuid } from "../database-id-filter.ts";
import { activityService, normalizeIssueHistoryLimit } from "../services/activity.ts";
import { issueReadSqlCondition } from "../services/authorization.ts";
import { issueService } from "../services/issues.ts";
import { documentService } from "../services/documents.ts";
import { redactUnauthorizedRecordActivityRows } from "../services/records/activity-redaction.ts";
import { withSkillActor } from "../services/skill-access.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type ActivityService = ReturnType<typeof activityService>;
type IssueRun = Awaited<ReturnType<ActivityService["runsForIssue"]>>[number];

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres activity service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("issue history limits", () => {
  it.each([
    [undefined, 50],
    [1.9, 1],
    [100, 100],
    [500, 100],
    [0, 1],
    [-3, 1],
    [Number.NaN, 50],
  ] as const)("normalizes %s to %s", (input, expected) => {
    expect(normalizeIssueHistoryLimit(input)).toBe(expected);
  });
});

async function waitForIssueRun(
  service: ActivityService,
  companyId: string,
  issueId: string,
  predicate: (run: IssueRun) => boolean,
) {
  const deadline = Date.now() + 2_000;
  let latestRuns: IssueRun[] = [];
  while (Date.now() < deadline) {
    latestRuns = await service.runsForIssue(companyId, issueId);
    const run = latestRuns.find(predicate);
    if (run) return { run, runs: latestRuns };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for issue run. Latest run count: ${latestRuns.length}`);
}

describeEmbeddedPostgres("activity service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-activity-service-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(records);
    await db.delete(recordDatabases);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it.each(["standard", "planning", "ask"] as const)("LCA-05 persists explicit %s mode across wording edits and uses it in ledger backfill", async (workMode) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Mode fixture", issuePrefix: `M${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "codex_local" });
    const service = issueService(db);
    const task = await service.create(companyId, { title: "Making a plan", description: "Create a report and research proposal.", status: "in_progress", assigneeAgentId: agentId, ...(workMode === "standard" ? {} : { workMode }) });
    expect(task.workMode).toBe(workMode);
    for (const prose of [
      { title: "Implement exporter", description: "Change the code now." },
      { title: "Making a plan", description: "Create a plan for the report exporter." },
    ]) {
      await service.update(task.id, prose);
      expect((await service.getById(task.id))?.workMode).toBe(workMode);
    }
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded", contextSnapshot: { issueId: task.id }, resultJson: { summary: "I will inspect the repository next." } });
    const expected = workMode === "planning" ? "advanced" : "plan_only";
    await waitForIssueRun(activityService(db), companyId, task.id, run => run.runId === runId && run.livenessState === expected);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0].livenessState).toBe(expected);
    if (workMode === "standard") {
      await documentService(db).upsertIssueDocument({ issueId: task.id, key: "plan", title: "Requested plan", format: "markdown", body: "1. Inspect files.\n2. Implement the exporter.", createdByAgentId: agentId });
      expect((await service.getById(task.id))?.workMode).toBe("standard");
      expect(await documentService(db).getIssueDocumentByKey(task.id, "plan")).toBeTruthy();
    }
    const nextMode = workMode === "planning" ? "standard" : "planning";
    await service.update(task.id, { workMode: nextMode });
    expect((await service.getById(task.id))?.workMode).toBe(nextMode);
  });

  it("names each activity actor for the person instead of showing a raw id such as local-board", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), userId = `member-${companyId}`;
    await db.insert(companies).values({ id: companyId, name: "Names", issuePrefix: `N${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Morgan", role: "engineer", status: "idle", adapterType: "codex_local" });
    await db.insert(authUsers).values({ id: userId, name: "Sam Rivera", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    const base = { companyId, action: "issue.updated", entityType: "company", entityId: companyId };
    const upperAgentId = agentId.toUpperCase();
    await db.insert(activityLog).values([
      { ...base, actorType: "user", actorId: "local-board" },
      { ...base, actorType: "user", actorId: userId },
      { ...base, actorType: "agent", actorId: agentId },
      { ...base, actorType: "agent", actorId: upperAgentId },
      { ...base, actorType: "system", actorId: "system" },
      { ...base, actorType: "agent", actorId: "external-agent" },
    ]);
    const expectedActorNames = {
      "local-board": "Board",
      [userId]: "Sam Rivera",
      [agentId]: "Morgan",
      [upperAgentId]: "Morgan",
      system: "Paperclip",
      "external-agent": "An agent",
    };
    const named = await activityService(db).withActorNames(await activityService(db).list({ companyId }));
    expect(Object.fromEntries(named.map(row => [row.actorId, row.actorName]))).toEqual(expectedActorNames);

    const inlineCapture = await captureClientQueries(db, () =>
      activityService(db).listWithActorNames({ companyId, limit: 10 }),
    );
    expect(Object.fromEntries(inlineCapture.result.map(row => [row.actorId, row.actorName]))).toEqual(expectedActorNames);
    expect(inlineCapture.queries).toHaveLength(1);
    await db.delete(authUsers).where(eq(authUsers.id, userId));
  });

  // Recorded in chat-eval cohort 13 (runs-adapters.inspect-failed-run): the
  // agent told the person "Paperclip retried automatically" about a run the
  // board started with Retry, because the run read gave only raw invocation
  // fields (on_demand, manual) and an owner id.
  it("says who started each retry run: a named person's Retry or automatic recovery", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `member-${companyId}`;
    const failedRunId = randomUUID(), boardRetryId = randomUUID(), memberRetryId = randomUUID(), autoRetryId = randomUUID(), unknownRetryId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retries", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Morgan", adapterType: "process" });
    await db.insert(authUsers).values({ id: userId, name: "Sam Rivera", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(issues).values({ id: issueId, companyId, title: "Website", assigneeAgentId: agentId });
    const wake = async (reason: string, requestedByActorType: string | null, requestedByActorId: string | null, source = "on_demand") => {
      const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source, triggerDetail: source === "automation" ? "system" : "manual",
        reason, requestedByActorType, requestedByActorId, status: "completed", payload: { issueId } }).returning();
      return row!.id;
    };
    const base = { companyId, agentId, issueId, scopeKind: "issue", contextSnapshot: { issueId } } as const;
    const memberTaskRetryId = await wake("task_retry", "user", userId), inheritedRetryId = randomUUID();
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 13, 18, 0, seconds));
    await db.insert(heartbeatRuns).values([
      { ...base, id: failedRunId, status: "failed", errorCode: "native_provider_model_rejected", invocationSource: "assignment", createdAt: at(0) },
      { ...base, id: boardRetryId, status: "succeeded", invocationSource: "on_demand", triggerDetail: "manual", responsibleUserId: "local-board",
        retryOfRunId: failedRunId, wakeupRequestId: await wake("retry_failed_run", "user", "local-board"), createdAt: at(1) },
      // Task Retry, as the queue saves it: the person's request is linked from
      // the run context with the source run as previousRunId, and retryOfRunId stays empty.
      { ...base, id: memberRetryId, status: "succeeded", invocationSource: "on_demand", triggerDetail: "manual",
        wakeupRequestId: await wake("issue_assigned", "user", userId),
        contextSnapshot: { issueId, previousRunId: failedRunId, forceFreshSession: true, taskRetryRequestId: memberTaskRetryId }, createdAt: at(2) },
      // Automatic recovery keeps the original responsible user; that is not who started it.
      { ...base, id: autoRetryId, status: "succeeded", invocationSource: "automation", triggerDetail: "system", responsibleUserId: "local-board",
        retryOfRunId: failedRunId, wakeupRequestId: await wake("transient_failure_retry", null, null, "automation"), createdAt: at(3) },
      // Automatic recovery after that Task Retry inherits the person's request in its context.
      { ...base, id: inheritedRetryId, status: "succeeded", invocationSource: "automation", triggerDetail: "system", retryOfRunId: memberRetryId,
        wakeupRequestId: await wake("transient_failure_retry", null, null, "automation"),
        contextSnapshot: { issueId, previousRunId: failedRunId, taskRetryRequestId: memberTaskRetryId }, createdAt: at(5) },
      { ...base, id: unknownRetryId, status: "succeeded", invocationSource: "on_demand", triggerDetail: "manual", retryOfRunId: failedRunId, createdAt: at(4) },
    ]);

    const rows = await activityService(db).runsForIssue(companyId, issueId);
    const byId = new Map(rows.map(row => [row.runId, row.retriedBy]));
    expect(byId.get(failedRunId)).toBeNull();
    expect(byId.get(boardRetryId)).toEqual({ kind: "person", personName: "Board",
      summary: "Board pressed Retry on the failed run. Paperclip did not retry it automatically." });
    expect(byId.get(memberRetryId)).toEqual({ kind: "person", personName: "Sam Rivera",
      summary: "Sam Rivera pressed Retry on the failed run. Paperclip did not retry it automatically." });
    expect(byId.get(autoRetryId)).toEqual({ kind: "automatic",
      summary: "Paperclip retried the failed run automatically; no person pressed Retry." });
    expect(byId.get(inheritedRetryId)).toMatchObject({ kind: "automatic" });
    expect(byId.get(unknownRetryId)).toBeNull();
    expect(JSON.stringify([...byId.values()])).not.toMatch(/local-board|member-/);
    await db.delete(authUsers).where(eq(authUsers.id, userId));
  });

  it("limits company activity lists", async () => {
    const companyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "system",
        actorId: "system",
        action: "test.oldest",
        entityType: "company",
        entityId: companyId,
        createdAt: new Date("2026-04-21T10:00:00.000Z"),
      },
      {
        companyId,
        actorType: "system",
        actorId: "system",
        action: "test.middle",
        entityType: "company",
        entityId: companyId,
        createdAt: new Date("2026-04-21T11:00:00.000Z"),
      },
      {
        companyId,
        actorType: "system",
        actorId: "system",
        action: "test.newest",
        entityType: "company",
        entityId: companyId,
        createdAt: new Date("2026-04-21T12:00:00.000Z"),
      },
    ]);

    const result = await activityService(db).list({ companyId, limit: 2 });

    expect(result.map((event) => event.action)).toEqual(["test.newest", "test.middle"]);
  });

  it("pages issue activity and runs stably through large histories and rejects foreign cursors", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherCompanyId = randomUUID();
    const otherAgentId = randomUUID();
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "History", issuePrefix: `H${randomUUID().slice(0, 6)}` },
      { id: otherCompanyId, name: "Other history", issuePrefix: `O${randomUUID().slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "History agent", role: "engineer", status: "idle", adapterType: "codex_local" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other agent", role: "engineer", status: "idle", adapterType: "codex_local" },
    ]);
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Paged issue", status: "todo", priority: "medium" },
      { id: otherIssueId, companyId, title: "Other issue", status: "todo", priority: "medium" },
    ]);
    const timestamp = new Date("2026-04-21T11:00:00.000Z");
    const activityRows = Array.from({ length: 123 }, () => ({
      id: randomUUID(), companyId, actorType: "system" as const, actorId: "system", action: "history.event",
      entityType: "issue", entityId: issueId, createdAt: timestamp,
    }));
    const foreignActivity = { id: randomUUID(), companyId, actorType: "system" as const, actorId: "system", action: "foreign.event", entityType: "issue", entityId: otherIssueId, createdAt: timestamp };
    await db.insert(activityLog).values([...activityRows, foreignActivity]);
    const runRows = Array.from({ length: 123 }, () => ({
      id: randomUUID(), companyId, agentId, issueId, scopeKind: "issue" as const, status: "queued" as const, createdAt: timestamp,
    }));
    const foreignRun = { id: randomUUID(), companyId, agentId, issueId: otherIssueId, scopeKind: "issue" as const, status: "queued" as const, createdAt: timestamp };
    const inconsistentAgentRun = { id: randomUUID(), companyId, agentId: otherAgentId, issueId, scopeKind: "issue" as const, status: "queued" as const, createdAt: new Date(timestamp.getTime() + 1_000) };
    await db.insert(heartbeatRuns).values([...runRows, foreignRun, inconsistentAgentRun]);

    const service = activityService(db);
    const allActivity: Array<{ id: string }> = [];
    let activityCursor: string | undefined;
    do {
      const page = await service.forIssue(issueId, { limit: 17, before: activityCursor });
      allActivity.push(...page);
      activityCursor = page.length === 17 ? page.at(-1)?.id : undefined;
    } while (activityCursor);
    expect(allActivity).toHaveLength(123);
    expect(new Set(allActivity.map((row) => row.id)).size).toBe(123);
    expect(await service.forIssue(issueId, { before: foreignActivity.id })).toEqual([]);

    const allRuns: Array<{ runId: string }> = [];
    let runCursor: string | undefined;
    do {
      const page = await service.runsForIssue(companyId, issueId, null, { limit: 17, before: runCursor });
      if (allRuns.length === 0) expect(page).toHaveLength(17);
      allRuns.push(...page);
      runCursor = page.length === 17 ? page.at(-1)?.runId : undefined;
    } while (runCursor);
    expect(allRuns).toHaveLength(123);
    expect(new Set(allRuns.map((run) => run.runId)).size).toBe(123);
    expect(await service.runsForIssue(companyId, issueId, null, { before: foreignRun.id })).toEqual([]);
  });

  it("pages runs that only activity links to the issue and activity from source-linked entities", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Linked history", issuePrefix: `L${randomUUID().slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Linked agent", role: "engineer", status: "idle", adapterType: "codex_local" });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Linked issue", status: "todo", priority: "medium" },
      { id: otherIssueId, companyId, title: "Origin issue", status: "todo", priority: "medium" },
    ]);
    const base = new Date("2026-04-21T11:00:00.000Z").getTime();
    const runRows = Array.from({ length: 24 }, (_, index) => ({
      id: randomUUID(), companyId, agentId, issueId: index % 2 === 0 ? issueId : otherIssueId,
      scopeKind: "issue" as const, status: "queued" as const, createdAt: new Date(base + index * 1_000),
    }));
    await db.insert(heartbeatRuns).values(runRows);
    const linkRows = runRows.filter((run) => run.issueId === otherIssueId).map((run) => ({
      id: randomUUID(), companyId, actorType: "agent" as const, actorId: agentId, action: "issue.comment_added",
      entityType: "issue", entityId: issueId, runId: run.id, createdAt: new Date(run.createdAt.getTime() + 60_000),
    }));
    const recordRows = Array.from({ length: 7 }, (_, index) => ({
      id: randomUUID(), companyId, actorType: "system" as const, actorId: "system", action: "record.updated",
      entityType: "record", entityId: randomUUID(), details: { sourceIssueId: issueId }, createdAt: new Date(base + 65_500 + index * 1_000),
    }));
    await db.insert(activityLog).values([...linkRows, ...recordRows]);

    const service = activityService(db);
    const pagedRuns: string[] = [];
    let runCursor: string | undefined;
    do {
      const page = await service.runsForIssue(companyId, issueId, null, { limit: 5, before: runCursor });
      pagedRuns.push(...page.map((run) => run.runId));
      runCursor = page.length === 5 ? page.at(-1)?.runId : undefined;
    } while (runCursor);
    expect(pagedRuns).toEqual(runRows.map((run) => run.id).reverse());

    const pagedActivity: string[] = [];
    let activityCursor: string | undefined;
    do {
      const page = await service.forIssue(issueId, { limit: 3, before: activityCursor }, companyId);
      pagedActivity.push(...page.map((row) => row.id));
      activityCursor = page.length === 3 ? page.at(-1)?.id : undefined;
    } while (activityCursor);
    const expected = [...linkRows, ...recordRows].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
    expect(pagedActivity).toEqual(expected.map((row) => row.id));

    for (const newerRows of [400, 1_200]) {
      await db.insert(activityLog).values(Array.from({ length: newerRows }, (_, index) => ({
        id: randomUUID(), companyId, actorType: "system" as const, actorId: "system", action: "issue.updated",
        entityType: "issue", entityId: issueId, createdAt: new Date(base + 200_000 + index),
      })));
      const runsBehindNewerRows: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await service.runsForIssue(companyId, issueId, null, { limit: 2, before: cursor });
        runsBehindNewerRows.push(...page.map((run) => run.runId));
        cursor = page.length === 2 ? page.at(-1)?.runId : undefined;
      } while (cursor);
      expect(runsBehindNewerRows).toEqual(runRows.map((run) => run.id).reverse());
    }
  });

  it("filters company activity rows whose entity is a private issue", async () => {
    const companyId = randomUUID();
    const privateIssueId = randomUUID();
    const openIssueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Private activity",
      issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(issues).values([
      {
        id: privateIssueId,
        companyId,
        title: "Confidential activity",
        status: "todo",
        priority: "medium",
        visibility: "private",
        privacyRootIssueId: privateIssueId,
        responsibleUserId: "private-owner",
      },
      {
        id: openIssueId,
        companyId,
        title: "Open activity",
        status: "todo",
        priority: "medium",
      },
    ]);
    await db.insert(activityLog).values([
      { companyId, actorType: "system", actorId: "system", action: "private.changed", entityType: "issue", entityId: privateIssueId },
      { companyId, actorType: "system", actorId: "system", action: "open.changed", entityType: "issue", entityId: openIssueId },
    ]);
    const actor = {
      type: "board" as const,
      userId: "non-member",
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };

    const rows = await activityService(db).list({
      companyId,
      readCondition: await issueReadSqlCondition(db, actor),
    });
    expect(rows.map((row) => row.action)).toContain("open.changed");
    expect(rows.map((row) => row.action)).not.toContain("private.changed");
  });

  it("reports the queued messages a run's own accepted first turn took", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const acceptedRunId = randomUUID(), unacceptedRunId = randomUUID(), retryRunId = randomUUID();
    const taken = [randomUUID(), randomUUID()], editedAfterSeal = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", role: "engineer", status: "running",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "First turn", status: "in_progress",
      priority: "medium", assigneeAgentId: agentId });
    await db.insert(issueComments).values([...taken, editedAfterSeal].map((id, index) => ({
      id, companyId, issueId, authorType: "user" as const, authorUserId: "board-user", body: `Message ${index}`,
      createdAt: new Date("2026-11-14T23:59:00.000Z"),
      // Edited after the run sealed its input: still waiting to be delivered.
      updatedAt: new Date(id === editedAfterSeal ? "2026-11-15T00:00:05.000Z" : "2026-11-14T23:59:00.000Z"),
    })));
    const receipt = (runId: string) => ({ schema: "paperclip.first-turn-queued-input.v1", runId,
      wakeupRequestIds: [], commentIds: [...taken, editedAfterSeal], claimedAt: "2026-11-15T00:00:00.000Z" });
    await db.insert(heartbeatRuns).values([
      { id: acceptedRunId, receiptRunId: acceptedRunId, status: "running" },
      // Sealed its input, then failed to start: the receipt proves nothing.
      { id: unacceptedRunId, receiptRunId: unacceptedRunId, status: "failed" },
      // A retry copies its predecessor's context; that receipt is not its own.
      { id: retryRunId, receiptRunId: acceptedRunId, status: "running" },
    ].map((run, index) => ({
      id: run.id, companyId, agentId, scopeKind: "issue" as const, issueId, invocationSource: "assignment",
      status: run.status, createdAt: new Date(Date.now() - (3 - index) * 1000),
      contextSnapshot: { issueId, firstTurnQueuedInput: receipt(run.receiptRunId) },
    })));
    await db.insert(heartbeatRunEvents).values([acceptedRunId, retryRunId].map(runId => ({
      companyId, runId, agentId, seq: 1, eventType: "turn.accepted", stream: "system", level: "info",
      message: "turn accepted" })));
    const runs = await activityService(db).runsForIssue(companyId, issueId);
    const ids = (runId: string) => runs.find(run => run.runId === runId)?.firstTurnCommentIds ?? null;
    expect(ids(acceptedRunId)).toEqual(taken);
    expect(ids(unacceptedRunId)).toBeNull();
    expect(ids(retryRunId)).toBeNull();
  });

  it("tells the task view whether a failed /swarm needs the person before Retry, and nothing more", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", role: "engineer", status: "idle",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Swarm", status: "blocked", priority: "medium", assigneeAgentId: agentId });
    const failure = (retryability: string) => ({ schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "turn",
      category: "unknown", retryability, message: "The swarm ended without doing any work." });
    const [refused, noResult, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(heartbeatRuns).values([
      { id: refused, errorCode: "antigravity_swarm_unavailable", resultJson: { providerFailure: failure("requires_action") } },
      { id: noResult, errorCode: "antigravity_swarm_unavailable", resultJson: { providerFailure: failure("unknown") } },
      { id: other, errorCode: "adapter_failed", resultJson: { providerFailure: failure("unknown") } },
    ].map((run, index) => ({ ...run, companyId, agentId, scopeKind: "issue" as const, issueId, invocationSource: "assignment",
      status: "failed", createdAt: new Date(Date.now() - (3 - index) * 1000), contextSnapshot: { issueId } })));
    const runs = await activityService(db).runsForIssue(companyId, issueId);
    const summary = (id: string) => (runs.find(run => run.runId === id)?.resultJson as Record<string, unknown> | null)?.providerFailure;
    expect(summary(refused)).toEqual({ provider: "antigravity", retryability: "requires_action" });
    expect(summary(noResult)).toEqual({ provider: "antigravity", retryability: "unknown" });
    expect(summary(other)).toBeUndefined();
  });

  it.each([null, "native_provider_model_rejected", "adapter_failed"])("returns compact issue runs with bounded model rejection details: %s", async (errorCode) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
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

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Summarize a completed run",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
    });

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId, companyId, agentId, source: "issue", status: "claimed",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      wakeupRequestId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      invocationSource: "assignment",
      status: errorCode ? "failed" : "succeeded",
      errorCode,
      error: "provider-error".repeat(200),
      contextSnapshot: { issueId, queuedCommentSourceWakeIds: ["coalesced-queue"] },
      usageJson: {
        inputTokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 3,
        billingType: "metered",
        costUsd: 0.42,
        enormousBlob: "x".repeat(256_000),
      },
      resultJson: {
        conversationReset: true,
        configurationIncomplete: { reason: "workspace_base_ref_unresolved", requestedRef: "main", fetchError: "private diagnostic" },
        billing_type: "metered",
        total_cost_usd: 0.42,
        stopReason: "timeout",
        effectiveTimeoutSec: 30,
        timeoutFired: true,
        summary: "done",
        nestedHuge: { payload: "y".repeat(256_000) },
      },
      livenessState: "advanced",
      livenessReason: "Run produced concrete action evidence: 1 issue comment(s)",
      continuationAttempt: 2,
      lastUsefulActionAt: new Date("2026-04-18T19:59:00.000Z"),
      nextAction: "Review the completed output.",
    });

    const runs = await activityService(db).runsForIssue(companyId, issueId);

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runId,
      wakeupRequestId,
      agentId,
      queuedCommentSourceWakeIds: ["coalesced-queue"],
      invocationSource: "assignment",
      contextIssueId: issueId,
      error: errorCode === "native_provider_model_rejected" ? "provider-error".repeat(200).slice(0, 2000) : null,
    });
    expect(runs[0]?.usageJson).toEqual({
      inputTokens: 11,
      input_tokens: 11,
      outputTokens: 7,
      output_tokens: 7,
      cachedInputTokens: 3,
      cached_input_tokens: 3,
      cache_read_input_tokens: 3,
      billingType: "metered",
      billing_type: "metered",
      costUsd: 0.42,
      cost_usd: 0.42,
      total_cost_usd: 0.42,
    });
    expect(runs[0]?.resultJson).toEqual({
      conversationReset: true,
      configurationIncomplete: { reason: "workspace_base_ref_unresolved" },
      billingType: "metered",
      billing_type: "metered",
      costUsd: 0.42,
      cost_usd: 0.42,
      total_cost_usd: 0.42,
      stopReason: "timeout",
      effectiveTimeoutSec: 30,
      timeoutFired: true,
    });
    expect(runs[0]).toMatchObject({
      livenessState: "advanced",
      livenessReason: "Run produced concrete action evidence: 1 issue comment(s)",
      continuationAttempt: 2,
      lastUsefulActionAt: new Date("2026-04-18T19:59:00.000Z"),
      nextAction: "Review the completed output.",
    });
    expect(runs[0]).not.toHaveProperty("contextSnapshot");
  });

  it.each(["requested", "acknowledged", "pending_native", "missing_native", "wrong_run", "wrong_company",
    "malformed_execution", "null_execution", "malformed_native"] as const)(
    "projects only bounded, owner-matched Stop evidence in issue history: %s", async proof => {
      const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Stop history", issuePrefix: `S${companyId.slice(0, 6)}` });
      await db.insert(agents).values({ id: agentId, companyId, name: "Stopped runner", adapterType: "process" });
      await db.insert(issues).values({ id: issueId, companyId, title: "Stop the current run", assigneeAgentId: agentId });
      const native = { schema: "paperclip.native-cancellation.v1", runId, companyId,
        dispatchState: proof === "pending_native" ? "pending" : "acknowledged",
        intentAuditId: "private-stop-proof", effects: ["private-stop-proof"], secret: "private-stop-proof" };
      const result: Record<string, unknown> = {
        executionCancellation: { state: proof === "requested" ? "requested" : "acknowledged",
          proof: "private-stop-proof", secret: "private-stop-proof" },
        nativeCancellation: native, unrelated: "private-stop-proof",
      };
      if (proof === "missing_native") delete result.nativeCancellation;
      if (proof === "wrong_run") native.runId = randomUUID();
      if (proof === "wrong_company") native.companyId = randomUUID();
      if (proof === "malformed_native") result.nativeCancellation = { ...native, dispatchState: { secret: "private-stop-proof" } };
      if (proof === "malformed_execution") result.executionCancellation = { state: { secret: "private-stop-proof" } };
      if (proof === "null_execution") result.executionCancellation = null;
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
        nativeIssueId: issueId, runtimeMode: "native", status: "cancelled", finishedAt: new Date(),
        contextSnapshot: { issueId }, livenessState: "advanced", resultJson: result });

      const rows = await activityService(db).runsForIssue(companyId, issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ runId, runtimeMode: "native", status: "cancelled" });
      expect(rows[0]!.resultJson).toEqual({
        executionCancellation: { state: proof === "requested" ? "requested"
          : proof === "malformed_execution" || proof === "null_execution" ? "unknown" : "acknowledged" },
        ...(["missing_native", "wrong_run", "wrong_company", "malformed_native"].includes(proof) ? {} : {
          nativeCancellation: { schema: "paperclip.native-cancellation.v1", runId, companyId,
            dispatchState: proof === "pending_native" ? "pending" : "acknowledged" },
        }),
      });
      expect(JSON.stringify(rows)).not.toContain("private-stop-proof");
    },
  );

  it.each([
    ["recorded", "40001", "40001"],
    ["legacy row without the field", undefined, null],
    ["malformed", 'Failed query: select "secret" from x', null],
    ["overlong", "X".repeat(81), null],
    ["boolean", true, null],
    ["number", 40001, null],
  ] as const)("projects only a closed-shape failure cause in issue history: %s", async (_case, stored, expected) => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Failure cause", issuePrefix: `F${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Failing runner", adapterType: "process" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Fail with a cause", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue", status: "failed",
      errorCode: "adapter_failed", finishedAt: new Date(), contextSnapshot: { issueId }, livenessState: "failed",
      resultJson: { stopReason: "adapter_failed", ...(stored === undefined ? {} : { failureCause: stored }) } });

    const [row] = await activityService(db).runsForIssue(companyId, issueId);
    expect(row).toMatchObject({ runId, errorCode: "adapter_failed", failureCause: expected });
    expect(row!.resultJson).toEqual({ stopReason: "adapter_failed" });
    expect(JSON.stringify(row)).not.toContain("secret");
  });

  it("backfills missing liveness for completed issue runs before returning the ledger", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const completedAt = new Date("2026-04-18T20:04:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fix run ledger",
      description: "Make the run ledger answer whether a run advanced.",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
      completedAt,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      invocationSource: "assignment",
      status: "succeeded",
      startedAt: new Date("2026-04-18T20:00:00.000Z"),
      finishedAt: completedAt,
      contextSnapshot: { issueId },
      resultJson: {
        summary: "Finished the implementation.",
      },
      livenessState: null,
      livenessReason: null,
      lastUsefulActionAt: null,
      nextAction: null,
    });

    await db.insert(issueComments).values({
      companyId,
      issueId,
      authorAgentId: agentId,
      createdByRunId: runId,
      body: "Done",
      createdAt: completedAt,
    });

    const service = activityService(db);
    const { run, runs } = await waitForIssueRun(
      service,
      companyId,
      issueId,
      (entry) => entry.runId === runId && entry.livenessState === "completed",
    );

    expect(runs).toHaveLength(1);
    expect(run).toMatchObject({
      runId,
      livenessState: "completed",
      livenessReason: "Issue is done",
      continuationAttempt: 0,
      lastUsefulActionAt: completedAt,
    });

    const [persisted] = await db.select().from(heartbeatRuns);
    expect(persisted).toMatchObject({
      id: runId,
      livenessState: "completed",
      livenessReason: "Issue is done",
      continuationAttempt: 0,
      lastUsefulActionAt: completedAt,
    });
  });

  it("does not backfill document evidence from a different run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const otherRunId = randomUUID();
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const createdAt = new Date("2026-04-18T20:08:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fix run ledger",
      description: "Make the run ledger answer whether a run advanced.",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });

    await db.insert(heartbeatRuns).values([
      {
        id: runId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date("2026-04-18T20:00:00.000Z"),
        finishedAt: new Date("2026-04-18T20:02:00.000Z"),
        contextSnapshot: { issueId },
        resultJson: {
          summary: "Next steps:\n- inspect files",
        },
        livenessState: null,
        livenessReason: null,
      },
      {
        id: otherRunId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date("2026-04-18T20:05:00.000Z"),
        finishedAt: createdAt,
        contextSnapshot: { issueId },
        resultJson: {
          summary: "Updated the plan document.",
        },
        livenessState: "advanced",
        livenessReason: "Run produced concrete action evidence: 1 document revision(s)",
      },
    ]);

    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Plan",
      format: "markdown",
      latestBody: "# Plan\n\n- Inspect files",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
      createdAt,
      updatedAt: createdAt,
    });

    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "Plan",
      format: "markdown",
      body: "# Plan\n\n- Inspect files",
      createdByAgentId: agentId,
      createdByRunId: otherRunId,
      createdAt,
    });

    await db.insert(issueDocuments).values({
      companyId,
      issueId,
      documentId,
      key: "plan",
      createdAt,
      updatedAt: createdAt,
    });

    const service = activityService(db);
    const { run: backfilledRun } = await waitForIssueRun(
      service,
      companyId,
      issueId,
      (entry) => entry.runId === runId && entry.livenessState === "plan_only",
    );

    expect(backfilledRun).toMatchObject({
      runId,
      livenessState: "plan_only",
      livenessReason: "Run described runnable future work without concrete action evidence",
      lastUsefulActionAt: null,
    });
  });

  it("does not treat continuation summary revisions as concrete backfill evidence", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const createdAt = new Date("2026-04-18T20:12:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fix run ledger",
      description: "Make the run ledger answer whether a run advanced.",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      invocationSource: "assignment",
      status: "succeeded",
      startedAt: new Date("2026-04-18T20:10:00.000Z"),
      finishedAt: createdAt,
      contextSnapshot: { issueId },
      resultJson: {
        summary: "Next steps:\n- inspect files",
      },
      livenessState: null,
      livenessReason: null,
    });

    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Continuation Summary",
      format: "markdown",
      latestBody: "# Continuation Summary",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
      createdAt,
      updatedAt: createdAt,
    });

    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "Continuation Summary",
      format: "markdown",
      body: "# Continuation Summary",
      createdByAgentId: agentId,
      createdByRunId: runId,
      createdAt,
    });

    await db.insert(issueDocuments).values({
      companyId,
      issueId,
      documentId,
      key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      createdAt,
      updatedAt: createdAt,
    });

    const service = activityService(db);
    const { run: backfilledRun } = await waitForIssueRun(
      service,
      companyId,
      issueId,
      (entry) => entry.runId === runId && entry.livenessState === "plan_only",
    );

    expect(backfilledRun).toMatchObject({
      runId,
      livenessState: "plan_only",
      livenessReason: "Run described runnable future work without concrete action evidence",
      lastUsefulActionAt: null,
    });
  });

  describe("run liveness backfill", () => {
    async function seedIssue() {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Backfill", issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
      await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle", adapterType: "codex_local" });
      await db.insert(issues).values({ id: issueId, companyId, title: "Backfill target", status: "done", assigneeAgentId: agentId });
      return { companyId, agentId, issueId };
    }

    async function insertMissingRun(companyId: string, agentId: string, contextSnapshot: Record<string, unknown>, status = "succeeded") {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status, contextSnapshot, livenessState: null });
      return runId;
    }

    async function livenessOf(runIds: string[]) {
      const rows = await db.select({ id: heartbeatRuns.id, livenessState: heartbeatRuns.livenessState }).from(heartbeatRuns);
      return runIds.map((id) => rows.find((row) => row.id === id)?.livenessState ?? null);
    }

    async function waitForLiveness(service: ActivityService, companyId: string, issueId: string, runIds: string[]) {
      const deadline = performance.now() + 3_000;
      while (performance.now() < deadline) {
        await service.runsForIssue(companyId, issueId);
        if ((await livenessOf(runIds)).every((state) => state !== null)) {
          // Let the pass finish its bookkeeping after the last update.
          await new Promise((resolve) => setTimeout(resolve, 50));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for liveness: ${JSON.stringify(await livenessOf(runIds))}`);
    }

    it("backfills only this issue's runs, found by context or by issue activity", async () => {
      const { companyId, agentId, issueId } = await seedIssue();
      const viaContext = await insertMissingRun(companyId, agentId, { issueId });
      const viaActivity = await insertMissingRun(companyId, agentId, {}, "failed");
      await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, action: "issue.updated",
        entityType: "issue", entityId: issueId, runId: viaActivity });
      const running = await insertMissingRun(companyId, agentId, { issueId }, "running");
      const otherIssueRun = await insertMissingRun(companyId, agentId, { issueId: randomUUID() });
      const other = await seedIssue();
      const otherCompanyRun = await insertMissingRun(other.companyId, other.agentId, { issueId });

      await waitForLiveness(activityService(db), companyId, issueId, [viaContext, viaActivity]);

      expect(await livenessOf([running, otherIssueRun, otherCompanyRun])).toEqual([null, null, null]);
    });

    it("does not repeat the lookup for a clean issue until the skip window ends", async () => {
      const { companyId, agentId, issueId } = await seedIssue();
      const first = await insertMissingRun(companyId, agentId, { issueId });
      const service = activityService(db);
      await waitForLiveness(service, companyId, issueId, [first]);

      const late = await insertMissingRun(companyId, agentId, { issueId });
      for (let read = 0; read < 3; read++) {
        await service.runsForIssue(companyId, issueId);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await livenessOf([late])).toEqual([null]);

      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60_000);
      try {
        await waitForLiveness(service, companyId, issueId, [late]);
      } finally {
        clock.mockRestore();
      }
    });

    it("keeps backfilling on later reads while an issue has more than one batch", async () => {
      const { companyId, agentId, issueId } = await seedIssue();
      const runIds: string[] = [];
      for (let index = 0; index < 25; index++) runIds.push(await insertMissingRun(companyId, agentId, { issueId }));

      await waitForLiveness(activityService(db), companyId, issueId, runIds);
    });

    it("leaves the backfill to the task page when a read skips it", async () => {
      const { companyId, agentId, issueId } = await seedIssue();
      const runId = await insertMissingRun(companyId, agentId, { issueId });
      const service = activityService(db);
      await service.runsForIssue(companyId, issueId, null, 2, undefined, { skipLivenessBackfill: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await livenessOf([runId])).toEqual([null]);

      await waitForLiveness(service, companyId, issueId, [runId]);
    });
  });

  describe("forIssue", () => {
    it("returns issue events plus source-issue project and skill creations with company scoping", async () => {
      const companyId = randomUUID();
      const otherCompanyId = randomUUID();
      const issueId = randomUUID();
      const projectId = randomUUID();
      const skillId = randomUUID();
      await db.insert(companies).values([
        { id: companyId, name: "Activity Co", issuePrefix: `A${companyId.slice(0, 4).toUpperCase()}` },
        { id: otherCompanyId, name: "Other Co", issuePrefix: `B${otherCompanyId.slice(0, 4).toUpperCase()}` },
      ]);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Activity test issue",
      });
      await db.insert(activityLog).values([
        {
          companyId,
          actorType: "user",
          actorId: "user-1",
          action: "issue.updated",
          entityType: "issue",
          entityId: issueId,
          details: { field: "title" },
          createdAt: new Date("2026-12-04T10:00:00Z"),
        },
        {
          companyId,
          actorType: "agent",
          actorId: randomUUID(),
          action: "project.created",
          entityType: "project",
          entityId: projectId,
          details: { sourceIssueId: issueId },
          createdAt: new Date("2026-12-04T10:01:00Z"),
        },
        {
          companyId,
          actorType: "agent",
          actorId: randomUUID(),
          action: "company.skill_created",
          entityType: "company_skill",
          entityId: skillId,
          details: { sourceIssueId: issueId },
          createdAt: new Date("2026-12-04T10:02:00Z"),
        },
        {
          companyId,
          actorType: "agent",
          actorId: randomUUID(),
          action: "record.created",
          entityType: "record",
          entityId: randomUUID(),
          details: { sourceIssueId: issueId, databasePath: "marketing/campaigns" },
          createdAt: new Date("2026-12-04T10:02:30Z"),
        },
        {
          companyId,
          actorType: "agent",
          actorId: randomUUID(),
          action: "record.relations_unlinked",
          entityType: "record",
          entityId: randomUUID(),
          details: { sourceIssueId: issueId, databasePath: "marketing/campaigns", column: "campaign" },
          createdAt: new Date("2026-12-04T10:02:45Z"),
        },
        {
          companyId: otherCompanyId,
          actorType: "agent",
          actorId: randomUUID(),
          action: "project.created",
          entityType: "project",
          entityId: randomUUID(),
          details: { sourceIssueId: issueId },
          createdAt: new Date("2026-12-04T10:03:00Z"),
        },
        {
          companyId: otherCompanyId,
          actorType: "agent",
          actorId: randomUUID(),
          action: "record.created",
          entityType: "record",
          entityId: randomUUID(),
          details: { sourceIssueId: issueId },
          createdAt: new Date("2026-12-04T10:03:30Z"),
        },
      ]);

      const service = activityService(db);
      const scoped = await service.forIssue(issueId, undefined, companyId);
      const inferred = await service.forIssue(issueId);
      const batched = await service.forIssues(companyId, [issueId]);
      expect(scoped.map((row) => row.action)).toEqual([
        "record.relations_unlinked",
        "record.created",
        "company.skill_created",
        "project.created",
        "issue.updated",
      ]);
      expect(inferred.map((row) => row.id)).toEqual(scoped.map((row) => row.id));
      expect((batched.get(issueId) ?? []).map((row) => row.id)).toEqual(scoped.map((row) => row.id));
    });
  });

  it("enforces privacy across issues, comments, documents, projects, skills, and non-UUID entityIds without casting errors", async () => {
    const prevMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    const companyId = randomUUID();
    const viewerUserId = `viewer-${companyId}`;
    const otherUserId = `owner-${companyId}`;
    const openIssueId = randomUUID();
    const privateIssueId = randomUUID();
    const otherDashboardIssueId = randomUUID();
    const ownDashboardIssueId = randomUUID();
    const otherDashboardCommentId = randomUUID();
    const ownDashboardCommentId = randomUUID();
    const otherDashboardDocId = randomUUID();
    const otherDashboardIssueDocId = randomUUID();
    const ownDashboardDocId = randomUUID();
    const ownDashboardIssueDocId = randomUUID();
    const openProjectId = randomUUID();
    const privateProjectId = randomUUID();
    const companySourceId = randomUUID();
    const privateProjectSourceId = randomUUID();
    const companySkillId = randomUUID();
    const privateProjectSkillId = randomUUID();

    try {
      await db.insert(companies).values({
        id: companyId,
        name: "Privacy fast path",
        issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      });
      await db.insert(projects).values([
        { id: openProjectId, companyId, name: "Open project", status: "in_progress", visibility: "open" },
        { id: privateProjectId, companyId, name: "Private project", status: "in_progress", visibility: "private" },
      ]);
      await db.insert(companySkillSources).values([
        { id: companySourceId, companyId, repositoryUrl: "https://example.test/open", fullName: "example/open", trackingRef: "main", accessScope: "company" },
        { id: privateProjectSourceId, companyId, repositoryUrl: "https://example.test/priv", fullName: "example/priv", trackingRef: "main", accessScope: "projects" },
      ]);
      await db.insert(projectSkillSources).values({
        companyId,
        projectId: privateProjectId,
        sourceId: privateProjectSourceId,
        repositoryUrl: "https://example.test/priv",
        trackingRef: "main",
        active: true,
        status: "ready",
      });
      await db.insert(companySkills).values([
        { id: companySkillId, companyId, key: "open-skill", slug: "open-skill", name: "Open Skill", markdown: "# Open", sourceType: "github", accessSourceId: companySourceId },
        { id: privateProjectSkillId, companyId, key: "priv-skill", slug: "priv-skill", name: "Private Skill", markdown: "# Priv", sourceType: "github", accessSourceId: privateProjectSourceId },
      ]);
      await db.insert(issues).values([
        { id: openIssueId, companyId, title: "Open", status: "todo", priority: "medium", visibility: "open" },
        { id: privateIssueId, companyId, title: "Private", status: "todo", priority: "medium", visibility: "private", privacyRootIssueId: privateIssueId, responsibleUserId: otherUserId },
        { id: otherDashboardIssueId, companyId, title: "Other dashboard", status: "todo", priority: "medium", originKind: "responsibility_dashboard", originId: otherUserId },
        { id: ownDashboardIssueId, companyId, title: "Own dashboard", status: "todo", priority: "medium", originKind: "responsibility_dashboard", originId: viewerUserId },
      ]);
      await db.insert(issueComments).values([
        { id: otherDashboardCommentId, companyId, issueId: otherDashboardIssueId, authorUserId: otherUserId, body: "Secret" },
        { id: ownDashboardCommentId, companyId, issueId: ownDashboardIssueId, authorUserId: viewerUserId, body: "Mine" },
      ]);
      await db.insert(documents).values([
        { id: otherDashboardDocId, companyId, title: "Secret doc", format: "markdown", latestBody: "secret", latestRevisionNumber: 1 },
        { id: ownDashboardDocId, companyId, title: "Mine doc", format: "markdown", latestBody: "mine", latestRevisionNumber: 1 },
      ]);
      await db.insert(issueDocuments).values([
        { id: otherDashboardIssueDocId, companyId, issueId: otherDashboardIssueId, documentId: otherDashboardDocId, key: "plan" },
        { id: ownDashboardIssueDocId, companyId, issueId: ownDashboardIssueId, documentId: ownDashboardDocId, key: "plan" },
      ]);

      await db.insert(activityLog).values([
        { companyId, actorType: "system", actorId: "system", action: "open.issue", entityType: "issue", entityId: openIssueId },
        { companyId, actorType: "system", actorId: "system", action: "private.issue", entityType: "issue", entityId: privateIssueId },
        { companyId, actorType: "system", actorId: "system", action: "other.dashboard.issue", entityType: "issue", entityId: otherDashboardIssueId },
        { companyId, actorType: "system", actorId: "system", action: "own.dashboard.issue", entityType: "issue", entityId: ownDashboardIssueId },
        { companyId, actorType: "system", actorId: "system", action: "other.dashboard.comment", entityType: "issue_comment", entityId: otherDashboardCommentId },
        { companyId, actorType: "system", actorId: "system", action: "own.dashboard.comment", entityType: "issue_comment", entityId: ownDashboardCommentId },
        { companyId, actorType: "system", actorId: "system", action: "other.dashboard.doc_by_row", entityType: "issue_document", entityId: otherDashboardIssueDocId },
        { companyId, actorType: "system", actorId: "system", action: "other.dashboard.doc_by_doc", entityType: "issue_document", entityId: otherDashboardDocId },
        { companyId, actorType: "system", actorId: "system", action: "own.dashboard.doc_by_row", entityType: "issue_document", entityId: ownDashboardIssueDocId },
        { companyId, actorType: "system", actorId: "system", action: "own.dashboard.doc_by_doc", entityType: "issue_document", entityId: ownDashboardDocId },
        { companyId, actorType: "system", actorId: "system", action: "open.project", entityType: "project", entityId: openProjectId },
        { companyId, actorType: "system", actorId: "system", action: "private.project", entityType: "project", entityId: privateProjectId },
        { companyId, actorType: "system", actorId: "system", action: "open.skill", entityType: "company_skill", entityId: companySkillId },
        { companyId, actorType: "system", actorId: "system", action: "private.skill", entityType: "company_skill", entityId: privateProjectSkillId },
        { companyId, actorType: "system", actorId: "system", action: "open.source", entityType: "company_skill_source", entityId: companySourceId },
        { companyId, actorType: "system", actorId: "system", action: "private.source", entityType: "company_skill_source", entityId: privateProjectSourceId },
        { companyId, actorType: "system", actorId: "system", action: "case.hidden", entityType: "case", entityId: randomUUID() },
        { companyId, actorType: "system", actorId: "system", action: "non_uuid.company", entityType: "company", entityId: "local-board" },
        { companyId, actorType: "system", actorId: "system", action: "non_uuid.comment", entityType: "issue_comment", entityId: "not-a-uuid" },
        { companyId, actorType: "system", actorId: "system", action: "non_uuid.doc", entityType: "issue_document", entityId: "not-a-uuid" },
        { companyId, actorType: "system", actorId: "system", action: "uppercase.issue", entityType: "issue", entityId: openIssueId.toUpperCase() },
      ]);

      const actor = {
        type: "board" as const,
        userId: viewerUserId,
        companyIds: [companyId],
        source: "session" as const,
        isInstanceAdmin: false,
      };
      const readCondition = await issueReadSqlCondition(db, actor);
      const rows = await withSkillActor(actor, () =>
        activityService(db).list({
          companyId,
          readCondition,
          dashboardUserId: viewerUserId,
        }),
      );
      const actions = new Set(rows.map((r) => r.action));

      expect(actions.has("open.issue")).toBe(true);
      expect(actions.has("own.dashboard.issue")).toBe(true);
      expect(actions.has("own.dashboard.comment")).toBe(true);
      expect(actions.has("own.dashboard.doc_by_row")).toBe(true);
      expect(actions.has("own.dashboard.doc_by_doc")).toBe(true);
      expect(actions.has("open.project")).toBe(true);
      expect(actions.has("open.skill")).toBe(true);
      expect(actions.has("open.source")).toBe(true);
      expect(actions.has("non_uuid.company")).toBe(true);
      expect(actions.has("non_uuid.comment")).toBe(true);
      expect(actions.has("non_uuid.doc")).toBe(true);

      expect(actions.has("private.issue")).toBe(false);
      expect(actions.has("other.dashboard.issue")).toBe(false);
      expect(actions.has("other.dashboard.comment")).toBe(false);
      expect(actions.has("other.dashboard.doc_by_row")).toBe(false);
      expect(actions.has("other.dashboard.doc_by_doc")).toBe(false);
      expect(actions.has("private.project")).toBe(false);
      expect(actions.has("private.skill")).toBe(false);
      expect(actions.has("private.source")).toBe(false);
      expect(actions.has("case.hidden")).toBe(false);
      expect(actions.has("uppercase.issue")).toBe(false);

      const companyOnly = await withSkillActor(actor, () =>
        activityService(db).list({
          companyId,
          entityType: "company",
          readCondition,
          dashboardUserId: viewerUserId,
        }),
      );
      expect(companyOnly.map((r) => r.action)).toEqual(["non_uuid.company"]);

      const issueOnly = await withSkillActor(actor, () =>
        activityService(db).list({
          companyId,
          entityType: "issue",
          readCondition,
          dashboardUserId: viewerUserId,
        }),
      );
      expect(new Set(issueOnly.map((r) => r.action))).toEqual(new Set(["open.issue", "own.dashboard.issue"]));
    } finally {
      if (prevMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
      else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = prevMode;
      await db.delete(activityLog);
      await db.delete(companySkills);
      await db.delete(projectSkillSources);
      await db.delete(companySkillSources);
      await db.delete(projects);
    }
  });

  it("validates textAsUuid without POSIX regex across valid lowercase, uppercase, malformed hyphen, length, and non-hex inputs", async () => {
    const valid = "01234567-89ab-4cde-8f01-23456789abcd";
    const candidates: Array<[string | null, string | null]> = [
      [valid, valid],
      [valid.toUpperCase(), null],
      ["01234567-89aB-4cde-8f01-23456789abcd", null],
      ["", null],
      [null, null],
      ["01234567-89ab-4cde-8f01-23456789abc", null],
      ["01234567-89ab-4cde-8f01-23456789abcde", null],
      ["012345678-9ab-4cde-8f01-23456789abcd", null],
      ["-1234567-89ab-4cde-8f01-23456789abcd", null],
      ["01234567089ab04cde08f01023456789abcd", null],
      ["g1234567-89ab-4cde-8f01-23456789abcd", null],
      ["01234567-89ab-4cde-8f01-23456789abc\n", null],
      ["01234567-89ab-4cde-8f01-23456789abc ", null],
    ];

    for (const [input, expected] of candidates) {
      const captured = await captureClientQueries(db, () =>
        db.execute<{ parsed: string | null }>(sql`select (${textAsUuid(sql`${input}::text`)})::text as parsed`),
      );
      expect(captured.queries[0]!.query).not.toContain(" ~ ");
      expect(captured.result[0]?.parsed ?? null, `input=${JSON.stringify(input)}`).toBe(expected);
    }
  });

  it("uses Index Scan on activity_log_company_created_idx with literal LIMIT, zero regexes, and company-scoped joins under force_generic_plan", async () => {
    const prevMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const viewerUserId = `viewer-${companyId}`;
    const otherUserId = `owner-${companyId}`;
    const openIssueId = randomUUID();
    const otherDashboardIssueId = randomUUID();
    const ownDashboardIssueId = randomUUID();
    const deletedIssueId = randomUUID();
    const otherDashboardCommentId = randomUUID();
    const otherDashboardDocId = randomUUID();
    const otherDashboardIssueDocId = randomUUID();

    try {
      await db.insert(companies).values([
        {
          id: companyId,
          name: "Generic plan activity",
          issuePrefix: `G${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        },
        {
          id: otherCompanyId,
          name: "Other tenant activity",
          issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        },
      ]);
      await db.insert(issues).values([
        { id: openIssueId, companyId, title: "Open", status: "todo", priority: "medium", visibility: "open" },
        { id: otherDashboardIssueId, companyId, title: "Other dashboard", status: "todo", priority: "medium", originKind: "responsibility_dashboard", originId: otherUserId },
        { id: ownDashboardIssueId, companyId, title: "Own dashboard", status: "todo", priority: "medium", originKind: "responsibility_dashboard", originId: viewerUserId },
        ...Array.from({ length: 60 }, (_, idx) => ({
          id: randomUUID(),
          companyId: otherCompanyId,
          title: `Other tenant task ${idx}`,
          status: "todo",
          priority: "medium",
          visibility: "open",
        })),
      ]);
      await db.insert(issueComments).values({
        id: otherDashboardCommentId,
        companyId,
        issueId: otherDashboardIssueId,
        authorUserId: otherUserId,
        body: "Private comment",
      });
      await db.insert(documents).values({
        id: otherDashboardDocId,
        companyId,
        title: "Private doc",
        format: "markdown",
        latestBody: "secret",
        latestRevisionNumber: 1,
      });
      await db.insert(issueDocuments).values({
        id: otherDashboardIssueDocId,
        companyId,
        issueId: otherDashboardIssueId,
        documentId: otherDashboardDocId,
        key: "plan",
      });

      const t0 = new Date("2026-06-01T00:00:00.000Z").getTime();
      await db.insert(activityLog).values([
        ...Array.from({ length: 1400 }, (_, idx) => ({
          companyId: otherCompanyId,
          actorType: "system" as const,
          actorId: "system",
          action: `other.hist.${idx}`,
          entityType: "company",
          entityId: otherCompanyId,
          details: { payload: "q".repeat(512), idx },
          createdAt: new Date(t0 + idx * 1_000),
        })),
        ...Array.from({ length: 350 }, (_, idx) => ({
          companyId,
          actorType: "system" as const,
          actorId: "system",
          action: `hist.${idx}`,
          entityType: "issue",
          entityId: openIssueId,
          details: { payload: "p".repeat(1024), idx },
          createdAt: new Date(t0 + idx * 1_000),
        })),
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "latest.other_dashboard_issue",
          entityType: "issue",
          entityId: otherDashboardIssueId,
          details: { secret: true },
          createdAt: new Date(t0 + 400_000),
        },
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "latest.other_dashboard_comment",
          entityType: "issue_comment",
          entityId: otherDashboardCommentId,
          details: { secret: true },
          createdAt: new Date(t0 + 401_000),
        },
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "latest.other_dashboard_doc",
          entityType: "issue_document",
          entityId: otherDashboardDocId,
          details: { secret: true },
          createdAt: new Date(t0 + 402_000),
        },
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "latest.own_dashboard_issue",
          entityType: "issue",
          entityId: ownDashboardIssueId,
          details: { visible: true },
          createdAt: new Date(t0 + 403_000),
        },
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "latest.open_issue",
          entityType: "issue",
          entityId: openIssueId,
          details: { visible: true },
          createdAt: new Date(t0 + 404_000),
        },
        {
          companyId,
          actorType: "system",
          actorId: "system",
          action: "latest.deleted_issue",
          entityType: "issue",
          entityId: deletedIssueId,
          details: { orphan: true },
          createdAt: new Date(t0 + 399_000),
        },
      ]);
      await db.execute(sql`analyze activity_log; analyze issues; analyze issue_comments; analyze issue_documents;`);

      const actor = {
        type: "board" as const,
        userId: viewerUserId,
        companyIds: [companyId],
        source: "session" as const,
        isInstanceAdmin: false,
      };
      const readCondition = await issueReadSqlCondition(db, actor);
      const captured = await captureClientQueries(db, () =>
        withSkillActor(actor, () =>
          activityService(db).list({
            companyId,
            limit: 10,
            readCondition,
            dashboardUserId: viewerUserId,
          }),
        ),
      );
      expect(captured.result).toHaveLength(10);
      expect(captured.result[0]!.action).toBe("latest.open_issue");
      expect(captured.result[1]!.action).toBe("latest.own_dashboard_issue");
      expect(captured.result.map((r) => r.action)).not.toContain("latest.other_dashboard_issue");
      expect(captured.result.map((r) => r.action)).not.toContain("latest.other_dashboard_comment");
      expect(captured.result.map((r) => r.action)).not.toContain("latest.other_dashboard_doc");

      const mainQuery = captured.queries.find((q) => q.query.includes("from \"activity_log\""))!;
      expect(mainQuery).toBeDefined();
      expect(mainQuery.query).not.toContain(" ~ ");
      expect(mainQuery.query).toMatch(/limit 10\b/i);
      expect(mainQuery.query).toContain("\"issues\".\"company_id\" = \"activity_log\".\"company_id\"");
      expect(mainQuery.query.toLowerCase()).not.toContain("when 'issue' then not exists");

      const reserved = await (db.$client as unknown as { reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }> }).reserve();
      let plan: Awaited<ReturnType<typeof explainGenericPlan>>;
      try {
        const pinnedDb = { $client: Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => {
          let text = strings[0] ?? "";
          vals.forEach((_v, idx) => { text += `$${idx + 1}${strings[idx + 1] ?? ""}`; });
          return reserved.unsafe(text, vals);
        }, { unsafe: reserved.unsafe.bind(reserved) }) } as unknown as typeof db;
        plan = await explainGenericPlan(pinnedDb, mainQuery);
      } finally {
        reserved.release();
      }
      expect(
        plan.some(
          (node) =>
            (node.type === "Index Scan Backward" || node.type === "Index Scan")
            && node.index === "activity_log_company_created_idx",
        ),
      ).toBe(true);
      expect(
        plan.some((node) => node.type === "Sort" && node.sortKey?.some((k) => k.includes("activity_log.created_at"))),
      ).toBe(false);

      const inlineCaptured = await captureClientQueries(db, () =>
        withSkillActor(actor, () =>
          activityService(db).listWithActorNames({
            companyId,
            limit: 10,
            readCondition,
            dashboardUserId: viewerUserId,
          }),
        ),
      );
      expect(inlineCaptured.result.map((r) => r.id)).toEqual(captured.result.map((r) => r.id));
      expect(inlineCaptured.result.every((r) => typeof r.actorName === "string" && r.actorName.length > 0)).toBe(true);
      const inlineMainQuery = inlineCaptured.queries.find((q) => q.query.includes("from \"activity_log\""))!;
      expect(inlineMainQuery).toBeDefined();
      expect(inlineMainQuery.query).toMatch(/limit 10\b/i);
      const inlineReserved = await (db.$client as unknown as { reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }> }).reserve();
      let inlinePlan: Awaited<ReturnType<typeof explainGenericPlan>>;
      try {
        const pinnedDb = { $client: Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => {
          let text = strings[0] ?? "";
          vals.forEach((_v, idx) => { text += `$${idx + 1}${strings[idx + 1] ?? ""}`; });
          return inlineReserved.unsafe(text, vals);
        }, { unsafe: inlineReserved.unsafe.bind(inlineReserved) }) } as unknown as typeof db;
        inlinePlan = await explainGenericPlan(pinnedDb, inlineMainQuery);
      } finally {
        inlineReserved.release();
      }
      expect(
        inlinePlan.some(
          (node) =>
            (node.type === "Index Scan Backward" || node.type === "Index Scan")
            && node.index === "activity_log_company_created_idx",
        ),
      ).toBe(true);
      expect(
        inlinePlan.some((node) => node.type === "Sort" && node.sortKey?.some((k) => k.includes("activity_log.created_at"))),
      ).toBe(false);

      // Direct service callers without `readCondition` must still enforce personal dashboard privacy identically.
      const withoutReadCond = await activityService(db).list({
        companyId,
        limit: 10,
        dashboardUserId: viewerUserId,
      });
      const directActions = withoutReadCond.map((r) => r.action);
      expect(directActions).toContain("latest.open_issue");
      expect(directActions).toContain("latest.own_dashboard_issue");
      expect(directActions).toContain("latest.deleted_issue");
      expect(directActions).not.toContain("latest.other_dashboard_issue");
      expect(directActions).not.toContain("latest.other_dashboard_comment");
      expect(directActions).not.toContain("latest.other_dashboard_doc");
    } finally {
      if (prevMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
      else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = prevMode;
    }
  });

  it("bounds runsForIssues UNION branches, forIssues, and inputFactsForIssues with inline literal LIMITs and minCreatedAt floors without company-wide run scans", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const ordinaryIssueId = randomUUID();
    const conversationIssueId = randomUUID();
    const emptyIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Bounded runs & activity",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Bounded Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
    await db.insert(issues).values([
      { id: ordinaryIssueId, companyId, title: "Ordinary", status: "in_progress", assigneeAgentId: agentId },
      {
        id: conversationIssueId,
        companyId,
        title: "Conversation",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: "user-1",
        conversationState: "waiting",
      },
      { id: emptyIssueId, companyId, title: "Zero runs", status: "todo", assigneeAgentId: agentId },
      { id: otherIssueId, companyId, title: "Noise", status: "in_progress", assigneeAgentId: agentId },
    ]);

    const tBase = Date.parse("2026-10-01T00:00:00.000Z");
    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 240 }, (_, idx) => ({
        id: randomUUID(),
        companyId,
        agentId,
        issueId: otherIssueId,
        status: "succeeded" as const,
        contextSnapshot: { issueId: otherIssueId, padding: "z".repeat(2048) },
        createdAt: new Date(tBase + (idx + 100) * 1000),
      })),
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: randomUUID(),
        companyId,
        agentId,
        issueId: ordinaryIssueId,
        status: "succeeded" as const,
        contextSnapshot: { issueId: ordinaryIssueId },
        createdAt: new Date(tBase + idx * 1000),
      })),
    ]);

    // Conversation runs: two legacy runs linked ONLY via activity_log (with 3 activity entries on the newer one!),
    // plus one unrelated run logged on conversationIssueId whose context points to otherIssueId (must be excluded!).
    const convLegacyOld = randomUUID();
    const convLegacyNew = randomUUID();
    const convMismatchedRun = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: convLegacyOld,
        companyId,
        agentId,
        issueId: null,
        status: "succeeded",
        contextSnapshot: { issueId: conversationIssueId },
        createdAt: new Date(tBase + 20 * 1000),
      },
      {
        id: convLegacyNew,
        companyId,
        agentId,
        issueId: null,
        status: "succeeded",
        contextSnapshot: { issueId: conversationIssueId },
        createdAt: new Date(tBase + 25 * 1000),
      },
      {
        id: convMismatchedRun,
        companyId,
        agentId,
        issueId: null,
        status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date(tBase + 30 * 1000),
      },
    ]);

    const recentCommentId = randomUUID();
    const recentCommentAt = new Date(tBase + 500 * 1000);
    await db.insert(activityLog).values([
      ...Array.from({ length: 80 }, (_, idx) => ({
        companyId,
        actorType: "system" as const,
        actorId: "system",
        action: "issue.updated",
        entityType: "issue",
        entityId: ordinaryIssueId,
        createdAt: new Date(tBase + idx * 1000),
      })),
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        runId: convLegacyOld,
        action: "issue.updated",
        entityType: "issue",
        entityId: conversationIssueId,
        createdAt: new Date(tBase + 21 * 1000),
      },
      ...Array.from({ length: 3 }, (_, idx) => ({
        companyId,
        actorType: "agent" as const,
        actorId: agentId,
        runId: convLegacyNew,
        action: `tool.step.${idx}`,
        entityType: "issue",
        entityId: conversationIssueId,
        createdAt: new Date(tBase + (26 + idx) * 1000),
      })),
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        runId: convMismatchedRun,
        action: "issue.updated",
        entityType: "issue",
        entityId: conversationIssueId,
        createdAt: new Date(tBase + 31 * 1000),
      },
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.comment_added",
        entityType: "issue",
        entityId: ordinaryIssueId,
        details: { commentId: recentCommentId },
        createdAt: recentCommentAt,
      },
    ]);
    await db.execute(sql`analyze heartbeat_runs; analyze activity_log; analyze issues; analyze agents;`);

    const svc = activityService(db);
    const targetIds = [ordinaryIssueId, conversationIssueId, emptyIssueId];

    const capturedRuns = await captureClientQueries(db, () =>
      svc.runsForIssues(companyId, targetIds, null, 2, {
        skipLivenessBackfill: true,
        conversationIssueIds: new Set([conversationIssueId]),
      } as Parameters<typeof svc.runsForIssues>[4]),
    );

    for (const issueId of targetIds) {
      const single = await svc.runsForIssue(companyId, issueId, null, 2, undefined, { skipLivenessBackfill: true });
      expect(capturedRuns.result.get(issueId), issueId).toEqual(single);
    }
    expect(capturedRuns.result.get(conversationIssueId)?.map((r) => r.runId)).toEqual([convLegacyNew, convLegacyOld]);

    // Also verify runsForIssues without precomputed conversationIssueIds matches runsForIssue identically.
    const withoutPreknownConv = await svc.runsForIssues(companyId, targetIds, null, 2, { skipLivenessBackfill: true });
    for (const issueId of targetIds) {
      expect(withoutPreknownConv.get(issueId), `auto-conv ${issueId}`).toEqual(capturedRuns.result.get(issueId));
    }

    const runsMainQuery = capturedRuns.queries.find((q) => q.query.includes("matched_runs"))!;
    expect(runsMainQuery).toBeDefined();
    expect(runsMainQuery.query.toLowerCase()).not.toMatch(/limit\s+\$\d+/);
    expect(runsMainQuery.query.toLowerCase()).toContain("limit 2");
    expect(runsMainQuery.query.toLowerCase()).not.toContain("from \"issues\"");

    const reserved = await (db.$client as unknown as { reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }> }).reserve();
    let runsPlan: Awaited<ReturnType<typeof explainGenericPlan>>;
    try {
      const pinnedDb = { $client: Object.assign((strings: TemplateStringsArray, ...vals: unknown[]) => {
        let text = strings[0] ?? "";
        vals.forEach((_v, idx) => { text += `$${idx + 1}${strings[idx + 1] ?? ""}`; });
        return reserved.unsafe(text, vals);
      }, { unsafe: reserved.unsafe.bind(reserved) }) } as unknown as typeof db;
      runsPlan = await explainGenericPlan(pinnedDb, runsMainQuery);
    } finally {
      reserved.release();
    }
    expect(runsPlan.some((node) => node.index === "heartbeat_runs_company_created_at_desc_idx")).toBe(false);

    const capturedActivity = await captureClientQueries(db, () => svc.forIssues(companyId, targetIds, 50));
    const activityMainQuery = capturedActivity.queries[0]!;
    expect(activityMainQuery.query.toLowerCase()).not.toMatch(/limit\s+\$\d+/);
    expect(activityMainQuery.query.toLowerCase()).toContain("limit 50");

    const capturedFacts = await captureClientQueries(db, () =>
      (svc.inputFactsForIssues as (
        cId: string,
        map: ReadonlyMap<string, readonly string[]>,
        opts?: { minCreatedAtByIssue?: ReadonlyMap<string, Date> },
      ) => ReturnType<typeof svc.inputFactsForIssues>)(
        companyId,
        new Map([[ordinaryIssueId, [recentCommentId]]]),
        { minCreatedAtByIssue: new Map([[ordinaryIssueId, new Date(recentCommentAt.getTime() - 60_000)]]) },
      ),
    );
    expect(capturedFacts.result.get(ordinaryIssueId)).toEqual(
      await svc.inputFactsForIssue(companyId, ordinaryIssueId, [recentCommentId]),
    );
    expect(capturedFacts.queries[0]!.query.toLowerCase()).toMatch(/"created_at"\s*>=/);
  });

  it("redacts restricted record metadata in issue activity for actors lacking record-database read access", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const restrictedDbId = randomUUID();
    const openDbId = randomUUID();
    const restrictedRecordId = randomUUID();
    const openRecordId = randomUUID();
    const fallbackOpenRecordId = randomUUID();
    const memberUserId = `member-${randomUUID()}`;
    const ownerUserId = `owner-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Record Authz Co",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: memberUserId,
        membershipRole: "member",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        membershipRole: "owner",
        status: "active",
      },
    ]);
    await db.insert(recordDatabases).values([
      {
        id: restrictedDbId,
        companyId,
        path: "finance/secret-budgets",
        name: "Secret Budgets",
        singularName: "Budget",
        accessMode: "restricted",
        createdByUserId: ownerUserId,
      },
      {
        id: openDbId,
        companyId,
        path: "marketing/deliverables",
        name: "Deliverables",
        singularName: "Deliverable",
        accessMode: "company_open",
        createdByUserId: ownerUserId,
      },
    ]);
    await db.insert(records).values({
      id: fallbackOpenRecordId,
      companyId,
      databaseId: openDbId,
      title: "Fallback Lookup Record",
      createdByUserId: ownerUserId,
    });
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: randomUUID(),
        action: "record.attachment_uploaded",
        entityType: "record",
        entityId: restrictedRecordId,
        details: {
          sourceIssueId: issueId,
          databaseId: restrictedDbId,
          databasePath: "finance/secret-budgets",
          recordKey: "fy26-comp-plan",
          filename: "executive-salaries.pdf",
          propertyKeys: ["salary", "bonus"],
        },
      },
      {
        companyId,
        actorType: "agent",
        actorId: randomUUID(),
        action: "record.created",
        entityType: "record",
        entityId: openRecordId,
        details: {
          sourceIssueId: issueId,
          databaseId: openDbId,
          databasePath: "marketing/deliverables",
          recordKey: "launch-thread",
        },
      },
      {
        companyId,
        actorType: "agent",
        actorId: randomUUID(),
        action: "record.updated",
        entityType: "record",
        entityId: fallbackOpenRecordId,
        details: {
          sourceIssueId: issueId,
          recordKey: "fallback-lookup",
        },
      },
    ]);

    const rawRows = await activityService(db).forIssue(issueId, 50, companyId);
    expect(rawRows).toHaveLength(3);

    // 1. Issue-scoped agent token without standard company_scope:read gets all record rows redacted
    const scopedAgentActor = {
      type: "agent" as const,
      agentId: randomUUID(),
      companyId,
      keyScope: { kind: "task_bridge" as const, parentIssueId: issueId },
    };
    const scopedResult = await redactUnauthorizedRecordActivityRows(
      db,
      scopedAgentActor,
      companyId,
      rawRows,
    );
    for (const row of scopedResult) {
      expect(row.details).toEqual({ sourceIssueId: issueId, redacted: true });
    }

    // 2. Company member without restricted-database grant gets restricted row redacted, open row preserved
    const memberActor = {
      type: "board" as const,
      userId: memberUserId,
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };
    const memberResult = await redactUnauthorizedRecordActivityRows(
      db,
      memberActor,
      companyId,
      rawRows,
    );
    const restrictedForMember = memberResult.find((r) => r.entityId === restrictedRecordId);
    const openForMember = memberResult.find((r) => r.entityId === openRecordId);
    const fallbackOpenForMember = memberResult.find((r) => r.entityId === fallbackOpenRecordId);
    expect(restrictedForMember?.details).toEqual({ sourceIssueId: issueId, redacted: true });
    expect(openForMember?.details).toMatchObject({
      sourceIssueId: issueId,
      databasePath: "marketing/deliverables",
      recordKey: "launch-thread",
    });
    expect(fallbackOpenForMember?.details).toMatchObject({
      sourceIssueId: issueId,
      recordKey: "fallback-lookup",
    });

    // 3. Company owner retains full metadata on both restricted and open databases
    const ownerActor = {
      type: "board" as const,
      userId: ownerUserId,
      companyIds: [companyId],
      source: "session" as const,
      isInstanceAdmin: false,
    };
    const ownerResult = await redactUnauthorizedRecordActivityRows(
      db,
      ownerActor,
      companyId,
      rawRows,
    );
    const restrictedForOwner = ownerResult.find((r) => r.entityId === restrictedRecordId);
    expect(restrictedForOwner?.details).toMatchObject({
      sourceIssueId: issueId,
      databasePath: "finance/secret-budgets",
      filename: "executive-salaries.pdf",
    });
  });

  it("redacts restricted record and database metadata in company activity and agent audit routes", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const restrictedDbId = randomUUID();
    const openDbId = randomUUID();
    const restrictedRecordId = randomUUID();
    const openRecordId = randomUUID();
    const memberUserId = `member-${randomUUID()}`;
    const ownerUserId = `owner-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Audit Redaction Co",
      issuePrefix: `AR${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Audit Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
    await db.insert(authUsers).values([
      { id: memberUserId, name: "Member", email: `${memberUserId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      { id: ownerUserId, name: "Owner", email: `${ownerUserId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: memberUserId,
        membershipRole: "member",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        membershipRole: "owner",
        status: "active",
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Audit visibility issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(recordDatabases).values([
      {
        id: restrictedDbId,
        companyId,
        path: "finance/secret-budgets",
        name: "Secret Budgets",
        singularName: "Budget",
        accessMode: "restricted",
        createdByUserId: ownerUserId,
      },
      {
        id: openDbId,
        companyId,
        path: "marketing/campaigns",
        name: "Campaigns",
        singularName: "Campaign",
        accessMode: "company_open",
      },
    ]);
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        action: "record.attachment_uploaded",
        entityType: "record",
        entityId: restrictedRecordId,
        details: {
          sourceIssueId: issueId,
          databaseId: restrictedDbId,
          databasePath: "finance/secret-budgets",
          filename: "secret-payroll.pdf",
          propertyKeys: ["salary"],
        },
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        action: "record_database.updated",
        entityType: "record_database",
        entityId: restrictedDbId,
        details: {
          sourceIssueId: issueId,
          databasePath: "finance/secret-budgets",
          name: "Secret Budgets",
        },
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        action: "record.created",
        entityType: "record",
        entityId: openRecordId,
        details: {
          sourceIssueId: issueId,
          databaseId: openDbId,
          databasePath: "marketing/campaigns",
        },
      },
    ]);

    const makeApp = (actorUserId: string, isOwner: boolean) => {
      const app = express();
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId: actorUserId,
          source: "session",
          isInstanceAdmin: isOwner,
          companyIds: [companyId],
        };
        next();
      });
      app.use("/api", activityRoutes(db));
      return app;
    };

    const memberApp = makeApp(memberUserId, false);
    const ownerApp = makeApp(ownerUserId, true);

    // 1) Company-wide activity route
    const memberActivityRes = await request(memberApp).get(`/api/companies/${companyId}/activity`);
    expect(memberActivityRes.status).toBe(200);
    const memberRestrictedRec = memberActivityRes.body.find((r: { entityId: string }) => r.entityId === restrictedRecordId);
    const memberRestrictedDb = memberActivityRes.body.find((r: { entityId: string }) => r.entityId === restrictedDbId);
    const memberOpenRec = memberActivityRes.body.find((r: { entityId: string }) => r.entityId === openRecordId);
    expect(memberRestrictedRec?.details).toEqual({ sourceIssueId: issueId, redacted: true });
    expect(memberRestrictedDb?.details).toEqual({ sourceIssueId: issueId, redacted: true });
    expect(memberOpenRec?.details).toMatchObject({ databasePath: "marketing/campaigns" });

    // 2) Agent audit route (actorScope=all for member, actorScope=agents for owner)
    const memberAuditRes = await request(memberApp).get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`);
    expect(memberAuditRes.status).toBe(200);
    expect(JSON.stringify(memberAuditRes.body)).not.toContain("secret-payroll.pdf");
    expect(JSON.stringify(memberAuditRes.body)).not.toContain("finance/secret-budgets");

    const ownerAuditRes = await request(ownerApp).get(`/api/companies/${companyId}/audit/agent-actions?actorScope=agents`);
    expect(ownerAuditRes.status).toBe(200);
    const ownerRestrictedRec = ownerAuditRes.body.items.find((r: { entityId: string }) => r.entityId === restrictedRecordId);
    expect(ownerRestrictedRec?.details).toMatchObject({
      databasePath: "finance/secret-budgets",
      filename: "secret-payroll.pdf",
    });
  });

  it("uses activity_log_company_source_issue_created_idx for both single-task and batched source-issue activity queries", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Index Plan Co",
      issuePrefix: `I${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "agent",
      actorId: randomUUID(),
      action: "record.created",
      entityType: "record",
      entityId: randomUUID(),
      details: { sourceIssueId: issueId, databaseId: randomUUID() },
    });

    const svc = activityService(db);
    const singleCapture = await captureClientQueries(db, () => svc.forIssue(issueId, 50, companyId));
    const batchCapture = await captureClientQueries(db, () => svc.forIssues(companyId, [issueId], 50));

    const reserved = await (
      db.$client as unknown as {
        reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }>;
      }
    ).reserve();
    try {
      await reserved.unsafe("set enable_seqscan = off");
      const pinnedDb = {
        $client: Object.assign(
          (strings: TemplateStringsArray, ...vals: unknown[]) => {
            let text = strings[0] ?? "";
            vals.forEach((_v, idx) => {
              text += `$${idx + 1}${strings[idx + 1] ?? ""}`;
            });
            return reserved.unsafe(text, vals);
          },
          { unsafe: reserved.unsafe.bind(reserved) },
        ),
      } as unknown as typeof db;

      const singlePlan = await explainGenericPlan(pinnedDb, singleCapture.queries[0]!);
      const batchPlan = await explainGenericPlan(pinnedDb, batchCapture.queries[0]!);
      expect(singlePlan.some((node) => node.index === "activity_log_company_source_issue_created_idx")).toBe(true);
      expect(batchPlan.some((node) => node.index === "activity_log_company_source_issue_created_idx")).toBe(true);
    } finally {
      await reserved.unsafe("set enable_seqscan = on").catch(() => {});
      reserved.release();
    }
  });
});
