import {
  activityLog, documentRevisions, heartbeatRunEvents, issueComments, issueDocuments,
  issues, issueWorkProducts, workspaceOperations, type Db,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { and, count, desc, eq, isNull, max, notInArray, sql } from "drizzle-orm";
import { getIssueContinuationSummaryDocument } from "../issue-continuation-summary.js";
import type { RunLivenessEvidenceInput } from "../run-liveness.js";

const LIVENESS_BOOKKEEPING_ACTIVITY_ACTIONS = [
  "environment.lease_acquired",
  "environment.lease_released",
  "cost.reported",
];

const LIVENESS_BOOKKEEPING_EVENT_TYPES = [
  "lifecycle",
  "adapter.invoke",
  "error",
];

type Run = { id: string; companyId: string };

function runEvidence(db: Db, run: Run) {
  const workspace = db.select({
    count: count().as("workspace_count"),
    latestAt: max(workspaceOperations.startedAt).as("workspace_latest"),
  }).from(workspaceOperations).where(and(
    eq(workspaceOperations.companyId, run.companyId),
    eq(workspaceOperations.heartbeatRunId, run.id),
  )).as("workspace");
  const activity = db.select({
    count: count().as("activity_count"),
    latestAt: max(activityLog.createdAt).as("activity_latest"),
  }).from(activityLog).where(and(
    eq(activityLog.companyId, run.companyId),
    eq(activityLog.runId, run.id),
    notInArray(activityLog.action, LIVENESS_BOOKKEEPING_ACTIVITY_ACTIONS),
  )).as("activity");
  const events = db.select({
    count: count().as("event_count"),
    latestAt: max(heartbeatRunEvents.createdAt).as("event_latest"),
  }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, run.companyId),
    eq(heartbeatRunEvents.runId, run.id),
    notInArray(heartbeatRunEvents.eventType, LIVENESS_BOOKKEEPING_EVENT_TYPES),
  )).as("events");
  return db.select().from(workspace).crossJoin(activity).crossJoin(events);
}

async function readEvidence(db: Db, run: Run, issueId: string | null) {
  const query = runEvidence(db, run);
  if (!issueId) {
    const [row] = await query;
    return { ...row, issue: null, comments: null, revisions: null, products: null };
  }

  const issue = db.select({
    status: issues.status, title: issues.title, description: issues.description, workMode: issues.workMode,
  }).from(issues).where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId))).as("issue");
  const ownComments = and(
    eq(issueComments.companyId, run.companyId),
    eq(issueComments.issueId, issueId),
    eq(issueComments.createdByRunId, run.id),
  );
  const recent = db.select({ body: issueComments.body }).from(issueComments).where(ownComments)
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id)).limit(5);
  const comments = db.select({
    count: count().as("comment_count"),
    latestAt: max(issueComments.createdAt).as("comment_latest"),
    bodies: sql<string[]>`to_json(array(${recent.getSQL()}))`.as("comment_bodies"),
  }).from(issueComments).where(and(ownComments, isNull(issueComments.deletedAt))).as("comments");
  const revisions = db.select({
    count: count().as("revision_count"),
    planCount: sql<number>`count(*) filter (where ${issueDocuments.key} = 'plan')::int`.as("plan_count"),
    latestAt: max(documentRevisions.createdAt).as("revision_latest"),
  }).from(documentRevisions).innerJoin(issueDocuments, eq(documentRevisions.documentId, issueDocuments.documentId))
    .where(and(
      eq(documentRevisions.companyId, run.companyId),
      eq(documentRevisions.createdByRunId, run.id),
      eq(issueDocuments.companyId, run.companyId),
      eq(issueDocuments.issueId, issueId),
      sql`${issueDocuments.key} != ${ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY}`,
    )).as("revisions");
  const products = db.select({
    count: count().as("product_count"),
    latestAt: max(issueWorkProducts.createdAt).as("product_latest"),
  }).from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, run.companyId),
    eq(issueWorkProducts.issueId, issueId),
    eq(issueWorkProducts.createdByRunId, run.id),
  )).as("products");
  const [row] = await query.crossJoin(comments).crossJoin(revisions).crossJoin(products).leftJoin(issue, sql`true`);
  return row;
}

export async function readRunLivenessFacts(db: Db, run: Run, issueId: string | null) {
  const { workspace, activity, events, issue, comments, revisions, products } = await readEvidence(db, run, issueId);
  const summary = issueId && issue ? await getIssueContinuationSummaryDocument(db, issueId) : null;
  let latestEvidenceAt: Date | null = null;
  for (const date of [comments?.latestAt, revisions?.latestAt, products?.latestAt,
    workspace.latestAt, activity.latestAt, events.latestAt]) {
    if (date && (!latestEvidenceAt || date > latestEvidenceAt)) latestEvidenceAt = date;
  }
  const evidence: RunLivenessEvidenceInput = {
    issueCommentsCreated: comments?.count ?? 0,
    documentRevisionsCreated: revisions?.count ?? 0,
    planDocumentRevisionsCreated: revisions?.planCount ?? 0,
    workProductsCreated: products?.count ?? 0,
    workspaceOperationsCreated: workspace.count,
    activityEventsCreated: activity.count,
    toolOrActionEventsCreated: events.count,
    latestEvidenceAt,
  };
  return {
    issue, issueCommentBodies: comments?.bodies.reverse() ?? [],
    continuationSummaryBody: summary?.body ?? null, evidence,
  };
}
