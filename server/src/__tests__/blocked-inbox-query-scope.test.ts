import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  applyPendingMigrations,
  heartbeatRuns,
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
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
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
    db = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 1 });
  }, 20_000);

  afterEach(async () => {
    await db.delete(agentWakeupRequests);
    await db.delete(heartbeatRuns);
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
        !entry.query.includes("issue.successful_run_handoff_required") &&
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

  it("eliminates TOAST reads, N+1 handoff/blocker loops, and O(N) bind parameters in count({ attention: 'blocked' }) across spread-out 36KB wakes and large JSONB rows", async () => {
    await db.execute(sql`VACUUM issues`);
    const { companyId, agentId } = await seedCompany();
    const toastBlob36k = Array.from(
      { length: 4_500 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");
    const toastDesc8k = toastBlob36k.slice(0, 8_192);
    const toastState12k = toastBlob36k.slice(0, 12_288);

    // 1,600 blocked tasks (with 8KB description + 12KB execution_state), 400 todo tasks, and 800 cancelled tasks.
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, issue_number, identifier, title, description, status, priority, assignee_agent_id, execution_state)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        g,
        'BIP-BLK-' || g,
        'Blocked task ' || g,
        CASE
          WHEN g = 1 THEN 'external owner: Vendor Ops\nexternal action: Approve quota SecretVendorToken\n' || ${toastDesc8k}::text
          ELSE ${toastDesc8k}::text || g::text
        END,
        'blocked',
        'medium',
        ${agentId}::uuid,
        jsonb_build_object('blob', ${toastState12k}::text, 'seq', g)
      FROM generate_series(1, 1600) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, issue_number, identifier, title, description, status, priority, assignee_agent_id, execution_state)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        2000 + g,
        'BIP-TODO-' || g,
        'Todo task ' || g,
        ${toastDesc8k}::text,
        'todo',
        'medium',
        ${agentId}::uuid,
        jsonb_build_object('blob', ${toastState12k}::text, 'seq', g)
      FROM generate_series(1, 400) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, issue_number, identifier, title, description, status, priority, execution_state)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        3000 + g,
        'BIP-CAN-' || g,
        'Cancelled task ' || g,
        ${toastDesc8k}::text,
        'cancelled',
        'low',
        jsonb_build_object('blob', ${toastState12k}::text, 'seq', g)
      FROM generate_series(1, 800) AS g
    `);

    // Explicit unassigned blocker -> blocked parent relation so graph-bearing blocked roots are also exercised.
    const unassignedBlockerId = randomUUID();
    const chainedBlockedId = randomUUID();
    await db.insert(issues).values([
      {
        id: unassignedBlockerId,
        companyId,
        issueNumber: 9001,
        identifier: "BIP-9001",
        title: "Unassigned leaf blocker",
        status: "todo",
        priority: "high",
        assigneeAgentId: null,
      },
      {
        id: chainedBlockedId,
        companyId,
        issueNumber: 9002,
        identifier: "BIP-9002",
        title: "Blocked on unassigned leaf",
        status: "blocked",
        priority: "high",
        assigneeAgentId: agentId,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: unassignedBlockerId,
      relatedIssueId: chainedBlockedId,
      type: "blocks",
    });

    const sortedBlockedRows = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id
      FROM ${issues}
      WHERE company_id = ${companyId}::uuid
        AND status = 'blocked'
        AND issue_number BETWEEN 2 AND 1600
      ORDER BY id::text ASC
    `);
    const sortedBlockedIds = Array.from(sortedBlockedRows).map((r) => r.id);
    // Spread 180 active wakes evenly across the entire sorted array, including both endpoints.
    const wakeCoveredIds = Array.from(
      { length: 180 },
      (_, idx) => sortedBlockedIds[Math.round((idx * (sortedBlockedIds.length - 1)) / 179)]!,
    );
    expect(new Set(wakeCoveredIds).size).toBe(180);
    expect(wakeCoveredIds[0]).toBe(sortedBlockedIds[0]);
    expect(wakeCoveredIds[179]).toBe(sortedBlockedIds[sortedBlockedIds.length - 1]);

    // Also attach an active wake to the `external_wait` blocked row (`issue_number = 1`)
    // to prove deferred external-wait description lookup still classifies wake-covered
    // external-wait tasks identically to `svc.list({ attention: "blocked" })`.
    const externalBlockedRows = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM ${issues}
      WHERE company_id = ${companyId}::uuid AND issue_number = 1
    `);
    const externalBlockedId = Array.from(externalBlockedRows)[0]!.id;

    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${agentId}::uuid,
        'assignment',
        'deferred_issue_execution',
        jsonb_build_object('issueId', u.issue_id, 'blob', ${toastBlob36k}::text)
      FROM unnest(${sql.param([...wakeCoveredIds, externalBlockedId])}::text[]) AS u(issue_id)
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${agentId}::uuid,
        'assignment',
        CASE WHEN g <= 120 THEN 'deferred_issue_execution' ELSE 'completed' END,
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob36k}::text)
      FROM generate_series(1, 500) AS g
    `);

    const liveRunId = randomUUID();
    const liveRunCoveredTodoRows = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM ${issues}
      WHERE company_id = ${companyId}::uuid AND status = 'todo' AND assignee_agent_id IS NOT NULL
      ORDER BY issue_number ASC LIMIT 3
    `);
    const todoIds = Array.from(liveRunCoveredTodoRows).map((r) => r.id);
    await db.insert(heartbeatRuns).values({
      id: liveRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      nativeIssueId: todoIds[0]!,
      status: "running",
      contextSnapshot: { blob: toastBlob36k },
    });

    // Seed handoff rows: todoIds[0] required BUT covered by liveRunId; todoIds[1] required (missing_disposition);
    // todoIds[2] required then resolved (not blocked). Plus 1,500 non-handoff activity rows with 12KB details.
    const tEarly = new Date("2026-06-01T10:00:00.000Z");
    const tLate = new Date("2026-06-01T10:05:00.000Z");
    await db.insert(activityLog).values([
      {
        id: randomUUID(),
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.successful_run_handoff_required",
        entityType: "issue",
        entityId: todoIds[0]!,
        details: { blob: toastState12k },
        createdAt: tEarly,
      },
      {
        id: randomUUID(),
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.successful_run_handoff_required",
        entityType: "issue",
        entityId: todoIds[1]!,
        details: { blob: toastState12k },
        createdAt: tEarly,
      },
      {
        id: randomUUID(),
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.successful_run_handoff_required",
        entityType: "issue",
        entityId: todoIds[2]!,
        details: { blob: toastState12k },
        createdAt: tEarly,
      },
      {
        id: randomUUID(),
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.successful_run_handoff_resolved",
        entityType: "issue",
        entityId: todoIds[2]!,
        details: { blob: toastState12k },
        createdAt: tLate,
      },
    ]);
    await db.execute(sql`
      INSERT INTO ${activityLog} (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'agent',
        ${agentId}::text,
        'issue.updated',
        'issue',
        ${todoIds[1]!}::text,
        jsonb_build_object('blob', ${toastState12k}::text, 'seq', g)
      FROM generate_series(1, 1500) AS g
    `);

    await db.execute(sql`SELECT pg_stat_force_next_flush()`);

    // Dedicated single-connection client so every measured query and `pg_stat_force_next_flush()`
    // execute on the exact same backend connection (without VACUUM, matching live dirty pages).
    // Install `meterDatabaseStatements` before the client's first statement to verify both
    // total `statements` and overlapped `waits` on the Postgres wire.
    const databaseUrl = externalUrl ?? tempDb!.connectionString;
    const singleConnDb = createDb(databaseUrl, { maxConnections: 1 });
    const meter = meterDatabaseStatements(singleConnDb, databaseUrl);
    try {
      await singleConnDb.$client.unsafe("ANALYZE issues, issue_relations, agent_wakeup_requests, heartbeat_runs, activity_log");
      const queries: RecordedQuery[] = [];
      const recordedSingleDb = drizzle(singleConnDb.$client, {
        schema: singleConnDb._.fullSchema,
        logger: {
          logQuery: (query, params) => {
            queries.push({ query, params });
          },
        },
      }) as unknown as Db;
      const singleSvc = issueService(recordedSingleDb);

      const readToastBlocks = async (relname: string) => {
        await singleConnDb.$client.unsafe("SELECT pg_stat_force_next_flush()");
        await singleConnDb.$client.unsafe("SELECT pg_stat_clear_snapshot()");
        const rows = (await singleConnDb.$client.unsafe(
          `SELECT coalesce(sum(toast_blks_read + toast_blks_hit), 0)::int AS blocks
           FROM pg_statio_user_tables WHERE relname = $1`,
          [relname],
        )) as Array<{ blocks: number }>;
        return rows[0]?.blocks ?? 0;
      };

      // Positive controls: verify on this exact connection that reading the seeded wide
      // columns increments `pg_statio_user_tables` TOAST counters for every table before
      // asserting zero/bounded TOAST reads on `singleSvc.count`.
      const ctrlIssues0 = await readToastBlocks("issues");
      const ctrlWake0 = await readToastBlocks("agent_wakeup_requests");
      const ctrlRuns0 = await readToastBlocks("heartbeat_runs");
      const ctrlActivity0 = await readToastBlocks("activity_log");
      await singleConnDb.$client.unsafe(
        `SELECT count(*) FROM issues WHERE company_id = $1 AND (execution_state ->> 'blob') IS NOT NULL AND length(description) > 0`,
        [companyId],
      );
      await singleConnDb.$client.unsafe(
        `SELECT count(*) FROM agent_wakeup_requests WHERE company_id = $1 AND (payload ->> 'blob') IS NOT NULL`,
        [companyId],
      );
      await singleConnDb.$client.unsafe(
        `SELECT count(*) FROM heartbeat_runs WHERE company_id = $1 AND (context_snapshot ->> 'blob') IS NOT NULL`,
        [companyId],
      );
      await singleConnDb.$client.unsafe(
        `SELECT count(*) FROM activity_log WHERE company_id = $1 AND (details ->> 'blob') IS NOT NULL`,
        [companyId],
      );
      const ctrlIssuesDelta = (await readToastBlocks("issues")) - ctrlIssues0;
      const ctrlWakeDelta = (await readToastBlocks("agent_wakeup_requests")) - ctrlWake0;
      const ctrlRunsDelta = (await readToastBlocks("heartbeat_runs")) - ctrlRuns0;
      const ctrlActivityDelta = (await readToastBlocks("activity_log")) - ctrlActivity0;
      expect(ctrlIssuesDelta).toBeGreaterThan(2_000);
      expect(ctrlWakeDelta).toBeGreaterThan(0);
      expect(ctrlRunsDelta).toBeGreaterThan(0);
      expect(ctrlActivityDelta).toBeGreaterThan(0);

      // Fresh baselines immediately before `singleSvc.count`.
      const issuesToastBefore = await readToastBlocks("issues");
      const wakeToastBefore = await readToastBlocks("agent_wakeup_requests");
      const runsToastBefore = await readToastBlocks("heartbeat_runs");
      const activityToastBefore = await readToastBlocks("activity_log");
      const recordedPhases: string[] = [];
      queries.length = 0;
      const meterBefore = meter.read();

      const blockedCount = await singleSvc.count(
        companyId,
        {
          attention: "blocked",
          includeBlockedBy: true,
          includeBlockedInboxAttention: true,
        },
        {
          timePhase: async (phase, read) => {
            recordedPhases.push(phase);
            return read();
          },
        },
      );
      const meterAfter = meter.read();
      const meteredStatements = meterAfter.statements - meterBefore.statements;
      const meteredWaits = meterAfter.waits - meterBefore.waits;

      const issuesToastDelta = (await readToastBlocks("issues")) - issuesToastBefore;
      const wakeToastDelta = (await readToastBlocks("agent_wakeup_requests")) - wakeToastBefore;
      const runsToastDelta = (await readToastBlocks("heartbeat_runs")) - runsToastBefore;
      const activityToastDelta = (await readToastBlocks("activity_log")) - activityToastBefore;

      // Expected blocked count:
      // - 1,600 seeded blocked tasks minus 180 covered by spread-out active wakes = 1,420
      //   (including external_wait g=1 EVEN though g=1 also has an active wake!)
      // - + 1 chainedBlockedId (blocked_by_unassigned_issue)
      // - + 1 todoIds[1] (missing_disposition; todoIds[0] is covered by liveRunId, todoIds[2] is resolved)
      // Total = 1,422, matching full `svc.list({ attention: "blocked" })`!
      expect(blockedCount).toBe(1_422);
      expect(recordedPhases).toEqual(["candidates", "liveness", "blocker_attention"]);
      // Only the 181 wake-covered unmonitored blocked rows inspect `description` for `'external'`
      // (~362 TOAST blocks vs > 2,000 TOAST blocks in `ctrlIssuesDelta`).
      expect(issuesToastDelta).toBeLessThan(500);
      expect(issuesToastDelta).toBeLessThan(ctrlIssuesDelta / 4);
      expect(wakeToastDelta).toBe(0);
      expect(runsToastDelta).toBe(0);
      expect(activityToastDelta).toBe(0);
      expect(meteredStatements).toBeLessThanOrEqual(16);
      expect(meteredWaits).toBeLessThanOrEqual(7);
      expect(meteredWaits).toBeLessThan(meteredStatements);
      expect(queries.length).toBe(meteredStatements);

      const maxBindParams = Math.max(0, ...queries.map((q) => q.params.length));
      expect(maxBindParams).toBeLessThanOrEqual(10);

      // Verify `activity_log_company_issue_handoff_idx` and `agent_wakeup_requests_company_active_issue_idx`
      // are selected under both `auto` and `SET LOCAL plan_cache_mode = force_generic_plan`.
      const handoffQuery = queries.find((q) => q.query.includes("issue.successful_run_handoff_required"));
      const wakeQuery = queries.find((q) => q.query.includes("_blocked_inbox_active_wakes"));
      expect(handoffQuery).toBeDefined();
      expect(wakeQuery).toBeDefined();

      for (const mode of ["auto", "force_generic_plan"] as const) {
        const handoffPlanJson = await singleConnDb.$client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
          if (mode === "force_generic_plan") {
            for (let i = 0; i < 6; i++) {
              await tx.unsafe(`EXPLAIN ${handoffQuery!.query}`, handoffQuery!.params as never[]);
            }
          }
          const rows = (await tx.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${handoffQuery!.query}`,
            handoffQuery!.params as never[],
          )) as Array<{ "QUERY PLAN": unknown }>;
          return JSON.stringify(rows[0]?.["QUERY PLAN"]);
        });
        expect(handoffPlanJson).toContain("activity_log_company_issue_handoff_idx");

        const wakePlanRows = await singleConnDb.$client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
          return (await tx.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${wakeQuery!.query}`,
            wakeQuery!.params as never[],
          )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
        });
        const wakePlan = wakePlanRows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
        const wakeBuffers =
          Number(wakePlan["Shared Hit Blocks"] ?? 0) + Number(wakePlan["Shared Read Blocks"] ?? 0);
        expect(JSON.stringify(wakePlan)).toContain("agent_wakeup_requests_company_active_issue_idx");
        expect(wakeBuffers).toBeLessThan(600);
      }

      // Verify full parity with `list({ attention: "blocked" })` and redacted external-wait search (`q`).
      const wakeCoveredIdSet = new Set(wakeCoveredIds);
      const uncoveredBlockedIdsAsc = sortedBlockedIds.filter((id) => !wakeCoveredIdSet.has(id));
      const promotedTailBlockedId = uncoveredBlockedIdsAsc[0]!;
      await db.insert(issueComments).values({
        id: randomUUID(),
        companyId,
        issueId: promotedTailBlockedId,
        body: "Cross-page tie-breaker promotion",
        authorAgentId: agentId,
        createdAt: new Date(Date.now() + 60_000),
      });
      const expectedOrderedTieIds = [
        promotedTailBlockedId,
        ...uncoveredBlockedIdsAsc.slice(1).reverse(),
      ];
      const expectedPage1Ids = [chainedBlockedId, todoIds[1]!, ...expectedOrderedTieIds.slice(0, 48)];
      const expectedPage2Ids = expectedOrderedTieIds.slice(48, 98);

      const fullList = await singleSvc.list(companyId, { attention: "blocked" });
      expect(fullList).toHaveLength(blockedCount);
      expect(await singleSvc.count(companyId, { attention: "blocked", q: "SecretVendorToken" })).toBe(0);
      expect(await singleSvc.count(companyId, { attention: "blocked", q: "BIP-9001" })).toBe(1);

      const listPhases: string[] = [];
      let onPageRowsCount = 0;
      let onPageRowsLength = 0;
      const listWakeToast0 = await readToastBlocks("agent_wakeup_requests");
      const listRunsToast0 = await readToastBlocks("heartbeat_runs");
      const listActivityToast0 = await readToastBlocks("activity_log");
      queries.length = 0;
      const listMeter0 = meter.read();

      const page1 = await singleSvc.list(
        companyId,
        {
          attention: "blocked",
          limit: 50,
          offset: 0,
          includeLiveDescendantSummary: true,
          readStateForUserId: "user-blocked-perf",
        },
        {
          omitDisplayStatus: true,
          timePhase: async (phase, read) => {
            listPhases.push(phase);
            return read();
          },
          onPageRows: (rows) => {
            onPageRowsCount += 1;
            onPageRowsLength = rows.length;
          },
        },
      );
      const listMeter1 = meter.read();
      const listStatements = listMeter1.statements - listMeter0.statements;
      const listWaits = listMeter1.waits - listMeter0.waits;
      const listWakeToastDelta = (await readToastBlocks("agent_wakeup_requests")) - listWakeToast0;
      const listRunsToastDelta = (await readToastBlocks("heartbeat_runs")) - listRunsToast0;
      const listActivityToastDelta = (await readToastBlocks("activity_log")) - listActivityToast0;

      expect(page1).toHaveLength(50);
      expect(page1.map((row) => row.id)).toEqual(expectedPage1Ids);
      expect(page1.map((row) => row.id)).toEqual(fullList.slice(0, 50).map((row) => row.id));
      expect(
        page1.map((row) => (row as { blockedInboxAttention?: unknown }).blockedInboxAttention),
      ).toEqual(
        fullList
          .slice(0, 50)
          .map((row) => (row as { blockedInboxAttention?: unknown }).blockedInboxAttention),
      );
      expect(onPageRowsCount).toBe(1);
      expect(onPageRowsLength).toBe(50);
      expect(listPhases).toContain("candidates");
      expect(listPhases).toContain("blocked_inbox_attention");
      expect(listPhases).toContain("query");
      expect(listWakeToastDelta).toBe(0);
      expect(listRunsToastDelta).toBe(0);
      expect(listActivityToastDelta).toBe(0);
      expect(listStatements).toBeLessThanOrEqual(27);
      expect(listWaits).toBeLessThanOrEqual(14);
      const maxListBindParams = Math.max(0, ...queries.map((q) => q.params.length));
      expect(maxListBindParams).toBeLessThanOrEqual(150);

      const previewDescQuery = queries.find((q) => q.query.includes("substring(\"issues\".\"description\" from 1 for"));
      const pageHydrateQuery = queries.find(
        (q) =>
          q.query.includes('from "issues"') &&
          q.query.includes("= any(") &&
          q.query.includes('"kv_labels"'),
      );
      expect(previewDescQuery).toBeDefined();
      expect(pageHydrateQuery).toBeDefined();

      for (const mode of ["auto", "force_generic_plan"] as const) {
        const hydratePlanJson = await singleConnDb.$client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
          const rows = (await tx.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${pageHydrateQuery!.query}`,
            pageHydrateQuery!.params as never[],
          )) as Array<{ "QUERY PLAN": unknown }>;
          return JSON.stringify(rows[0]?.["QUERY PLAN"]);
        });
        expect(hydratePlanJson).toMatch(/issues_company_id_uq|issues_pkey/);
        const previewPlanJson = await singleConnDb.$client.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
          const rows = (await tx.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${previewDescQuery!.query}`,
            previewDescQuery!.params as never[],
          )) as Array<{ "QUERY PLAN": unknown }>;
          return JSON.stringify(rows[0]?.["QUERY PLAN"]);
        });
        expect(previewPlanJson).toMatch(
          /issues_company_id_uq|issues_pkey|issues_company_scope_status_idx|issues_company_status_idx/,
        );
      }

      const page2 = await singleSvc.list(companyId, {
        attention: "blocked",
        limit: 50,
        offset: 50,
      });
      expect(page2).toHaveLength(50);
      expect(page2.map((row) => row.id)).toEqual(expectedPage2Ids);
      expect(page2).toEqual(fullList.slice(50, 100));

      const externalRowInList = fullList.find((row) => row.id === externalBlockedId);
      expect(
        (externalRowInList as { blockedInboxAttention?: { state?: string } } | undefined)
          ?.blockedInboxAttention?.state,
      ).toBe("external_wait");
      expect(externalRowInList?.description).not.toContain("SecretVendorToken");
    } finally {
      meter.uninstall();
      await singleConnDb.$client.end({ timeout: 1 });
    }
  }, 60_000);
});
