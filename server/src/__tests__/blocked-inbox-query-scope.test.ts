import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  applyPendingMigrations,
  issueComments,
  issueLabels,
  issueReadStates,
  issueRelations,
  issues,
  labels,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE,
  BLOCKER_ATTENTION_MAX_NODES,
  issueService,
  resolveBlockedInboxBlockerAttention,
} from "../services/issues.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKER_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type RecordedQuery = { query: string; params: unknown[] };

describeEmbeddedPostgres("blocked inbox query scope and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-inbox-scope-");
    db = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 6 });
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueReadStates);
    await db.delete(issueLabels);
    await db.delete(labels);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  function createRecordingService() {
    const queries: RecordedQuery[] = [];
    const recordedDb = drizzle(db.$client, {
      schema: db._.fullSchema,
      logger: {
        logQuery: (query, params) => {
          queries.push({ query, params });
        },
      },
    }) as unknown as Db;
    return { queries, svc: issueService(recordedDb) };
  }

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Blocked Inbox Perf Co",
      issuePrefix: "BIP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
    return { companyId, agentId };
  }

  it("omits canonical last-activity ORDER BY subqueries, avoids graph SELECT description, and scopes enrichment to matched blocked rows", async () => {
    const { companyId, agentId } = await seedCompany();
    const labelId = randomUUID();
    await db.insert(labels).values({
      id: labelId,
      companyId,
      name: "triage",
      color: "#ff0000",
    });

    const unblockedIds = [randomUUID(), randomUUID(), randomUUID()];
    const blockerId = randomUUID();
    const blockedParentId = randomUUID();
    const parkedBlockerId = randomUUID();
    const parkedParentId = randomUUID();
    const now = new Date("2026-04-01T12:00:00.000Z");

    await db.insert(issues).values([
      ...unblockedIds.map((id, idx) => ({
        id,
        companyId,
        issueNumber: idx + 1,
        identifier: `BIP-${idx + 1}`,
        title: `Healthy task ${idx + 1}`,
        description: `Large healthy description ${idx + 1}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        createdAt: now,
        updatedAt: now,
      })),
      {
        id: blockerId,
        companyId,
        issueNumber: 10,
        identifier: "BIP-10",
        title: "Unassigned blocker leaf",
        description: "Blocker description",
        status: "todo",
        priority: "high",
        assigneeAgentId: null,
        createdAt: now,
        updatedAt: new Date("2026-04-01T10:00:00.000Z"),
      },
      {
        id: blockedParentId,
        companyId,
        issueNumber: 11,
        identifier: "BIP-11",
        title: "Blocked parent task",
        description: "Waiting on BIP-10",
        status: "blocked",
        priority: "high",
        assigneeAgentId: agentId,
        createdAt: now,
        updatedAt: new Date("2026-04-01T11:00:00.000Z"),
      },
      {
        id: parkedBlockerId,
        companyId,
        issueNumber: 12,
        identifier: "BIP-12",
        title: "Parked blocker leaf",
        description: "Parked in backlog",
        status: "backlog",
        priority: "medium",
        assigneeAgentId: agentId,
        createdAt: now,
        updatedAt: new Date("2026-04-01T11:30:00.000Z"),
      },
      {
        id: parkedParentId,
        companyId,
        issueNumber: 13,
        identifier: "BIP-13",
        title: "Blocked by parked work",
        description: "Waiting on BIP-12",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        createdAt: now,
        updatedAt: new Date("2026-04-01T11:35:00.000Z"),
      },
    ]);

    await db.insert(issueRelations).values([
      {
        companyId,
        issueId: blockerId,
        relatedIssueId: blockedParentId,
        type: "blocks",
      },
      {
        companyId,
        issueId: parkedBlockerId,
        relatedIssueId: parkedParentId,
        type: "blocks",
      },
    ]);
    await db.insert(issueLabels).values([
      { companyId, issueId: unblockedIds[0]!, labelId },
      { companyId, issueId: blockedParentId, labelId },
    ]);
    await db.insert(issueComments).values([
      {
        id: randomUUID(),
        companyId,
        issueId: unblockedIds[0]!,
        body: "Healthy comment",
        authorAgentId: agentId,
        createdAt: new Date("2026-04-01T12:05:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        issueId: blockedParentId,
        body: "NeedleCommentForBlockedSearch",
        authorAgentId: agentId,
        createdAt: new Date("2026-04-01T12:10:00.000Z"),
      },
    ]);

    const { queries, svc } = createRecordingService();
    const listed = await svc.list(companyId, {
      attention: "blocked",
      readStateForUserId: "user-1",
      includeLiveDescendantSummary: true,
      offset: 0,
      limit: 10,
    });

    expect(listed.map((row) => row.id)).toEqual([blockedParentId, parkedParentId]);
    expect(listed[0]?.labels.map((l) => l.id)).toEqual([labelId]);
    expect((listed[0] as { lastActivityAt?: Date })?.lastActivityAt).toEqual(new Date("2026-04-01T12:10:00.000Z"));
    expect((listed[0] as any)?.blockedInboxAttention?.reason).toBe("blocked_by_unassigned_issue");
    expect((listed[1] as any)?.blockedInboxAttention?.reason).toBe("blocked_by_assigned_backlog_issue");

    // 1. Candidate query must NOT order by correlated issue_comments/activity_log subqueries.
    const candidateIssueQueries = queries.filter(
      (entry) =>
        entry.query.includes('from "issues"') &&
        entry.query.toLowerCase().includes("order by"),
    );
    expect(candidateIssueQueries.length).toBeGreaterThan(0);
    for (const entry of candidateIssueQueries) {
      const orderByClause = entry.query.toLowerCase().split("order by").at(-1) ?? "";
      expect(orderByClause).not.toContain("issue_comments");
      expect(orderByClause).not.toContain("activity_log");
    }

    // 2. Graph scan inside listIssueBlockedInboxAttentionMap must not pull "description" (TOAST).
    const graphScanQueries = queries.filter(
      (entry) =>
        entry.query.includes('from "issues"') &&
        entry.query.includes('"issues"."status" <>'),
    );
    expect(graphScanQueries.length).toBe(1);
    expect(graphScanQueries[0]!.query).not.toContain('"description"');

    // 3. Enrichment queries must NEVER include unblocked issue IDs in their bound parameters.
    const enrichmentQueries = queries.filter(
      (entry) =>
        !entry.query.includes('from "issues"') &&
        !JSON.stringify(entry.params).includes("issue.successful_run_handoff_required") &&
        (entry.query.includes('from "issue_labels"') ||
          entry.query.includes('from "issue_read_states"') ||
          entry.query.includes('from "issue_comments"') ||
          entry.query.includes('from "activity_log"')),
    );
    expect(enrichmentQueries.length).toBeGreaterThan(0);
    for (const entry of enrichmentQueries) {
      const serializedParams = JSON.stringify(entry.params);
      for (const unblockedId of unblockedIds) {
        expect(serializedParams).not.toContain(unblockedId);
      }
    }

    // 4. Verify pagination (offset/limit) and comment search parity.
    const page2 = await svc.list(companyId, {
      attention: "blocked",
      offset: 1,
      limit: 1,
    });
    expect(page2.map((row) => row.id)).toEqual([parkedParentId]);

    const searched = await svc.list(companyId, {
      attention: "blocked",
      q: "NeedleCommentForBlockedSearch",
    });
    expect(searched.map((row) => row.id)).toEqual([blockedParentId]);
    expect(
      await svc.count(companyId, {
        attention: "blocked",
        q: "NeedleCommentForBlockedSearch",
      }),
    ).toBe(searched.length);
    expect(await svc.count(companyId, { attention: "blocked" })).toBe(listed.length);
  });

  it("skips all enrichment queries when 0 issues match blocked-inbox attention", async () => {
    const { companyId, agentId } = await seedCompany();
    const now = new Date("2026-04-01T12:00:00.000Z");

    await db.insert(issues).values([
      {
        id: randomUUID(),
        companyId,
        issueNumber: 1,
        identifier: "BIP-1",
        title: "Healthy task 1",
        description: "Normal task",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        companyId,
        issueNumber: 2,
        identifier: "BIP-2",
        title: "Healthy task 2",
        description: "Normal task 2",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const { queries, svc } = createRecordingService();
    const listed = await svc.list(companyId, {
      attention: "blocked",
      readStateForUserId: "user-1",
      includeLiveDescendantSummary: true,
    });

    expect(listed).toEqual([]);

    const skippedEnrichmentTables = [
      'from "issue_labels"',
      'from "issue_read_states"',
      'from "issue_comments"',
    ];
    for (const table of skippedEnrichmentTables) {
      expect(
        queries.some(
          (entry) => !entry.query.includes('from "issues"') && entry.query.includes(table),
        ),
      ).toBe(false);
    }
  });

  it("chunks > BLOCKER_ATTENTION_MAX_NODES roots to leave descendant headroom and retries deferred roots individually", async () => {
    const totalRoots = BLOCKER_ATTENTION_MAX_NODES + 1;
    const blockedRows = Array.from({ length: totalRoots }, (_, idx) => ({
      id: `blocked-${idx}`,
      companyId: "company-1",
      status: "blocked",
    }));

    const batchSizes: number[] = [];
    const deferredId = "blocked-0";
    const attention = await resolveBlockedInboxBlockerAttention(blockedRows, async (rows) => {
      expect(rows.length).toBeLessThanOrEqual(BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE);
      batchSizes.push(rows.length);
      const isDeferredInChunk = rows.length > 1 && rows.some((row) => row.id === deferredId);
      return {
        attention: new Map(
          rows.map((row) => [
            row.id,
            isDeferredInChunk && row.id === deferredId
              ? {
                  state: "needs_attention" as const,
                  reason: null,
                  unresolvedBlockerCount: 0,
                  coveredBlockerCount: 0,
                  stalledBlockerCount: 0,
                  attentionBlockerCount: 1,
                  pendingFinalizeBlockerIssueIds: [],
                  sampleBlockerIdentifier: null,
                  sampleStalledBlockerIdentifier: null,
                  blockingTreeLive: false,
                }
              : {
                  state: "covered" as const,
                  reason: null,
                  unresolvedBlockerCount: 1,
                  coveredBlockerCount: 1,
                  stalledBlockerCount: 0,
                  attentionBlockerCount: 0,
                  pendingFinalizeBlockerIssueIds: [],
                  sampleBlockerIdentifier: null,
                  sampleStalledBlockerIdentifier: null,
                  blockingTreeLive: true,
                },
          ]),
        ),
        deferredRootIds: isDeferredInChunk ? new Set([deferredId]) : new Set<string>(),
      };
    });

    const expectedChunks = Math.ceil(totalRoots / BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE);
    // Chunked batches (leaving descendant headroom) + 1 individual retry for deferredId.
    expect(batchSizes).toHaveLength(expectedChunks + 1);
    expect(batchSizes[0]).toBe(BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE);
    expect(batchSizes[1]).toBe(1);
    expect(batchSizes.at(-1)).toBe(1);
    for (const row of blockedRows) {
      expect(attention.get(row.id)?.state).toBe("covered");
    }
  });
});
