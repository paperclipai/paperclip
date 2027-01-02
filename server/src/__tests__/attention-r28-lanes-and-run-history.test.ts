import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentRuntimeState,
  agents,
  assets,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueAttachments,
  issueRecoveryActions,
  issueRelations,
  issues,
  issueWorkProducts,
  type Db,
} from "@paperclipai/db";
import type { AttentionItem } from "@paperclipai/shared";
import { attentionService } from "../services/attention.js";
import { blockedWorkCountMap } from "../services/attention-blocked-work-counts.js";
import { type AuthorizationActor } from "../services/authorization.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  blockingIssueMap,
  issueImageMap,
  materializeAndReadQueueAndTriage,
} from "../services/attention-feed-presentation.js";
import {
  attentionRunHistory,
  attentionRunHistoryQuery,
} from "../services/attention-provider-limits.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { loadAttentionSourceLanes } from "../services/attention-source-lanes.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlan,
  explainGenericPlanTree,
} from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("R28 attention presentation, recovery lane, and run-history SQL fast-paths", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("attention-r28-");
    db = createDb(database.connectionString, { maxConnections: 4 });
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "R28 Attention Test Co",
      issuePrefix: "R28",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "R28 Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("attentionRunHistoryQuery bounds top_runs to 100 before recovery/resumed joins and preserves cursor, holdStatus, resumed, and ACL", async () => {
    const allowedIssueId = randomUUID();
    const deniedIssueId = randomUUID();
    const resolvedHoldIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: allowedIssueId,
        companyId,
        title: "Allowed Run History Issue",
        identifier: "R28-1",
        status: "in_progress",
      },
      {
        id: deniedIssueId,
        companyId,
        title: "Denied Run History Issue",
        identifier: "R28-2",
        status: "in_progress",
      },
      {
        id: resolvedHoldIssueId,
        companyId,
        title: "Resolved Hold Issue",
        identifier: "R28-3",
        status: "in_progress",
      },
    ]);

    const baseTime = new Date("2025-01-10T00:00:00.000Z").getTime();
    const olderRunId = randomUUID();
    const newerRunId = randomUUID();
    const deniedRunId = randomUUID();
    const resolvedHoldRunId = randomUUID();
    const resumedLaterRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: olderRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        issueId: allowedIssueId,
        createdAt: new Date(baseTime + 1_000),
      },
      {
        id: newerRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "timed_out",
        errorCode: "provider_limit_wait",
        issueId: allowedIssueId,
        createdAt: new Date(baseTime + 2_000),
      },
      {
        id: resumedLaterRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        issueId: allowedIssueId,
        createdAt: new Date(baseTime + 3_000),
      },
      {
        id: deniedRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        issueId: deniedIssueId,
        createdAt: new Date(baseTime + 4_000),
      },
      {
        id: resolvedHoldRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        errorCode: "native_provider_usage_limit",
        issueId: resolvedHoldIssueId,
        createdAt: new Date(baseTime + 5_000),
      },
    ]);

    await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: resolvedHoldIssueId,
        kind: "execution_recovery",
        status: "cancelled",
        ownerType: "board",
        cause: "native_provider_usage_limit",
        fingerprint: `hold-cancelled:${resolvedHoldRunId}`,
        nextAction: "Cancelled earlier hold",
        evidence: { runId: resolvedHoldRunId },
      },
      {
        companyId,
        sourceIssueId: resolvedHoldIssueId,
        kind: "execution_recovery",
        status: "resolved",
        ownerType: "board",
        cause: "native_provider_usage_limit",
        fingerprint: `hold:${resolvedHoldRunId}`,
        nextAction: "Resolved hold",
        evidence: { runId: resolvedHoldRunId },
      },
    ]);

    const readCondition = sql`${issues.id} <> ${deniedIssueId}::uuid`;
    const query = attentionRunHistoryQuery(db, companyId, readCondition);
    const compiledSql = query.toSQL().sql.toLowerCase();

    // Structural fast-path check: top_runs CTE with LIMIT 100 before recovery/resumed evaluation
    expect(compiledSql).toContain('with "top_runs" as');
    expect(compiledSql).toMatch(/with "top_runs" as \([\s\S]*limit \$?\d+[\s\S]*\) select/);

    const page1 = await attentionRunHistory(db, companyId, readCondition);
    expect(page1.map((r) => r.runId)).toEqual([resolvedHoldRunId, newerRunId, olderRunId]);
    expect(page1[0]).toMatchObject({
      runId: resolvedHoldRunId,
      reason: "Provider usage limit",
      outcome: "Recovery resolved",
    });
    expect(page1[1]).toMatchObject({
      runId: newerRunId,
      reason: "Provider usage limit",
      outcome: "Work resumed",
    });
    expect(page1[2]).toMatchObject({
      runId: olderRunId,
      reason: "Failed run",
      outcome: "Work resumed",
    });

    const cursor = { at: page1[0]!.recordedAt, id: page1[0]!.runId };
    const page2 = await attentionRunHistory(db, companyId, readCondition, cursor);
    expect(page2.map((r) => r.runId)).toEqual([newerRunId, olderRunId]);

    const plan = JSON.stringify(await db.execute(sql`explain (format json) ${query}`));
    expect(plan).toContain('"Node Type":"Limit"');
  });

  it("issueImageMap caps attachments per issue to <= 3 in SQL while preserving (createdAt, id) order", async () => {
    const issueA = randomUUID();
    const issueB = randomUUID();
    await db.insert(issues).values([
      { id: issueA, companyId, title: "Images A", identifier: "R28-10", status: "todo" },
      { id: issueB, companyId, title: "Images B", identifier: "R28-11", status: "todo" },
    ]);

    const baseTime = new Date("2025-01-11T00:00:00.000Z").getTime();
    const assetIdsA = Array.from({ length: 5 }, () => randomUUID());
    const nonImageAssetId = randomUUID();
    const assetIdB = randomUUID();

    await db.insert(assets).values([
      ...assetIdsA.map((id, idx) => ({
        id,
        companyId,
        provider: "local_disk",
        objectKey: `r28/a-${idx}.png`,
        contentType: "image/png",
        byteSize: 100,
        sha256: `sha-a-${idx}-${id}`,
        originalFilename: `img-${idx}.png`,
      })),
      {
        id: nonImageAssetId,
        companyId,
        provider: "local_disk",
        objectKey: "r28/doc.pdf",
        contentType: "application/pdf",
        byteSize: 100,
        sha256: `sha-pdf-${nonImageAssetId}`,
        originalFilename: "doc.pdf",
      },
      {
        id: assetIdB,
        companyId,
        provider: "local_disk",
        objectKey: "r28/b-0.png",
        contentType: "image/jpeg",
        byteSize: 100,
        sha256: `sha-b-${assetIdB}`,
        originalFilename: "b.jpg",
      },
    ]);

    await db.insert(issueAttachments).values([
      {
        companyId,
        issueId: issueA,
        assetId: nonImageAssetId,
        createdAt: new Date(baseTime),
      },
      ...assetIdsA.map((assetId, idx) => ({
        companyId,
        issueId: issueA,
        assetId,
        createdAt: new Date(baseTime + (idx + 1) * 1_000),
      })),
      {
        companyId,
        issueId: issueB,
        assetId: assetIdB,
        createdAt: new Date(baseTime + 1_000),
      },
    ]);

    const { result, queries } = await captureClientQueries(db, () =>
      issueImageMap(db, companyId, [issueA, issueB]),
    );

    expect(queries.some((q) => q.query.toLowerCase().includes("row_number() over"))).toBe(true);
    expect(result.get(issueA)).toEqual([
      { assetId: assetIdsA[0], alt: "img-0.png" },
      { assetId: assetIdsA[1], alt: "img-1.png" },
      { assetId: assetIdsA[2], alt: "img-2.png" },
    ]);
    expect(result.get(issueB)).toEqual([{ assetId: assetIdB, alt: "b.jpg" }]);
  });

  it("blockingIssueMap uses DISTINCT ON to return the earliest readable blocker per blocked issue", async () => {
    const blockedId = randomUUID();
    const blockerHiddenId = randomUUID();
    const blockerFirstId = randomUUID();
    const blockerSecondId = randomUUID();

    await db.insert(issues).values([
      { id: blockedId, companyId, title: "Blocked Task", identifier: "R28-20", status: "blocked" },
      {
        id: blockerHiddenId,
        companyId,
        title: "Hidden Blocker",
        identifier: "R28-21",
        status: "in_progress",
        hiddenAt: new Date("2025-01-12T00:00:00.000Z"),
      },
      { id: blockerFirstId, companyId, title: "First Visible Blocker", identifier: "R28-22", status: "in_progress" },
      { id: blockerSecondId, companyId, title: "Second Visible Blocker", identifier: "R28-23", status: "in_progress" },
    ]);

    const baseTime = new Date("2025-01-12T00:00:00.000Z").getTime();
    await db.insert(issueRelations).values([
      {
        companyId,
        issueId: blockerHiddenId,
        relatedIssueId: blockedId,
        type: "blocks",
        createdAt: new Date(baseTime + 1_000),
      },
      {
        companyId,
        issueId: blockerFirstId,
        relatedIssueId: blockedId,
        type: "blocks",
        createdAt: new Date(baseTime + 2_000),
      },
      {
        companyId,
        issueId: blockerSecondId,
        relatedIssueId: blockedId,
        type: "blocks",
        createdAt: new Date(baseTime + 3_000),
      },
    ]);

    const { result, queries } = await captureClientQueries(db, () =>
      blockingIssueMap(db, companyId, [blockedId]),
    );

    expect(queries.some((q) => q.query.toLowerCase().includes("select distinct on"))).toBe(true);
    expect(result.get(blockedId)).toEqual({
      id: blockerFirstId,
      identifier: "R28-22",
      title: "First Visible Blocker",
    });
  });

  it("loadRecoveryLane skips ORDER BY and nextAction detoast in summaryOnly while preserving provider-limit and dismissed nextAction parity", async () => {
    const issueNormal = randomUUID();
    const issueLimit = randomUUID();
    const issueDismissed = randomUUID();

    await db.insert(issues).values([
      { id: issueNormal, companyId, title: "Normal Recovery", identifier: "R28-30", status: "in_progress" },
      { id: issueLimit, companyId, title: "Limit Recovery", identifier: "R28-31", status: "in_progress" },
      { id: issueDismissed, companyId, title: "Dismissed Recovery", identifier: "R28-32", status: "in_progress" },
    ]);

    const [normalRow, limitRow, dismissedRow] = await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: issueNormal,
        kind: "execution_recovery",
        status: "active",
        ownerType: "board",
        cause: "runtime_error",
        fingerprint: "r28-normal",
        nextAction: "Long human recovery instructions that should not be detoasted in summaryOnly",
        evidence: { detail: "normal" },
      },
      {
        companyId,
        sourceIssueId: issueLimit,
        kind: "execution_recovery",
        status: "active",
        ownerType: "board",
        cause: "native_provider_usage_limit",
        fingerprint: "r28-limit",
        nextAction: "Paperclip will retry this task automatically after quota resets.",
        evidence: { providerLimitResetAt: "2099-01-01T00:00:00.000Z" },
      },
      {
        companyId,
        sourceIssueId: issueDismissed,
        kind: "execution_recovery",
        status: "active",
        ownerType: "board",
        cause: "runtime_error",
        fingerprint: "r28-dismissed",
        nextAction: "Dismissed recovery next action must stay intact for fingerprint check",
        evidence: { detail: "dismissed" },
      },
    ]).returning();

    const baseOpts = {
      readDb: db,
      companyId,
      readCondition: sql<boolean>`true`,
      timing: createAttentionReadTiming(),
      includeQueues: false,
      includeApprovals: false,
      includeAllSources: true,
      includeJoins: false,
      openDecisionLimit: 10,
    };

    const { result: summaryNoDismissals, queries: summaryQueries } = await captureClientQueries(db, () =>
      loadAttentionSourceLanes({
        ...baseOpts,
        summaryOnly: true,
        dismissals: new Map(),
      }),
    );

    const recoveryQuery = summaryQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(recoveryQuery).toBeDefined();
    expect(recoveryQuery!.query.toLowerCase()).not.toContain("order by");

    const byIdNoDismiss = new Map(summaryNoDismissals.pre.recoveryRows.map((r) => [r.id, r]));
    expect(byIdNoDismiss.get(normalRow!.id)?.nextAction).toBe("");
    expect(byIdNoDismiss.get(limitRow!.id)?.nextAction).toBe(
      "Paperclip will retry this task automatically after quota resets.",
    );

    // When a non-provider-limit recovery is dismissed, its nextAction is preserved for fingerprint comparison
    const dismissedKey = `attention:recovery:execution_recovery:${issueDismissed}:runtime_error:r28-dismissed`;
    const summaryWithDismissal = await loadAttentionSourceLanes({
      ...baseOpts,
      summaryOnly: true,
      dismissals: new Map([[dismissedKey, { kind: "archive" }]]),
    });
    const byIdWithDismiss = new Map(summaryWithDismissal.pre.recoveryRows.map((r) => [r.id, r]));
    expect(byIdWithDismiss.get(normalRow!.id)?.nextAction).toBe("");
    expect(byIdWithDismiss.get(dismissedRow!.id)?.nextAction).toBe(
      "Dismissed recovery next action must stay intact for fingerprint check",
    );

    // Full mode keeps nextAction and ORDER BY
    const { result: fullResult, queries: fullQueries } = await captureClientQueries(db, () =>
      loadAttentionSourceLanes({
        ...baseOpts,
        summaryOnly: false,
        dismissals: new Map(),
      }),
    );
    const fullRecoveryQuery = fullQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(fullRecoveryQuery!.query.toLowerCase()).toContain("order by");
    const byIdFull = new Map(fullResult.pre.recoveryRows.map((r) => [r.id, r]));
    expect(byIdFull.get(normalRow!.id)?.nextAction).toBe(
      "Long human recovery instructions that should not be detoasted in summaryOnly",
    );
  });

  it("materializeAndReadQueueAndTriage preserves PR seed lookup across multiple work-product chunks", async () => {
    const firstChunkIssueId = randomUUID();
    const secondChunkIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: firstChunkIssueId,
        companyId,
        title: "PR Seeded Issue Chunk 1",
        identifier: "R28-40",
        status: "in_review",
      },
      {
        id: secondChunkIssueId,
        companyId,
        title: "PR Seeded Issue Chunk 2",
        identifier: "R28-41",
        status: "in_review",
      },
    ]);
    await db.insert(issueWorkProducts).values([
      {
        companyId,
        issueId: firstChunkIssueId,
        type: "pull_request",
        provider: "github",
        externalId: `pr-${firstChunkIssueId}`,
        title: "Test PR 1",
        status: "open",
        url: "https://example.com/pr/1",
      },
      {
        companyId,
        issueId: secondChunkIssueId,
        type: "pull_request",
        provider: "github",
        externalId: `pr-${secondChunkIssueId}`,
        title: "Test PR 2",
        status: "open",
        url: "https://example.com/pr/2",
      },
    ]);

    const makeReviewItem = (issueId: string, identifier: string): AttentionItem => ({
      id: `issue_review:${issueId}`,
      companyId,
      sourceKind: "issue_review",
      dedupKey: `issue_review:${issueId}`,
      dismissalKey: `attention:issue_review:${issueId}`,
      subject: {
        kind: "issue",
        id: issueId,
        companyId,
        title: `Issue ${identifier}`,
        identifier,
        status: "in_review",
        href: null,
        metadata: {},
      },
      relatedIssue: null,
      audience: { kind: "company", userId: null },
      severity: "medium",
      whyNow: "Review requested",
      decisionVerbs: [],
      inlineResolvable: false,
      entryRule: "review",
      exitRule: "approved",
      activityAt: "2025-01-12T00:00:00.000Z",
      createdAt: "2025-01-12T00:00:00.000Z",
      updatedAt: "2025-01-12T00:00:00.000Z",
      stale: false,
      detail: { kind: "generic", summary: "", lines: [] },
    } as unknown as AttentionItem);

    // Exceed WORK_PRODUCT_ISSUE_CHUNK_SIZE (1,000) so at least 2 chunks run concurrently
    const items: AttentionItem[] = [
      makeReviewItem(firstChunkIssueId, "R28-40"),
      ...Array.from({ length: 1_003 }, (_, idx) => makeReviewItem(randomUUID(), `R28-PAD-${idx}`)),
      makeReviewItem(secondChunkIssueId, "R28-41"),
    ];

    const { result: res, queries } = await captureClientQueries(db, () =>
      materializeAndReadQueueAndTriage(db, db, companyId, items),
    );
    const workProductQueries = queries.filter((q) => q.query.includes('"issue_work_products"'));
    expect(workProductQueries.length).toBeGreaterThanOrEqual(2);
    expect(res.queueRows.some((row) => row.key === "prs" && row.sourceId === firstChunkIssueId)).toBe(true);
    expect(res.queueRows.some((row) => row.key === "prs" && row.sourceId === secondChunkIssueId)).toBe(true);
  });

  it("attentionRunHistoryQuery uses index-ordered top-100 without Sort or context_snapshot TOAST reads under generic plans", async () => {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Native History Toast Issue",
      identifier: "R28-50",
      status: "in_progress",
    });

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const baseTime = new Date("2025-02-10T00:00:00.000Z").getTime();
    const historyRuns = Array.from({ length: 120 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      agentId,
      nativeIssueId: issueId,
      status: idx % 5 === 0 ? "cancelled" : "failed",
      errorCode: idx % 5 === 0 ? "provider_limit_wait" : "adapter_failed",
      contextSnapshot: idx >= 80 ? { blob: incompressibleBlob } : {},
      createdAt: new Date(baseTime + idx * 1_000),
      updatedAt: new Date(baseTime + idx * 1_000),
    }));
    const toastedRunIds = historyRuns.slice(80).map((r) => r.id);
    await db.insert(heartbeatRuns).values([
      ...historyRuns,
      ...Array.from({ length: 400 }, (_, idx) => ({
        id: randomUUID(),
        companyId,
        agentId,
        nativeIssueId: issueId,
        status: "succeeded",
        createdAt: new Date(baseTime - (idx + 1) * 1_000),
        updatedAt: new Date(baseTime - (idx + 1) * 1_000),
      })),
    ]);
    await db.$client.unsafe("ANALYZE heartbeat_runs");
    await db.$client.unsafe("ANALYZE issues");

    const query = attentionRunHistoryQuery(db, companyId, sql`true`);
    const compiled = query.toSQL();
    expect(compiled.sql.toLowerCase()).toContain("limit 100");
    expect(compiled.sql.toLowerCase()).toContain("lateral (");

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const planNodes = await explainGenericPlan(planDb, { query: compiled.sql, params: compiled.params }, { disableSeqScan: true });
      expect(planNodes.map((n) => ({ type: n.type, index: n.index, sortKey: n.sortKey }))).toContainEqual(
        expect.objectContaining({ index: "heartbeat_runs_attention_history_idx" }),
      );
      expect(planNodes.filter((n) => (n.type === "Sort" || n.type === "Incremental Sort") && n.sortKey?.some((k) => k.includes("heartbeat_runs.created_at")))).toEqual([]);
    } finally {
      await planDb.$client.end();
    }

    const measureBuffers = async (queryText: string, params: unknown[]) => {
      const explainRows = (await db.$client.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
        params as never[],
      )) as Array<{ "QUERY PLAN": Array<{ Plan: { "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number } }> }>;
      const rootPlan = explainRows[0]!["QUERY PLAN"][0]!.Plan;
      return (rootPlan["Shared Hit Blocks"] ?? 0) + (rootPlan["Shared Read Blocks"] ?? 0);
    };

    const totalBuffers = await measureBuffers(compiled.sql, compiled.params);
    const detoastBuffers = await measureBuffers(
      `SELECT count(context_snapshot ->> 'taskId') FROM heartbeat_runs WHERE id = ANY($1::uuid[])`,
      [toastedRunIds],
    );
    expect(totalBuffers).toBeLessThan(600);
    expect(detoastBuffers - totalBuffers).toBeGreaterThanOrEqual(300);

    const rows = await attentionRunHistory(db, companyId, sql`true`);
    expect(rows.length).toBe(100);
    const returnedIds = new Set(rows.map((r) => r.runId));
    for (const id of toastedRunIds) expect(returnedIds.has(id)).toBe(true);
  });

  it("loadFailedRunLane skips newer-run probes for exhausted runs already suppressed by active provider holdRuns", async () => {
    // Use an isolated company: earlier tests in this file leave failed runs in
    // the shared fixture, and those unkeyed rows legitimately trigger the
    // lateral newer-run probe this test asserts stays idle.
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "R28 Hold Test Co",
      issuePrefix: "R28H",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "R28 Hold Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
    const holdIssueId = randomUUID();
    const holdRunId = randomUUID();
    const at = new Date("2025-02-15T00:00:00.000Z");
    await db.insert(issues).values({
      id: holdIssueId,
      companyId,
      title: "Provider Hold Issue",
      identifier: "R28-60",
      status: "in_progress",
    });
    await db.insert(heartbeatRuns).values({
      id: holdRunId,
      companyId,
      agentId,
      nativeIssueId: holdIssueId,
      status: "failed",
      errorCode: "native_provider_usage_limit",
      createdAt: at,
      updatedAt: at,
      finishedAt: at,
    });
    await db.insert(heartbeatRunEvents).values({
      companyId,
      agentId,
      runId: holdRunId,
      seq: 1,
      eventType: "lifecycle",
      message: "Bounded retry exhausted after 4 scheduled attempts",
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: holdIssueId,
      kind: "execution_recovery",
      status: "active",
      ownerType: "board",
      cause: "native_provider_usage_limit",
      fingerprint: `hold-skip:${holdRunId}`,
      nextAction: "Paperclip will retry this task automatically after quota resets.",
      evidence: { runId: holdRunId, providerLimitResetAt: "2099-01-01T00:00:00.000Z" },
    });

    const { result, queries } = await captureClientQueries(db, () =>
      loadAttentionSourceLanes({
        readDb: db,
        companyId,
        readCondition: sql<boolean>`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: true,
        includeQueues: false,
        includeApprovals: false,
        includeAllSources: true,
        includeJoins: false,
        openDecisionLimit: 10,
      }),
    );
    expect(result.survivingFailedRows.some((r) => r.id === holdRunId)).toBe(false);
    // Exclude the `WITH RECURSIVE` blocker-graph and `_shared_active_wakes` liveness queries, which also use `cross join lateral`.
    expect(
      queries.some(
        (q) =>
          q.query.includes("cross join lateral") &&
          !q.query.toLowerCase().includes("with recursive") &&
          !q.query.includes("_shared_active_wakes"),
      ),
    ).toBe(false);
  });

  it("queries agents once per authenticated attention feed read and collapses multi-hop blockedWorkCountMap traversal into 1 metered SQL statement", async () => {
    const isolatedCompanyId = randomUUID();
    const workerId = randomUUID();
    const erroredAgentId = randomUUID();
    const privateAgentId = randomUUID();
    const viewerUserId = `viewer-${randomUUID()}`;
    const otherOwnerId = `other-${randomUUID()}`;

    await db.insert(companies).values({ id: isolatedCompanyId, name: "AGB Co", issuePrefix: "AGB" });
    await db.insert(companyMemberships).values([
      { companyId: isolatedCompanyId, principalType: "user", principalId: viewerUserId, status: "active", membershipRole: "member" },
      { companyId: isolatedCompanyId, principalType: "user", principalId: otherOwnerId, status: "active", membershipRole: "owner" },
    ]);
    await db.insert(agents).values([
      { id: workerId, companyId: isolatedCompanyId, name: "Public Worker", role: "engineer", status: "idle", adapterType: "process" },
      { id: erroredAgentId, companyId: isolatedCompanyId, name: "Errored Bot", role: "engineer", status: "error", errorReason: "adapter_crash", adapterType: "process" },
      {
        id: privateAgentId, companyId: isolatedCompanyId, name: "Private Bot", role: "engineer",
        status: "error", errorReason: "private_crash", visibility: "private",
        privacyOwnerUserId: otherOwnerId, createdByUserId: otherOwnerId, adapterType: "process",
      },
    ]);
    await db.insert(agentRuntimeState).values({
      agentId: erroredAgentId, companyId: isolatedCompanyId, adapterType: "process",
      sessionId: "sess-1", stateJson: {}, lastError: "Process exited with code 137",
    });

    const mkIssue = async (identifier: string, status: string, extra: Partial<typeof issues.$inferInsert> = {}) => {
      const id = randomUUID();
      await db.insert(issues).values({ id, companyId: isolatedCompanyId, identifier, title: identifier, status, ...extra });
      return id;
    };
    const failedIssueId = await mkIssue("AGB-FAIL-1", "in_progress", { assigneeUserId: viewerUserId });
    const publicFailedRunId = randomUUID();
    const privateFailedRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: publicFailedRunId, companyId: isolatedCompanyId, agentId: workerId, scopeKind: "issue", issueId: failedIssueId, status: "failed", error: "Public failed", errorCode: "adapter_failed" },
      { id: privateFailedRunId, companyId: isolatedCompanyId, agentId: privateAgentId, scopeKind: "issue", issueId: failedIssueId, status: "failed", error: "Private failed", errorCode: "adapter_failed" },
    ]);
    await db.insert(heartbeatRunEvents).values([
      { companyId: isolatedCompanyId, agentId: workerId, runId: publicFailedRunId, seq: 1, eventType: "lifecycle", message: "Bounded retry exhausted after 4 scheduled attempts" },
      { companyId: isolatedCompanyId, agentId: privateAgentId, runId: privateFailedRunId, seq: 1, eventType: "lifecycle", message: "Bounded retry exhausted after 4 scheduled attempts" },
    ]);

    const r1 = await mkIssue("AGB-R1", "blocked", { assigneeUserId: viewerUserId });
    const r2 = await mkIssue("AGB-R2", "blocked", { assigneeUserId: viewerUserId });
    const d1 = await mkIssue("AGB-D1", "blocked");
    const d2 = await mkIssue("AGB-D2", "blocked");
    const d3 = await mkIssue("AGB-D3", "todo");
    const c4 = await mkIssue("AGB-C4", "in_progress", { parentId: d3 });
    await mkIssue("AGB-C5", "todo", { parentId: c4 });
    const doneDep = await mkIssue("AGB-DONE", "done");
    const hiddenDep = await mkIssue("AGB-HID", "todo", { hiddenAt: new Date() });

    await db.insert(issueRelations).values([
      { companyId: isolatedCompanyId, issueId: r1, relatedIssueId: d1, type: "blocks" },
      { companyId: isolatedCompanyId, issueId: d1, relatedIssueId: d2, type: "blocks" },
      { companyId: isolatedCompanyId, issueId: d2, relatedIssueId: d3, type: "blocks" },
      { companyId: isolatedCompanyId, issueId: d3, relatedIssueId: d2, type: "blocks" },
      { companyId: isolatedCompanyId, issueId: r2, relatedIssueId: d2, type: "blocks" },
      { companyId: isolatedCompanyId, issueId: r1, relatedIssueId: doneDep, type: "blocks" },
      { companyId: isolatedCompanyId, issueId: d1, relatedIssueId: hiddenDep, type: "blocks" },
    ]);

    const viewerActor: AuthorizationActor = {
      type: "board", userId: viewerUserId, source: "cloud_tenant", companyIds: [isolatedCompanyId], isInstanceAdmin: false,
    };

    const singleConnDb = createDb(database.connectionString, { maxConnections: 1 });
    const meter = meterDatabaseStatements(singleConnDb, database.connectionString);
    try {
      await singleConnDb.$client.unsafe("ANALYZE issues, issue_relations, agents, heartbeat_runs");

      // Meter blockedWorkCountMap directly: 5-hop DAG + children + cycle executes 1 statement / 1 wait (vs 9 pre-fix).
      const walkMeterBefore = meter.read();
      const { result: directCounts, queries: walkQueries } = await captureClientQueries(singleConnDb, () =>
        blockedWorkCountMap(singleConnDb as unknown as Db, isolatedCompanyId, [r1, r2]),
      );
      const walkMeterAfter = meter.read();
      expect(walkMeterAfter.statements - walkMeterBefore.statements).toBe(1);
      expect(walkMeterAfter.waits - walkMeterBefore.waits).toBe(1);
      expect(directCounts.get(r1)).toBe(5);
      expect(directCounts.get(r2)).toBe(4);
      expect(walkQueries).toHaveLength(1);

      // Capped fallback path (`walkRowCapOverride: 2`) must return identical per-root counts.
      const fallbackCounts = await blockedWorkCountMap(singleConnDb as unknown as Db, isolatedCompanyId, [r1, r2], {
        walkRowCapOverride: 2,
      });
      expect(fallbackCounts).toEqual(directCounts);

      const genericWalkTree = await explainGenericPlanTree(singleConnDb, walkQueries[0]!);
      const genericWalkBuffers = Number(genericWalkTree["Shared Hit Blocks"] ?? 0) + Number(genericWalkTree["Shared Read Blocks"] ?? 0);
      expect(genericWalkBuffers).toBeLessThan(200);

      // Meter full authenticated feed read across root + transaction clients.
      const svc = attentionService(singleConnDb as unknown as Db);
      const feedMeterBefore = meter.read();
      const { result: feed, queries: feedQueries } = await captureClientQueries(singleConnDb, () =>
        svc.list(isolatedCompanyId, { userId: viewerUserId, actor: viewerActor, view: "all" }),
      );
      const feedMeterAfter = meter.read();
      const feedStatements = feedMeterAfter.statements - feedMeterBefore.statements;
      expect(feedStatements).toBeGreaterThan(0);
      expect(feedStatements).toBeLessThanOrEqual(45);

      const errorCards = feed.items.filter((item) => item.sourceKind === "agent_error_alert");
      expect(errorCards.map((item) => item.subject.id)).toEqual([erroredAgentId]);
      expect(errorCards[0]?.detail).toMatchObject({ kind: "agent_error", failureReasonExcerpt: "adapter_crash" });

      const failedCards = feed.items.filter((item) => item.sourceKind === "failed_run");
      expect(failedCards.map((item) => item.subject.id)).toEqual([publicFailedRunId]);

      const r1Card = feed.items.find((item) => item.sourceKind === "blocker_attention" && item.subject.id === r1);
      const r2Card = feed.items.find((item) => item.sourceKind === "blocker_attention" && item.subject.id === r2);
      expect(r1Card?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 5 });
      expect(r2Card?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 4 });

      const standaloneAgentsQueries = feedQueries.filter(
        (q) => /\bfrom "agents"(?:\s|$)/i.test(q.query) && !/\bheartbeat_runs\b/i.test(q.query),
      );
      expect(standaloneAgentsQueries).toHaveLength(1);
    } finally {
      meter.uninstall();
      await singleConnDb.$client.end({ timeout: 1 });
    }
  });
});
