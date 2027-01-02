import {
  activityLog, createDb, documentRevisions, documents, heartbeatRunEvents,
  issueComments, issueDocuments, issues, issueWorkProducts, workspaceOperations,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { meterDatabaseStatements } from "../../__tests__/helpers/database-statement-meter.js";
import { database, db, fixture, support, useRunCompletionHarness } from "./__tests__/run-completion-harness.js";
import { readRunLivenessFacts } from "./run-liveness-facts.js";

async function measure(run: { id: string; companyId: string }, issueId: string | null) {
  const url = process.env.PAPERCLIP_TEST_DATABASE_URL ?? database!.connectionString;
  const client = createDb(url, { maxConnections: 1 });
  const meter = meterDatabaseStatements(client, url);
  try {
    const before = meter.read();
    const facts = await readRunLivenessFacts(client, run, issueId);
    const after = meter.read();
    return { facts, statements: after.statements - before.statements, waits: after.waits - before.waits };
  } finally {
    meter.uninstall();
    await client.$client.end({ timeout: 1 });
  }
}

describe.skipIf(!support.supported && !process.env.PAPERCLIP_TEST_DATABASE_URL)("heartbeat liveness reads", () => {
  useRunCompletionHarness("pc-run-liveness-facts");

  it("reads the scoped task evidence and the undo-aware summary in two waits", async () => {
    const { run } = await fixture();
    const { companyId, id: createdByRunId } = run;
    const [task, other] = await db.insert(issues).values([
      { companyId, title: "Answer", description: "Give the answer" },
      { companyId, title: "Elsewhere" },
    ]).returning();
    const issueId = task.id;
    const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
    const comment = { companyId, issueId, createdByRunId };
    const bodies = ["oldest", "second", "comma, quote \"", "line\nbreak", "🍎", "last", "deleted"];
    await db.insert(issueComments).values([
      ...bodies.map((body, i) => ({ ...comment, body, createdAt: stamp(i), deletedAt: i === 6 ? stamp(7) : null })),
      { ...comment, body: "another issue", issueId: other.id },
      { ...comment, body: "unrelated author", createdByRunId: null },
    ]);
    const [plan, summary] = await db.insert(documents).values([
      { companyId, latestBody: "plan" }, { companyId, latestBody: "carry over" },
    ]).returning();
    await db.insert(issueDocuments).values([
      { companyId, issueId, documentId: plan.id, key: "plan" },
      { companyId, issueId, documentId: summary.id, key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY },
    ]);
    await db.insert(documentRevisions).values([
      { companyId, documentId: plan.id, createdByRunId, body: "draft", revisionNumber: 1, createdAt: stamp(2) },
      { companyId, documentId: plan.id, createdByRunId, body: "plan", revisionNumber: 2, createdAt: stamp(3) },
      { companyId, documentId: summary.id, createdByRunId, body: "carry over", revisionNumber: 1, createdAt: stamp(20) },
    ]);
    await db.insert(issueWorkProducts).values({
      ...comment, title: "Result", type: "link", provider: "test", status: "active", createdAt: stamp(4),
    });
    await db.insert(workspaceOperations).values({
      companyId, heartbeatRunId: run.id, phase: "setup", startedAt: stamp(1),
    });
    const activity = { companyId, runId: run.id, actorId: run.agentId, entityId: issueId, entityType: "issue" };
    await db.insert(activityLog).values([
      { ...activity, action: "issue.updated", createdAt: stamp(5) },
      { ...activity, action: "cost.reported", createdAt: stamp(22) },
    ]);
    const event = { companyId, runId: run.id, agentId: run.agentId };
    await db.insert(heartbeatRunEvents).values([
      { ...event, eventType: "tool", seq: 1, createdAt: stamp(8) },
      { ...event, eventType: "lifecycle", seq: 2, createdAt: stamp(24) },
    ]);

    const result = await measure(run, issueId);
    expect(result.facts).toEqual({
      issue: { status: task.status, title: task.title, description: task.description, workMode: task.workMode },
      issueCommentBodies: bodies.slice(-5),
      continuationSummaryBody: "carry over",
      evidence: {
        issueCommentsCreated: 6, documentRevisionsCreated: 2, planDocumentRevisionsCreated: 2,
        workProductsCreated: 1, workspaceOperationsCreated: 1, activityEventsCreated: 1,
        toolOrActionEventsCreated: 1, latestEvidenceAt: stamp(8),
      },
    });
    expect(result).toMatchObject({ waits: 2, statements: 2 });
  });

  it("keeps an empty task and its summary separate from another company", async () => {
    const { run } = await fixture();
    const { run: other } = await fixture({}, "OTHER");
    const { companyId } = run;
    const [task] = await db.insert(issues).values({ companyId, title: "Empty task" }).returning();
    const [summary] = await db.insert(documents).values({ companyId, latestBody: "Same company only" }).returning();
    await db.insert(issueDocuments).values({
      companyId, issueId: task.id, documentId: summary.id, key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
    });
    const own = await measure(run, task.id);
    expect(own.facts).toMatchObject({
      issue: { title: task.title }, issueCommentBodies: [], continuationSummaryBody: "Same company only",
      evidence: { latestEvidenceAt: null, issueCommentsCreated: 0 },
    });
    const foreign = await measure(other, task.id);
    expect(foreign.facts).toEqual({ ...own.facts, issue: null, continuationSummaryBody: null });
    expect(foreign).toMatchObject({ waits: 1, statements: 1 });
  });

  it("reads only run evidence without a task and retains empty counts", async () => {
    const { run } = await fixture();
    const result = await measure(run, null);
    expect(result.facts).toEqual({
      issue: null, issueCommentBodies: [], continuationSummaryBody: null,
      evidence: {
        issueCommentsCreated: 0, documentRevisionsCreated: 0, planDocumentRevisionsCreated: 0,
        workProductsCreated: 0, workspaceOperationsCreated: 0, activityEventsCreated: 0,
        toolOrActionEventsCreated: 0, latestEvidenceAt: null,
      },
    });
    expect(result).toMatchObject({ waits: 1, statements: 1 });
  });
});
