/**
 * Local PostgreSQL proof for `GET /api/companies/:companyId/issues/summaries?navigation=true`
 * (`listIssueNavigationState` and the `/issues/summaries` route handler).
 *
 * Seeds a disposable PostgreSQL cluster with mature company history for the
 * active viewer (thousands of historical tasks created/assigned to the viewer,
 * tens of thousands of user and system activity_log rows, tens of thousands of
 * comments, thousands of handled/withdrawn receipts, and blocked tasks with
 * readable and private blockers).
 *
 * Compares --baseline-ref=<pre-fix commit> against the working tree on the same
 * database, alternating order, asserting exact deep equality of responses, and
 * capturing EXPLAIN (ANALYZE, BUFFERS) plans for every executed SQL statement.
 *
 *   pnpm --filter @paperclipai/server exec tsx scripts/benchmark-issue-summaries-navigation.ts --baseline-ref=<pre-fix commit>
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  activityLog,
  createDb,
  issueComments,
  issueInboxArchives,
  issueReadStates,
  issueRelations,
  issues,
  issueThreadInteractions,
  routineRuns,
  routines,
  startEmbeddedPostgresTestDatabase,
  type Db,
} from "../../packages/db/src/index.js";
import { ISSUE_SUMMARIES_MAX_IDS } from "../../packages/shared/src/index.js";
import { errorHandler } from "../src/middleware/index.js";
import { issueRoutes } from "../src/routes/issues.js";
import type { AuthorizationActor } from "../src/services/authorization.js";
import { seedIssueReadVisibilityFixture } from "../src/__tests__/helpers/issue-read-visibility-fixture.js";

const envInt = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value >= 0, `${name} must be a non-negative integer`);
  return value;
};

const NOISE_ISSUES = envInt("NOISE_ISSUES", 10_000);
const NOISE_USER_ACTIVITY = envInt("NOISE_USER_ACTIVITY", 40_000);
const NOISE_SYSTEM_ACTIVITY = envInt("NOISE_SYSTEM_ACTIVITY", 60_000);
const NOISE_RECEIPTS = envInt("NOISE_RECEIPTS", 4_000);
const NOISE_USER_COMMENTS = envInt("NOISE_USER_COMMENTS", 25_000);
const NOISE_OTHER_COMMENTS = envInt("NOISE_OTHER_COMMENTS", 35_000);
const NOISE_READ_STATES = envInt("NOISE_READ_STATES", 10_000);
const NOISE_INTERACTIONS = envInt("NOISE_INTERACTIONS", 2_000);
const LARGE_TREE_CHILDREN_PER_PARENT = envInt("LARGE_TREE_CHILDREN_PER_PARENT", 200);
const SAMPLES = envInt("SAMPLES", 9);
const WARMUPS = envInt("WARMUPS", 2);
const POOL = envInt("POOL", 10);

const baselineArg = process.argv.find((arg) => arg.startsWith("--baseline-ref="))?.slice(15);
const explainOut = process.argv.find((arg) => arg.startsWith("--explain-dir="))?.slice(14);
const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const baselineRef = baselineArg ?? "HEAD";
const baselineRevision = git("rev-parse", "--verify", `${baselineRef}^{commit}`).trim();
const treatmentRevision = git("rev-parse", "HEAD").trim();

type Arm = "baseline" | "treatment";
type RecordedStatement = { query: string; params: unknown[] };

function rewriteRelativeImports(
  source: string,
  originalRepoPath: string,
  localOverrides: ReadonlyMap<string, string>,
) {
  const baseUrl = pathToFileURL(path.join(root, originalRepoPath));
  const resolveSpecifier = (specifier: string) => {
    const resolved = fileURLToPath(new URL(specifier, baseUrl));
    const override = localOverrides.get(resolved) ?? localOverrides.get(resolved.replace(/\.js$/, ".ts"));
    return JSON.stringify(override ?? resolved);
  };
  return source
    .replace(/from "(\.{1,2}\/[^"]+)"/g, (_m, s: string) => `from ${resolveSpecifier(s)}`)
    .replace(/import\("(\.{1,2}\/[^"]+)"\)/g, (_m, s: string) => `import(${resolveSpecifier(s)})`);
}

function summarizeSamples(xs: number[]) {
  const sorted = [...xs].sort((a, b) => a - b);
  const round = (n: number) => Number(n.toFixed(2));
  return {
    medianMs: round(sorted[Math.floor(sorted.length / 2)]!),
    p95Ms: round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!),
    minMs: round(sorted[0]!),
    maxMs: round(sorted.at(-1)!),
    samplesMs: xs.map(round),
  };
}

function summarizePlanNode(node: any): {
  executionTimeMs: number;
  planningTimeMs: number;
  sharedHitBlocks: number;
  sharedReadBlocks: number;
  seqScans: Array<{ relation: string; rows: number; loops: number }>;
  indexScans: Array<{ index: string; relation: string; rows: number; loops: number }>;
} {
  const seqScans: Array<{ relation: string; rows: number; loops: number }> = [];
  const indexScans: Array<{ index: string; relation: string; rows: number; loops: number }> = [];
  function walk(n: any) {
    if (!n || typeof n !== "object") return;
    if (n["Node Type"] === "Seq Scan") {
      seqScans.push({
        relation: n["Relation Name"] ?? "unknown",
        rows: n["Actual Rows"] ?? 0,
        loops: n["Actual Loops"] ?? 0,
      });
    } else if (typeof n["Index Name"] === "string") {
      indexScans.push({
        index: n["Index Name"],
        relation: n["Relation Name"] ?? "unknown",
        rows: n["Actual Rows"] ?? 0,
        loops: n["Actual Loops"] ?? 0,
      });
    }
    if (Array.isArray(n.Plans)) {
      for (const child of n.Plans) walk(child);
    }
  }
  const rootPlan = node[0]?.Plan;
  walk(rootPlan);
  return {
    executionTimeMs: Number((node[0]?.["Execution Time"] ?? 0).toFixed(2)),
    planningTimeMs: Number((node[0]?.["Planning Time"] ?? 0).toFixed(2)),
    sharedHitBlocks: rootPlan?.["Shared Hit Blocks"] ?? 0,
    sharedReadBlocks: rootPlan?.["Shared Read Blocks"] ?? 0,
    seqScans,
    indexScans,
  };
}

process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
const keepAlive = setInterval(() => {}, 1_000);
let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
let db: Db | undefined;
let baselineDir: string | undefined;
const servers: Array<{ close: () => void }> = [];

try {
  // Load pre-fix versions of both routes/issues.ts and services/issue-summaries.ts.
  baselineDir = await fs.mkdtemp(path.join(root, "server/scripts/.issue-summaries-nav-baseline-"));
  const summariesRepoPath = "server/src/services/issue-summaries.ts";
  const routesRepoPath = "server/src/routes/issues.ts";
  const baselineSummariesPath = path.join(baselineDir, "issue-summaries.ts");
  const baselineRoutesPath = path.join(baselineDir, "issues.ts");

  const summariesSource = rewriteRelativeImports(
    git("show", `${baselineRevision}:${summariesRepoPath}`),
    summariesRepoPath,
    new Map(),
  );
  await fs.writeFile(baselineSummariesPath, summariesSource);

  const routesSource = rewriteRelativeImports(
    git("show", `${baselineRevision}:${routesRepoPath}`),
    routesRepoPath,
    new Map([[path.join(root, summariesRepoPath), baselineSummariesPath]]),
  );
  await fs.writeFile(baselineRoutesPath, routesSource);

  const baselineRoutes = (
    (await import(pathToFileURL(baselineRoutesPath).href)) as { issueRoutes: typeof issueRoutes }
  ).issueRoutes;
  const routes: Record<Arm, typeof issueRoutes> = {
    baseline: baselineRoutes,
    treatment: issueRoutes,
  };

  temporary = await startEmbeddedPostgresTestDatabase("issue-summaries-nav-perf-");
  db = createDb(temporary.connectionString, { maxConnections: POOL });
  const pg = db.$client;

  const loadStart = performance.now();
  const f = await seedIssueReadVisibilityFixture(db, { publicCount: 30 });
  const actor: AuthorizationActor = f.actors["cloud tenant owner"];
  const userId = actor.userId!;
  const strangerId = f.strangerUserId;
  const day = (n: number) => new Date(`2026-01-${String(n).padStart(2, "0")}T00:00:00.000Z`);

  // 1. Seed mature company history where the active viewer has participated in thousands of tasks.
  await pg.unsafe(
    `insert into issues (id, company_id, title, status, visibility, privacy_root_issue_id, created_by_user_id, assignee_user_id, origin_kind, created_at, updated_at)
     select id, $1::uuid, 'History ' || n,
       case when n % 5 = 0 then 'todo' else 'done' end,
       case when n % 7 = 0 then 'private' else 'open' end,
       case when n % 7 = 0 then id else null end,
       case when n % 10 < 4 then $2 else $3 end,
       case when n % 10 = 4 then $2 else null end,
       'manual',
       '2025-06-01'::timestamptz + (n || ' minutes')::interval,
       '2025-06-01'::timestamptz + (n || ' minutes')::interval
     from (select gen_random_uuid() id, n from generate_series(1, $4::int) n) s`,
    [f.companyId, userId, strangerId, NOISE_ISSUES],
  );

  // Pull a pool of noise issue IDs to attach history to.
  await pg.unsafe(
    `create temp table noise_issues as
     select id, row_number() over (order by id) as rn
     from issues
     where company_id = $1::uuid and title like 'History %'`,
    [f.companyId],
  );
  await pg.unsafe(`create index noise_issues_rn_idx on noise_issues (rn)`);

  // User participation activity across historical tasks (including non-qualifying read_marked & automatic cleanup).
  await pg.unsafe(
    `insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
     select $1::uuid, 'user', $2,
       case when n % 10 = 0 then 'issue.read_marked'
            when n % 10 = 1 then 'issue.recovery_action_resolved'
            else 'issue.updated' end,
       'issue',
       ni.id::text,
       case when n % 10 = 1 then '{"source":"source_revalidation","trigger":"read_projection"}'::jsonb
            else '{"status":"in_progress"}'::jsonb end,
       '2025-07-01'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $3::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $4::int) + 1`,
    [f.companyId, userId, NOISE_USER_ACTIVITY, Math.max(NOISE_ISSUES, 1)],
  );

  // System/agent activity noise.
  await pg.unsafe(
    `insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, created_at)
     select $1::uuid, 'agent', 'worker-agent', 'issue.updated', 'issue', ni.id::text,
       '2025-07-01'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $2::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $3::int) + 1`,
    [f.companyId, NOISE_SYSTEM_ACTIVITY, Math.max(NOISE_ISSUES, 1)],
  );

  // Historical handled-for-user receipts (half withdrawn, half approved/transferred).
  await pg.unsafe(
    `insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
     select $1::uuid, 'user', $3,
       case when n % 2 = 0 then 'issue.thread_interaction_withdrawn' else 'attention.closed' end,
       case when n % 5 = 0 then 'approval' else 'issue' end,
       ni.id::text,
       jsonb_build_object(
         'handledForUserId', $2::text,
         'receipt', jsonb_build_object(
           'outcome', case when n % 2 = 0 then 'withdrawn' else 'approved' end,
           'issueId', ni.id::text
         )
       ),
       '2025-08-01'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $4::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $5::int) + 1`,
    [f.companyId, userId, strangerId, NOISE_RECEIPTS, Math.max(NOISE_ISSUES, 1)],
  );

  // Viewer-authored and other-authored comments across noise tasks.
  await pg.unsafe(
    `insert into issue_comments (company_id, issue_id, author_user_id, body, metadata, created_at)
     select $1::uuid, ni.id, $2, 'Viewer historical comment ' || n,
       case when n % 4 = 0 then '{"version":1,"sections":[]}'::jsonb else null end,
       '2025-08-01'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $3::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $4::int) + 1`,
    [f.companyId, userId, NOISE_USER_COMMENTS, Math.max(NOISE_ISSUES, 1)],
  );
  await pg.unsafe(
    `insert into issue_comments (company_id, issue_id, author_user_id, body, created_at)
     select $1::uuid, ni.id, $2, 'Other historical comment ' || n,
       '2025-08-01'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $3::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $4::int) + 1`,
    [f.companyId, strangerId, NOISE_OTHER_COMMENTS, Math.max(NOISE_ISSUES, 1)],
  );

  // Historical read states and thread interactions so planner uses indexes rather than tiny-table seq scans.
  await pg.unsafe(
    `insert into issue_read_states (company_id, issue_id, user_id, last_read_at)
     select $1::uuid, ni.id, case when n % 2 = 0 then $2 else $3 end,
       '2025-09-01'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $4::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $5::int) + 1
     on conflict (company_id, issue_id, user_id) do nothing`,
    [f.companyId, userId, strangerId, NOISE_READ_STATES, Math.max(NOISE_ISSUES, 1)],
  );
  await pg.unsafe(
    `insert into issue_thread_interactions (company_id, issue_id, kind, status, addressee_user_id, created_by_user_id, effective_resolver_policy, payload, created_at)
     select $1::uuid, ni.id, 'request_confirmation',
       case when n % 20 = 0 then 'pending' else 'resolved' end,
       case when n % 3 = 0 then $2 else $3 end,
       $3, 'anyone', '{"version":1,"prompt":"Noise"}'::jsonb,
       '2025-08-15'::timestamptz + (n || ' seconds')::interval
     from generate_series(1, $4::int) n
     join noise_issues ni on ni.rn = ((n - 1) % $5::int) + 1`,
    [f.companyId, userId, strangerId, NOISE_INTERACTIONS, Math.max(NOISE_ISSUES, 1)],
  );

  // 2. Seed rich semantic test tasks for the measured 50-ID request.
  const [routine] = await db
    .insert(routines)
    .values({ companyId: f.companyId, title: "Manual routine" })
    .returning();
  const [manualRun] = await db
    .insert(routineRuns)
    .values({ companyId: f.companyId, routineId: routine!.id, source: "manual" })
    .returning();

  const semanticSpecs = [
    { key: "created-unread", createdByUserId: userId, status: "todo" },
    { key: "created-read", createdByUserId: userId, status: "todo" },
    { key: "assigned-unread", createdByUserId: strangerId, assigneeUserId: userId, status: "todo" },
    { key: "activity-only-unread", createdByUserId: strangerId, status: "todo" },
    { key: "cleanup-excluded", createdByUserId: strangerId, status: "todo" },
    { key: "comment-only-unread", createdByUserId: strangerId, status: "todo" },
    { key: "derived-comment-excluded", createdByUserId: strangerId, status: "todo" },
    { key: "pending-only-unread", createdByUserId: strangerId, status: "todo" },
    { key: "pending-not-creator", createdByUserId: strangerId, status: "todo" },
    { key: "pending-done-excluded", createdByUserId: strangerId, status: "done" },
    { key: "withdrawn-unread", createdByUserId: userId, status: "todo" },
    { key: "withdrawn-approval-unread", createdByUserId: userId, status: "todo" },
    { key: "withdrawn-read", createdByUserId: userId, status: "todo" },
    { key: "archived-hidden", createdByUserId: userId, status: "todo" },
    { key: "archived-reopened-by-comment", createdByUserId: userId, status: "todo" },
    { key: "manual-routine", createdByUserId: userId, originKind: "routine_execution", originRunId: manualRun!.id, status: "todo" },
    { key: "opened-routine", createdByUserId: strangerId, originKind: "routine_execution", status: "todo" },
    { key: "untouched", createdByUserId: strangerId, status: "todo" },
  ] as const;

  const semanticRows = await db
    .insert(issues)
    .values(
      semanticSpecs.map((spec) => ({
        companyId: f.companyId,
        title: `Semantic ${spec.key}`,
        status: spec.status,
        originKind: "originKind" in spec ? spec.originKind : "manual",
        originRunId: "originRunId" in spec ? spec.originRunId : null,
        createdByUserId: spec.createdByUserId,
        assigneeUserId: "assigneeUserId" in spec ? spec.assigneeUserId : null,
        createdAt: day(1),
        updatedAt: day(1),
      })),
    )
    .returning();
  const byKey = new Map(semanticSpecs.map((spec, idx) => [spec.key, semanticRows[idx]!.id]));

  await pg.unsafe(`update routine_runs set linked_issue_id = $1::uuid where id = $2::uuid`, [
    byKey.get("manual-routine")!,
    manualRun!.id,
  ]);

  await db.insert(issueComments).values([
    { companyId: f.companyId, issueId: byKey.get("created-unread")!, authorUserId: strangerId, body: "External", createdAt: day(3) },
    { companyId: f.companyId, issueId: byKey.get("created-read")!, authorUserId: strangerId, body: "External", createdAt: day(3) },
    { companyId: f.companyId, issueId: byKey.get("assigned-unread")!, authorUserId: strangerId, body: "External", createdAt: day(3) },
    { companyId: f.companyId, issueId: byKey.get("activity-only-unread")!, authorUserId: strangerId, body: "External", createdAt: day(3) },
    { companyId: f.companyId, issueId: byKey.get("cleanup-excluded")!, authorUserId: strangerId, body: "External", createdAt: day(3) },
    { companyId: f.companyId, issueId: byKey.get("comment-only-unread")!, authorUserId: userId, body: "Direct mine", createdAt: day(2) },
    { companyId: f.companyId, issueId: byKey.get("comment-only-unread")!, authorUserId: strangerId, body: "External reply", createdAt: day(3) },
    {
      companyId: f.companyId,
      issueId: byKey.get("derived-comment-excluded")!,
      authorUserId: userId,
      body: "Imported",
      metadata: { version: 1, sections: [], sourceChannel: "slack" },
      createdAt: day(2),
    },
    { companyId: f.companyId, issueId: byKey.get("derived-comment-excluded")!, authorUserId: strangerId, body: "External", createdAt: day(3) },
    { companyId: f.companyId, issueId: byKey.get("archived-reopened-by-comment")!, authorUserId: strangerId, body: "Wake archive", createdAt: day(5) },
  ]);

  await db.insert(issueReadStates).values([
    { companyId: f.companyId, issueId: byKey.get("created-read")!, userId, lastReadAt: day(4) },
    { companyId: f.companyId, issueId: byKey.get("withdrawn-unread")!, userId, lastReadAt: day(2) },
    { companyId: f.companyId, issueId: byKey.get("withdrawn-approval-unread")!, userId, lastReadAt: day(2) },
    { companyId: f.companyId, issueId: byKey.get("withdrawn-read")!, userId, lastReadAt: day(5) },
    { companyId: f.companyId, issueId: byKey.get("opened-routine")!, userId, lastReadAt: day(2) },
  ]);

  await db.insert(activityLog).values([
    { companyId: f.companyId, entityType: "issue", entityId: byKey.get("activity-only-unread")!, actorType: "user", actorId: userId, action: "issue.updated", createdAt: day(2) },
    {
      companyId: f.companyId,
      entityType: "issue",
      entityId: byKey.get("cleanup-excluded")!,
      actorType: "user",
      actorId: userId,
      action: "issue.recovery_action_resolved",
      details: { source: "source_revalidation", trigger: "read_projection" },
      createdAt: day(2),
    },
    {
      companyId: f.companyId,
      entityType: "issue",
      entityId: byKey.get("withdrawn-unread")!,
      actorType: "user",
      actorId: strangerId,
      action: "issue.thread_interaction_withdrawn",
      details: { handledForUserId: userId, receipt: { outcome: "withdrawn", issueId: byKey.get("withdrawn-unread")! } },
      createdAt: day(3),
    },
    {
      companyId: f.companyId,
      entityType: "approval",
      entityId: randomUUID(),
      actorType: "user",
      actorId: strangerId,
      action: "approval.cancelled",
      details: { handledForUserId: userId, receipt: { outcome: "withdrawn", issueId: byKey.get("withdrawn-approval-unread")! } },
      createdAt: day(3),
    },
    {
      companyId: f.companyId,
      entityType: "issue",
      entityId: byKey.get("withdrawn-read")!,
      actorType: "user",
      actorId: strangerId,
      action: "issue.thread_interaction_withdrawn",
      details: { handledForUserId: userId, receipt: { outcome: "withdrawn", issueId: byKey.get("withdrawn-read")! } },
      createdAt: day(3),
    },
  ]);

  await db.insert(issueThreadInteractions).values([
    {
      companyId: f.companyId,
      issueId: byKey.get("pending-only-unread")!,
      kind: "request_confirmation",
      status: "pending",
      addresseeUserId: userId,
      createdByUserId: strangerId,
      effectiveResolverPolicy: "anyone",
      payload: { version: 1, prompt: "Confirm" },
      createdAt: day(3),
    },
    {
      companyId: f.companyId,
      issueId: byKey.get("pending-not-creator")!,
      kind: "request_confirmation",
      status: "pending",
      addresseeUserId: userId,
      createdByUserId: userId,
      effectiveResolverPolicy: "not_creator",
      payload: { version: 1, prompt: "Confirm" },
      createdAt: day(3),
    },
    {
      companyId: f.companyId,
      issueId: byKey.get("pending-done-excluded")!,
      kind: "request_confirmation",
      status: "pending",
      addresseeUserId: userId,
      createdByUserId: strangerId,
      effectiveResolverPolicy: "anyone",
      payload: { version: 1, prompt: "Confirm" },
      createdAt: day(3),
    },
  ]);

  await db.insert(issueInboxArchives).values([
    { companyId: f.companyId, issueId: byKey.get("archived-hidden")!, userId, archivedAt: day(4) },
    { companyId: f.companyId, issueId: byKey.get("archived-reopened-by-comment")!, userId, archivedAt: day(4) },
  ]);

  // Add 6 more blocked tasks (some blocked by readable tasks not in the 50 IDs, some by private tasks).
  const extraBlockedIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const blockedId = randomUUID();
    const blockerId = randomUUID();
    extraBlockedIds.push(blockedId);
    await db.insert(issues).values([
      { id: blockedId, companyId: f.companyId, title: `Extra blocked ${i}`, status: "blocked", createdByUserId: userId },
      { id: blockerId, companyId: f.companyId, title: `Extra blocker ${i}`, identifier: `BLK-${i}`, status: "todo", createdByUserId: strangerId },
    ]);
    await db.insert(issueRelations).values({
      companyId: f.companyId,
      issueId: blockerId,
      relatedIssueId: blockedId,
      type: "blocks",
    });
  }

  // Add 5 subtasks under each of the first 20 public tasks (mix of read, unread, untouched).
  const realisticParents = f.publicIds.slice(0, 20);
  await pg.unsafe(
    `update issues set parent_id = null, created_by_user_id = $2 where company_id = $1::uuid and id = any($3::uuid[])`,
    [f.companyId, userId, realisticParents],
  );
  await pg.unsafe(
    `insert into issues (company_id, parent_id, title, status, created_by_user_id, created_at, updated_at)
     select $1::uuid, p_id, 'Subtask ' || n, 'todo',
       case when n <= 3 then $2 else $3 end,
       '2026-01-01'::timestamptz, '2026-01-01'::timestamptz
     from unnest($4::uuid[]) as p_id cross join generate_series(1, 5) n`,
    [f.companyId, userId, strangerId, realisticParents],
  );
  await pg.unsafe(
    `insert into issue_comments (company_id, issue_id, author_user_id, body, created_at)
     select $1::uuid, i.id, $2, 'Subtask external comment', '2026-01-02'::timestamptz
     from issues i where i.company_id = $1::uuid and i.parent_id = any($3::uuid[])`,
    [f.companyId, strangerId, realisticParents],
  );
  await pg.unsafe(
    `insert into issue_read_states (company_id, issue_id, user_id, last_read_at)
     select $1::uuid, i.id, $2, '2026-01-03'::timestamptz
     from issues i where i.company_id = $1::uuid and i.parent_id = any($3::uuid[]) and i.title in ('Subtask 1', 'Subtask 2')`,
    [f.companyId, userId, realisticParents],
  );

  // Build the 50-ID realistic request list.
  const realisticIds = [
    ...semanticRows.map((row) => row.id),
    ...f.blockedIds,
    ...extraBlockedIds,
    ...f.unreadablePrivateIds.slice(0, 2),
    f.hiddenId,
    f.foreignIds[0]!,
    f.missingIds[0]!,
    ...realisticParents,
  ].slice(0, ISSUE_SUMMARIES_MAX_IDS);
  assert.equal(new Set(realisticIds).size, ISSUE_SUMMARIES_MAX_IDS);

  await pg.unsafe("vacuum analyze");
  const loadMs = performance.now() - loadStart;

  const recorded: RecordedStatement[] = [];
  let recording = false;
  const observedDb = drizzle(pg, {
    schema: db._.fullSchema,
    logger: {
      logQuery(query, params) {
        if (recording) recorded.push({ query, params });
      },
    },
  }) as unknown as Db;

  async function mount(arm: Arm, targetDb: Db) {
    const app = express();
    app.use((req, _res, next) => {
      req.actor = { ...actor } as Express.Request["actor"];
      next();
    });
    app.use("/api", routes[arm](targetDb, {} as never));
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return async (urlPath: string) => {
      const start = performance.now();
      const res = await fetch(origin + urlPath);
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return { ms: performance.now() - start, body };
    };
  }

  const fastClient = { baseline: await mount("baseline", db), treatment: await mount("treatment", db) };
  const observedClient = { baseline: await mount("baseline", observedDb), treatment: await mount("treatment", observedDb) };

  async function benchmarkScenario(name: string, urlPath: string) {
    // 1. Exact output equality check outside timing.
    const baseCheck = await fastClient.baseline(urlPath);
    const treatCheck = await fastClient.treatment(urlPath);
    assert.deepEqual(treatCheck.body, baseCheck.body, `${name}: treatment response must equal baseline`);

    // 2. Warmups.
    for (let i = 0; i < WARMUPS; i++) {
      await fastClient.baseline(urlPath);
      await fastClient.treatment(urlPath);
    }

    // 3. Alternating timed samples.
    const times: Record<Arm, number[]> = { baseline: [], treatment: [] };
    for (let i = 0; i < SAMPLES; i++) {
      const order: Arm[] = i % 2 === 0 ? ["baseline", "treatment"] : ["treatment", "baseline"];
      for (const arm of order) {
        times[arm].push((await fastClient[arm](urlPath)).ms);
      }
    }

    // 4. Record statements & run EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) outside timing.
    const plansByArm: Record<Arm, Array<{ index: number; summary: ReturnType<typeof summarizePlanNode>; sqlPreview: string; plan?: unknown }>> = {
      baseline: [],
      treatment: [],
    };
    const statementCounts: Record<Arm, number> = { baseline: 0, treatment: 0 };
    for (const arm of ["baseline", "treatment"] as const) {
      recorded.length = 0;
      recording = true;
      await observedClient[arm](urlPath);
      recording = false;
      statementCounts[arm] = recorded.length;
      const captured = [...recorded];
      for (const [index, stmt] of captured.entries()) {
        const explained = await pg.unsafe("explain (analyze, buffers, format json) " + stmt.query, stmt.params as any[]);
        const planJson = explained[0]!["QUERY PLAN"];
        plansByArm[arm].push({
          index,
          summary: summarizePlanNode(planJson),
          sqlPreview: stmt.query.replace(/\s+/g, " ").slice(0, 140),
          ...(explainOut ? { plan: planJson } : {}),
        });
      }
    }

    if (explainOut) {
      await fs.mkdir(explainOut, { recursive: true });
      await fs.writeFile(
        path.join(explainOut, `${name}.json`),
        JSON.stringify(plansByArm, null, 2),
      );
    }

    const baseStats = summarizeSamples(times.baseline);
    const treatStats = summarizeSamples(times.treatment);
    return {
      name,
      rowsReturned: Array.isArray(baseCheck.body) ? baseCheck.body.length : 0,
      exactEquality: true,
      speedup: Number((baseStats.medianMs / Math.max(treatStats.medianMs, 0.01)).toFixed(2)),
      baseline: {
        ...baseStats,
        statements: statementCounts.baseline,
        plans: plansByArm.baseline.map(({ plan: _p, ...rest }) => rest),
      },
      treatment: {
        ...treatStats,
        statements: statementCounts.treatment,
        plans: plansByArm.treatment.map(({ plan: _p, ...rest }) => rest),
      },
    };
  }

  const results = [];
  // Scenario A: Realistic 50-ID Mine/sidebar navigation call with mature viewer history and blocked tasks.
  results.push(
    await benchmarkScenario(
      "mature-viewer-navigation-50",
      `/api/companies/${f.companyId}/issues/summaries?ids=${realisticIds.join(",")}&navigation=true`,
    ),
  );

  // Scenario A2: Pure navigation path (unblocked tasks only) isolating listIssueNavigationState HTTP latency.
  const unblockedIds = [
    ...semanticRows.map((row) => row.id),
    ...f.unreadablePrivateIds.slice(0, 2),
    f.hiddenId,
    f.foreignIds[0]!,
    f.missingIds[0]!,
    ...f.publicIds.slice(0, 27),
  ].slice(0, ISSUE_SUMMARIES_MAX_IDS);
  assert.equal(new Set(unblockedIds).size, ISSUE_SUMMARIES_MAX_IDS);
  results.push(
    await benchmarkScenario(
      "mature-viewer-navigation-50-unblocked",
      `/api/companies/${f.companyId}/issues/summaries?ids=${unblockedIds.join(",")}&navigation=true`,
    ),
  );

  // Scenario B: Same 50 IDs without navigation=true (exercises blocked-task readable-ID lookup).
  results.push(
    await benchmarkScenario(
      "mature-viewer-summaries-blocked-50",
      `/api/companies/${f.companyId}/issues/summaries?ids=${realisticIds.join(",")}`,
    ),
  );

  // Scenario C: Large subtask hierarchy (20 parents x LARGE_TREE_CHILDREN_PER_PARENT children, mixed read/unread/untouched).
  if (LARGE_TREE_CHILDREN_PER_PARENT > 0) {
    const bigParents = f.publicIds.slice(20, 30);
    await pg.unsafe(
      `update issues set parent_id = null, created_by_user_id = $2 where company_id = $1::uuid and id = any($3::uuid[])`,
      [f.companyId, userId, bigParents],
    );
    await pg.unsafe(
      `insert into issues (company_id, parent_id, title, status, created_by_user_id, created_at, updated_at)
       select $1::uuid, p_id, 'BigChild ' || n, 'todo',
         case when n % 2 = 0 then $2 else $3 end,
         '2026-01-01'::timestamptz, '2026-01-01'::timestamptz
       from unnest($4::uuid[]) as p_id cross join generate_series(1, $5::int) n`,
      [f.companyId, userId, strangerId, bigParents, LARGE_TREE_CHILDREN_PER_PARENT],
    );
    await pg.unsafe(
      `insert into issue_comments (company_id, issue_id, author_user_id, body, created_at)
       select $1::uuid, i.id, $2, 'Big child external comment', '2026-01-02'::timestamptz
       from issues i where i.company_id = $1::uuid and i.parent_id = any($3::uuid[])`,
      [f.companyId, strangerId, bigParents],
    );
    await pg.unsafe(
      `insert into issue_read_states (company_id, issue_id, user_id, last_read_at)
       select $1::uuid, i.id, $2, '2026-01-03'::timestamptz
       from issues i where i.company_id = $1::uuid and i.parent_id = any($3::uuid[]) and i.created_by_user_id = $2`,
      [f.companyId, userId, bigParents],
    );
    await pg.unsafe("vacuum analyze");
    results.push(
      await benchmarkScenario(
        "large-subtask-tree-navigation",
        `/api/companies/${f.companyId}/issues/summaries?ids=${bigParents.join(",")}&navigation=true`,
      ),
    );
  }

  console.log(
    JSON.stringify(
      {
        synthetic: true,
        baselineRevision,
        treatmentRevision,
        treatmentDirty:
          git("status", "--porcelain", "--", "server/src/services/issue-summaries.ts", "server/src/routes/issues.ts")
            .trim().length > 0,
        postgresVersion: (await pg.unsafe("select version()"))[0]!.version,
        node: process.version,
        fixture: {
          noiseIssues: NOISE_ISSUES,
          noiseUserActivity: NOISE_USER_ACTIVITY,
          noiseSystemActivity: NOISE_SYSTEM_ACTIVITY,
          noiseReceipts: NOISE_RECEIPTS,
          noiseUserComments: NOISE_USER_COMMENTS,
          noiseOtherComments: NOISE_OTHER_COMMENTS,
          noiseReadStates: NOISE_READ_STATES,
          noiseInteractions: NOISE_INTERACTIONS,
          largeTreeChildrenPerParent: LARGE_TREE_CHILDREN_PER_PARENT,
          samples: SAMPLES,
          warmups: WARMUPS,
          loadMs: Math.round(loadMs),
        },
        results,
      },
      null,
      2,
    ),
  );
} finally {
  try {
    for (const server of servers) server.close();
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (baselineDir) await fs.rm(baselineDir, { recursive: true, force: true });
  } finally {
    clearInterval(keepAlive);
  }
}
