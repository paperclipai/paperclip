import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { textAsUuid } from "../database-id-filter.js";
import { withHumanDirectedWork } from "../services/human-directed-work.js";
import { attentionRunHistoryQuery, recoveredProviderRuns } from "../services/attention-provider-limits.js";
import type { TrustPresetResolution } from "../services/trust-preset-resolver.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

describeEmbedded("UUID primary-key lookup queries without ::text casts", () => {
  let embedded: EmbeddedPostgresTestDatabase;
  let db: Db;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    embedded = await startEmbeddedPostgresTestDatabase("paperclip-uuid-pk-lookups-");
    db = createDb(embedded.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "UUID Lookup Test Co",
      issuePrefix: "ULT",
      issueCounter: 100,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Lookup Agent",
      role: "engineer",
      adapterType: "process",
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await embedded?.cleanup();
  });

  function lowTrustResolution(issueId: string): TrustPresetResolution {
    return {
      kind: "low_trust_review",
      preset: LOW_TRUST_REVIEW_PRESET,
      boundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId, issueIds: [issueId] },
      sourcePresets: { issue: LOW_TRUST_REVIEW_PRESET },
    };
  }

  it("withHumanDirectedWork matches canonical lowercase UUIDs and fails closed on uppercase, malformed, and null values", async () => {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Human directed issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: "ULT-1",
    });

    const runValidIssueId = randomUUID();
    const runValidTaskId = randomUUID();
    const runParentId = randomUUID();
    const runRetryChildId = randomUUID();
    const runUppercaseId = randomUUID();
    const runMalformedWithValidTaskId = randomUUID();
    const runNullSnapshot = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: runValidIssueId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId },
      },
      {
        id: runValidTaskId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { taskId: issueId },
      },
      {
        id: runParentId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        contextSnapshot: { issueId },
      },
      {
        id: runRetryChildId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        retryOfRunId: runParentId,
        contextSnapshot: { issueId },
      },
      {
        id: runUppercaseId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: issueId.toUpperCase() },
      },
      {
        id: runMalformedWithValidTaskId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: "not-a-uuid", taskId: issueId },
      },
      {
        id: runNullSnapshot,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: {},
      },
    ]);

    await db.insert(agentWakeupRequests).values([
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "issue_assigned",
        status: "completed",
        runId: runValidIssueId,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { issueId, _paperclipWakeContext: { source: "issue.assigned" } },
      },
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "issue_assigned",
        status: "completed",
        runId: runValidTaskId,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { taskId: issueId, _paperclipWakeContext: { source: "issue.assigned" } },
      },
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "issue_assigned",
        status: "completed",
        runId: runParentId,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { issueId, _paperclipWakeContext: { source: "issue.assigned" } },
      },
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "issue_assigned",
        status: "completed",
        runId: runUppercaseId,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { issueId, _paperclipWakeContext: { source: "issue.assigned" } },
      },
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "issue_assigned",
        status: "completed",
        runId: runMalformedWithValidTaskId,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { issueId, _paperclipWakeContext: { source: "issue.assigned" } },
      },
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "issue_assigned",
        status: "completed",
        runId: runNullSnapshot,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { issueId, _paperclipWakeContext: { source: "issue.assigned" } },
      },
    ]);

    const base = lowTrustResolution(issueId);

    const resValidIssue = await withHumanDirectedWork(db, base, { companyId, agentId, runId: runValidIssueId });
    expect(resValidIssue).toMatchObject({ kind: "low_trust_review", humanDirectedIssueId: issueId });

    const resValidTask = await withHumanDirectedWork(db, base, { companyId, agentId, runId: runValidTaskId });
    expect(resValidTask).toMatchObject({ kind: "low_trust_review", humanDirectedIssueId: issueId });

    const resRetry = await withHumanDirectedWork(db, base, { companyId, agentId, runId: runRetryChildId });
    expect(resRetry).toMatchObject({ kind: "low_trust_review", humanDirectedIssueId: issueId });

    const resUppercase = await withHumanDirectedWork(db, base, { companyId, agentId, runId: runUppercaseId });
    expect(resUppercase).toEqual(base);

    const resMalformed = await withHumanDirectedWork(db, base, { companyId, agentId, runId: runMalformedWithValidTaskId });
    expect(resMalformed).toEqual(base);

    const resNull = await withHumanDirectedWork(db, base, { companyId, agentId, runId: runNullSnapshot });
    expect(resNull).toEqual(base);
  });

  it("recoveredProviderRuns and attentionRunHistoryQuery preserve exact coalesce and UUID-casing semantics", async () => {
    const doneIssueId = randomUUID();
    const runByUppercaseUnlinked = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: runByUppercaseUnlinked,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      errorCode: "native_provider_usage_limit",
      contextSnapshot: { issueId: doneIssueId.toUpperCase() },
    });

    await db.insert(issues).values({
      id: doneIssueId,
      companyId,
      title: "Completed provider limit issue",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 2,
      identifier: "ULT-2",
    });

    const runByIssueCol = randomUUID();
    const runByNativeIssueCol = randomUUID();
    const runBySnapshotIssueId = randomUUID();
    const runBySnapshotTaskId = randomUUID();
    const runByMalformedWithValidTask = randomUUID();
    const runByNull = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: runByIssueCol,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        issueId: doneIssueId,
        contextSnapshot: {},
      },
      {
        id: runByNativeIssueCol,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        nativeIssueId: doneIssueId,
        contextSnapshot: {},
      },
      {
        id: runBySnapshotIssueId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        contextSnapshot: { issueId: doneIssueId },
      },
      {
        id: runBySnapshotTaskId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        contextSnapshot: { taskId: doneIssueId },
      },
      {
        id: runByMalformedWithValidTask,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        contextSnapshot: { issueId: "bad-id", taskId: doneIssueId },
      },
      {
        id: runByNull,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        contextSnapshot: {},
      },
    ]);

    const fallbackRunIds = [
      runByNativeIssueCol,
      runBySnapshotIssueId,
      runBySnapshotTaskId,
    ];
    await db
      .update(heartbeatRuns)
      .set({ issueId: null })
      .where(inArray(heartbeatRuns.id, fallbackRunIds));

    const storedRows = await db
      .select({
        id: heartbeatRuns.id,
        issueId: heartbeatRuns.issueId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
      })
      .from(heartbeatRuns)
      .where(
        inArray(heartbeatRuns.id, [
          runByIssueCol,
          runByNativeIssueCol,
          runBySnapshotIssueId,
          runBySnapshotTaskId,
          runByUppercaseUnlinked,
          runByMalformedWithValidTask,
          runByNull,
        ]),
      );
    const byId = new Map(storedRows.map((row) => [row.id, row]));
    expect(byId.get(runByIssueCol)).toEqual({ id: runByIssueCol, issueId: doneIssueId, nativeIssueId: null });
    expect(byId.get(runByNativeIssueCol)).toEqual({ id: runByNativeIssueCol, issueId: null, nativeIssueId: doneIssueId });
    expect(byId.get(runBySnapshotIssueId)).toEqual({ id: runBySnapshotIssueId, issueId: null, nativeIssueId: null });
    expect(byId.get(runBySnapshotTaskId)).toEqual({ id: runBySnapshotTaskId, issueId: null, nativeIssueId: null });
    expect(byId.get(runByUppercaseUnlinked)).toEqual({ id: runByUppercaseUnlinked, issueId: null, nativeIssueId: null });
    expect(byId.get(runByMalformedWithValidTask)).toEqual({ id: runByMalformedWithValidTask, issueId: null, nativeIssueId: null });
    expect(byId.get(runByNull)).toEqual({ id: runByNull, issueId: null, nativeIssueId: null });

    const allRunIds: string[] = [
      runByIssueCol,
      runByNativeIssueCol,
      runBySnapshotIssueId,
      runBySnapshotTaskId,
      runByUppercaseUnlinked,
      runByMalformedWithValidTask,
      runByNull,
    ];
    const expectedMatched = [
      runByIssueCol,
      runByNativeIssueCol,
      runBySnapshotIssueId,
      runBySnapshotTaskId,
    ].sort();

    const recovered = await recoveredProviderRuns(db, companyId, allRunIds, sql`true`);
    expect(recovered.map((row) => row.id).sort()).toEqual(expectedMatched);

    const history = await attentionRunHistoryQuery(db, companyId, sql`true`);
    const matchedHistoryIds = history
      .filter((row) => allRunIds.includes(row.runId))
      .map((row) => row.runId)
      .sort();
    expect(matchedHistoryIds).toEqual(expectedMatched);
  });

  it("textAsUuid parameter lookup on issueRecoveryActions and heartbeatRuns matches canonical lowercase UUIDs only", async () => {
    const issueId = randomUUID();
    const actionId = randomUUID();
    const sourceRunId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Recovery lookup issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 3,
      identifier: "ULT-3",
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "cancelled",
      runtimeMode: "native",
      nativeIssueId: issueId,
    });
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId: issueId,
      kind: "hold",
      cause: "execution_reconciliation_required",
      status: "active",
      fingerprint: `native-workspace:${sourceRunId}`,
      nextAction: "Retry",
      evidence: { runId: sourceRunId },
    });

    const lookupAction = async (candidate: string | null) =>
      db
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, companyId),
            eq(issueRecoveryActions.sourceIssueId, issueId),
            eq(issueRecoveryActions.id, textAsUuid(sql`${candidate}::text`)),
          ),
        );

    const lookupRun = async (candidate: string | null) =>
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            eq(heartbeatRuns.agentId, agentId),
            eq(heartbeatRuns.nativeIssueId, issueId),
            eq(heartbeatRuns.id, textAsUuid(sql`${candidate}::text`)),
          ),
        );

    expect(await lookupAction(actionId)).toEqual([{ id: actionId }]);
    expect(await lookupAction(actionId.toUpperCase())).toEqual([]);
    expect(await lookupAction("not-a-uuid")).toEqual([]);
    expect(await lookupAction(null)).toEqual([]);

    expect(await lookupRun(sourceRunId)).toEqual([{ id: sourceRunId }]);
    expect(await lookupRun(sourceRunId.toUpperCase())).toEqual([]);
    expect(await lookupRun("not-a-uuid")).toEqual([]);
    expect(await lookupRun(null)).toEqual([]);
  });
});
