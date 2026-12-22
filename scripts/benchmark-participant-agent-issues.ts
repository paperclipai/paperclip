// Local SQL benchmark for agent-participated task lists
// (GET /api/companies/:id/issues?participantAgentId=<agentId>&view=index&...).
//
//   pnpm --filter @paperclipai/server exec tsx ../scripts/benchmark-participant-agent-issues.ts \
//     --baseline-ref=<pre-fix commit> [--issues=30000] [--comments-per-issue=6] \
//     [--activity-per-issue=12] [--comment-pad-bytes=512] [--samples=7] \
//     [--mode=compare|baseline-only] [--with-candidate-indexes] \
//     [--evidence-dir=<dir>]
//
// Seeds a disposable embedded-PostgreSQL company with representative issues,
// comments, activity logs, archives, and cross-company / malformed decoys for
// three agent profiles (sparse ~60, medium ~450, heavy ~3500 participated tasks),
// then runs baseline (from --baseline-ref) vs working-tree `issueService.list`,
// asserts 100% full-row payload equality, and reports median timings, phase
// breakdowns, and EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) plans.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  applyPendingMigrations,
  createDb,
  startEmbeddedPostgresTestDatabase,
  type Db,
} from "../packages/db/src/index.js";
import { issueService, type IssueFilters } from "../server/src/services/issues.js";
import { issueReadSqlCondition } from "../server/src/services/authorization.js";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const git = (args: string[]) =>
  execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8" });
const arg = (name: string) =>
  process.argv
    .find((value) => value.startsWith(`--${name}=`))
    ?.slice(name.length + 3);

const baselineRef = arg("baseline-ref") ?? "HEAD";
const baselineRevision = git(["rev-parse", `${baselineRef}^{commit}`]).trim();
const issueCount = Number(arg("issues") ?? 30000);
const commentsPerIssue = Number(arg("comments-per-issue") ?? 6);
const activityPerIssue = Number(arg("activity-per-issue") ?? 12);
const samples = Number(arg("samples") ?? 5);
const evidenceDir = arg("evidence-dir");
const rawMode = arg("mode") ?? "compare";
if (rawMode !== "compare" && rawMode !== "baseline-only") {
  throw new Error(
    `Unsupported --mode=${rawMode}. Expected "compare" or "baseline-only" (add --with-candidate-indexes to run the indexed Phase 2 arm).`,
  );
}
const mode: "compare" | "baseline-only" = rawMode;
const withCandidateIndexes = process.argv.includes("--with-candidate-indexes");
const commentPadBytes = Number(arg("comment-pad-bytes") ?? 0);

// Load baseline modules from `--baseline-ref` while holding unchanged siblings constant.
const baselineModulePaths = [
  "server/src/services/issues.ts",
  "server/src/services/issue-list-candidates.ts",
  "server/src/services/issue-updated-candidates.ts",
  "server/src/services/issue-participation-candidates.ts",
  "server/src/services/issue-participation.ts",
];
const baselineDir = await fs.mkdtemp(
  path.join(repositoryRoot, "server/scripts/.participant-agent-baseline-"),
);
const baselineBasenameMap = new Map(
  baselineModulePaths.map((modulePath) => [
    path.join(repositoryRoot, modulePath).replace(/\.ts$/, ".js"),
    path.join(baselineDir, path.basename(modulePath)),
  ]),
);
for (const modulePath of baselineModulePaths) {
  const source = git(["show", `${baselineRevision}:${modulePath}`]).replace(
    /from "(\.{1,2}\/[^"]+)"/g,
    (_m, specifier: string) => {
      const resolved = fileURLToPath(
        new URL(specifier, pathToFileURL(path.join(repositoryRoot, modulePath))),
      );
      const redirected = baselineBasenameMap.get(resolved) ?? resolved;
      return `from ${JSON.stringify(redirected)}`;
    },
  );
  await fs.writeFile(path.join(baselineDir, path.basename(modulePath)), source);
}
const baseline = (await import(
  pathToFileURL(path.join(baselineDir, "issues.ts")).href
)) as typeof import("../server/src/services/issues.js");

type Captured = { sql: string; params: unknown[] };

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    medianMs: Number(sorted[Math.floor(sorted.length / 2)]!.toFixed(2)),
    minMs: Number(sorted[0]!.toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1]!.toFixed(2)),
    samplesMs: values.map((v) => Number(v.toFixed(2))),
  };
}

let database:
  | Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>
  | undefined;
let db: Db | undefined;
const keepAlive = setInterval(() => {}, 1000);

try {
  database = await startEmbeddedPostgresTestDatabase("participant-agent-bench-");
  await applyPendingMigrations(database.connectionString);
  db = createDb(database.connectionString, { maxConnections: 8 });
  const client = db.$client as any;

  let capture: Captured[] | null = null;
  const unsafe = client.unsafe.bind(client);
  client.unsafe = (query: string, params?: unknown[], options?: unknown) => {
    if (capture && /^\s*(select|with)\b/i.test(query)) {
      capture.push({ sql: query, params: params ?? [] });
    }
    return unsafe(query, params, options);
  };

  // Drop the 3 candidate indexes and remove the 0523 migration journal entry
  // before seeding so Phase 1 benchmarks the exact pre-migration schema and
  // Phase 2 times the real `applyPendingMigrations` migrator on populated tables.
  await client.unsafe(`DROP INDEX IF EXISTS "issues_company_agent_creator_idx"`);
  await client.unsafe(`DROP INDEX IF EXISTS "issue_comments_company_agent_author_idx"`);
  await client.unsafe(`DROP INDEX IF EXISTS "activity_log_company_agent_issue_idx"`);
  await client.unsafe(
    `DELETE FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)`,
  );

  await client.unsafe("set client_min_messages = warning");
  const [settings] = await client.unsafe(
    `select version(),
            current_setting('shared_buffers') shared_buffers,
            current_setting('work_mem') work_mem,
            current_setting('jit') jit`,
  );

  const seedStart = performance.now();
  const companyId = randomUUID();
  const decoyCompanyId = randomUUID();
  const userId = "synthetic-board-user";
  await client.unsafe(
    `insert into companies(id, name, issue_prefix) values ($1, 'Synthetic PAP', 'PAP'), ($2, 'Decoy Co', 'DEC')`,
    [companyId, decoyCompanyId],
  );

  // 15 agents in target company:
  //   agent[0] = sparseAgent (~60 participated issues)
  //   agent[1] = mediumAgent (~450 participated issues)
  //   agent[2] = heavyAgent (~3500 participated issues)
  //   agent[3..14] = other company agents generating the majority of issues/comments/logs
  const agentIds = Array.from({ length: 15 }, () => randomUUID());
  const sparseAgentId = agentIds[0]!;
  const mediumAgentId = agentIds[1]!;
  const heavyAgentId = agentIds[2]!;
  const otherAgentIds = agentIds.slice(3);
  for (let i = 0; i < agentIds.length; i++) {
    await client.unsafe(
      `insert into agents(id, company_id, name, adapter_type, status) values ($1, $2, $3, 'process', 'active')`,
      [agentIds[i]!, companyId, `Agent-${i}`],
    );
  }
  await client.unsafe(
    `insert into agents(id, company_id, name, adapter_type, status) values ($1, $2, 'DecoyAgent', 'process', 'active')`,
    [randomUUID(), decoyCompanyId],
  );

  await client.unsafe(
    `create or replace function bench_h(n int, salt text) returns int language sql immutable as $$
       select abs(hashtext(n::text || salt)) % 100
     $$`,
  );

  // Seed main company issues:
  //   sparseAgent: assigned ~15, created ~15 (+ ~15 comment-only, ~15 activity-only below)
  //   mediumAgent: assigned ~120, created ~120 (+ ~110 comment-only, ~100 activity-only)
  //   heavyAgent: assigned ~1000, created ~1000 (+ ~800 comment-only, ~700 activity-only)
  await client.unsafe(
    `insert into issues(
       id, company_id, title, status, priority, scope,
       created_by_user_id, created_by_agent_id, assignee_agent_id,
       origin_kind, hidden_at, completed_at, created_at, updated_at
     )
     select
       gen_random_uuid(),
       $1::uuid,
       case when n % 199 = 0 then 'Invoice reconciliation task ' || n else 'Synthetic task ' || n end,
       case when bench_h(n,'s') < 55 then 'done'
            when bench_h(n,'s') < 60 then 'cancelled'
            when bench_h(n,'s') < 72 then 'backlog'
            when bench_h(n,'s') < 84 then 'todo'
            when bench_h(n,'s') < 92 then 'in_progress'
            when bench_h(n,'s') < 96 then 'in_review'
            else 'blocked' end,
       case when bench_h(n,'p') < 5 then 'critical'
            when bench_h(n,'p') < 20 then 'high'
            when bench_h(n,'p') < 75 then 'medium'
            else 'low' end,
       case when bench_h(n,'sc') < 75 then 'board' else 'agent' end,
       case when bench_h(n,'u') < 40 then $2 else null end,
       case
         when n % 2000 = 1 then $3::uuid
         when n % 250 = 2 then $4::uuid
         when n % 30 = 3 then $5::uuid
         when bench_h(n,'u') >= 40 then ($6::uuid[])[1 + (n % array_length($6::uuid[], 1))]
         else null
       end,
       case
         when n % 2000 = 4 then $3::uuid
         when n % 250 = 5 then $4::uuid
         when n % 30 = 6 then $5::uuid
         when bench_h(n,'a') < 85 then ($6::uuid[])[1 + ((n + 3) % array_length($6::uuid[], 1))]
         else null
       end,
       case when n % 997 = 0 then 'plugin:demo:operation'
            when n % 17 = 0 then 'routine_execution'
            else 'manual' end,
       case when n % 1499 = 0 then '2026-01-01'::timestamptz else null end,
       case when bench_h(n,'s') < 55 then '2026-01-01'::timestamptz + n * interval '1 second' else null end,
       '2026-01-01'::timestamptz + n * interval '1 second',
       '2026-01-01'::timestamptz + n * interval '1 second'
     from generate_series(1, $7::int) n`,
    [companyId, userId, sparseAgentId, mediumAgentId, heavyAgentId, otherAgentIds, issueCount],
  );

  // Seed decoy company issues referencing the same agentIds shouldn't cross company boundary
  await client.unsafe(
    `insert into issues(id, company_id, title, status, priority, created_at, updated_at)
     select gen_random_uuid(), $1::uuid, 'Decoy ' || n, 'todo', 'medium',
            '2026-01-01'::timestamptz + n * interval '1 second',
            '2026-01-01'::timestamptz + n * interval '1 second'
     from generate_series(1, 1000) n`,
    [decoyCompanyId],
  );

  await client.unsafe(
    `create table bench_issues as
     select id, row_number() over (order by updated_at, id)::int n, status
     from issues where company_id = $1`,
    [companyId],
  );

  // Seed comments: bulk comments by other agents across all issues
  await client.unsafe(
    `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
     select $1::uuid, f.id,
            ($2::uuid[])[1 + ((f.n + k) % array_length($2::uuid[], 1))],
            case when $4::int > 0
              then 'Agent update ' || f.n || '/' || k || ' ' || substr(repeat(md5(f.n::text || ':' || k::text), ($4::int / 32) + 1), 1, $4::int)
              else 'Agent update ' || f.n || '/' || k
            end,
            '2026-02-01'::timestamptz + (f.n * $3::int + k) * interval '1 second'
     from bench_issues f
     cross join generate_series(0, $3::int - 1) k`,
    [companyId, otherAgentIds, commentsPerIssue, commentPadBytes],
  );

  // Comment-only participation for sparse, medium, heavy agents (including some newer than updated_at and some deleted)
  await client.unsafe(
    `insert into issue_comments(company_id, issue_id, author_agent_id, body, deleted_at, created_at)
     select $1::uuid, f.id,
            case
              when f.n % 2000 = 7 then $2::uuid
              when f.n % 270 = 8 then $3::uuid
              else $4::uuid
            end,
            'Target agent comment ' || f.n,
            case when f.n % 1000 = 7 then '2026-03-01'::timestamptz else null end,
            '2026-03-10'::timestamptz + f.n * interval '1 second'
     from bench_issues f
     where f.n % 2000 = 7 or f.n % 270 = 8 or f.n % 37 = 9`,
    [companyId, sparseAgentId, mediumAgentId, heavyAgentId],
  );

  // Seed activity_log: bulk issue activity by other agents
  await client.unsafe(
    `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
     select $1::uuid, 'issue', f.id::text, 'agent',
            (($2::uuid[])[1 + ((f.n + k) % array_length($2::uuid[], 1))])::text,
            ($2::uuid[])[1 + ((f.n + k) % array_length($2::uuid[], 1))],
            case when k % 2 = 0 then 'issue.updated' else 'issue.comment_added' end,
            '{}'::jsonb,
            '2026-01-20'::timestamptz + (f.n * $3::int + k) * interval '1 second'
     from bench_issues f
     cross join generate_series(0, $3::int - 1) k`,
    [companyId, otherAgentIds, activityPerIssue],
  );

  // Activity-only participation for sparse, medium, heavy agents
  await client.unsafe(
    `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
     select $1::uuid, 'issue', f.id::text, 'agent',
            case
              when f.n % 2000 = 11 then $2::uuid
              when f.n % 300 = 12 then $3::uuid
              else $4::uuid
            end::text,
            case
              when f.n % 2000 = 11 then $2::uuid
              when f.n % 300 = 12 then $3::uuid
              else $4::uuid
            end,
            'issue.updated',
            '{}'::jsonb,
            '2026-03-15'::timestamptz + f.n * interval '1 second'
     from bench_issues f
     where f.n % 2000 = 11 or f.n % 300 = 12 or f.n % 43 = 13`,
    [companyId, sparseAgentId, mediumAgentId, heavyAgentId],
  );

  // Non-issue activity_log noise for our target agents (e.g. heartbeat_run events)
  await client.unsafe(
    `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
     select $1::uuid, 'heartbeat_run', gen_random_uuid()::text, 'agent',
            (($2::uuid[])[1 + (n % 3)])::text,
            ($2::uuid[])[1 + (n % 3)],
            'heartbeat.run.created',
            '{}'::jsonb,
            '2026-01-01'::timestamptz + n * interval '1 second'
     from generate_series(1, $3::int) n`,
    [companyId, [sparseAgentId, mediumAgentId, heavyAgentId], issueCount],
  );

  // Malformed, uppercase, and whitespace-padded entity_id decoys in activity_log
  // (must NOT throw UUID cast errors and must NOT falsely match issues!)
  const [sampleIssue] = await client.unsafe(`select id::text as id from bench_issues where n = 500`);
  const sampleIdUpper = String(sampleIssue.id).toUpperCase();
  const sampleIdUnhyphenatedPadded = `${String(sampleIssue.id).replaceAll("-", "")}    `;
  for (const agentId of [sparseAgentId, mediumAgentId, heavyAgentId]) {
    for (const badEntityId of ["not-a-uuid", "", sampleIdUpper, sampleIdUnhyphenatedPadded]) {
      await client.unsafe(
        `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
         values ($1::uuid, 'issue', $2, 'agent', $3::text, $3::uuid, 'issue.updated', '{}'::jsonb, '2026-03-20'::timestamptz)`,
        [companyId, badEntityId, agentId],
      );
    }
  }

  // Some inbox archives for the board user (since view=all sends inboxArchive=include)
  await client.unsafe(
    `insert into issue_inbox_archives(company_id, issue_id, user_id, archived_at)
     select $1::uuid, f.id, $2, '2026-02-15'::timestamptz
     from bench_issues f
     where f.n % 25 = 0`,
    [companyId, userId],
  );

  await client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log, issue_inbox_archives");

  const [counts] = await client.unsafe(
    `select
       (select count(*)::int from issues where company_id = $1) as issues,
       (select count(*)::int from issue_comments where company_id = $1) as comments,
       (select count(*)::int from activity_log where company_id = $1) as activity_log,
       (select count(*)::int from issue_inbox_archives where company_id = $1) as archives`,
    [companyId],
  );
  const fixtureMs = Math.round(performance.now() - seedStart);

  const readCondition = await issueReadSqlCondition(db, {
    type: "board",
    source: "session",
    userId,
    authorizingUserId: userId,
  } as never);

  const baseAllViewFilters = (agentId: string): IssueFilters => ({
    readCondition,
    participantAgentId: agentId,
    listProjection: "index",
    inboxArchive: { mode: "include", userId },
    includeRoutineExecutions: true,
    includeAgentCreatedTasks: true,
    sortField: "updated",
    sortDir: "desc",
    limit: 101,
    offset: 0,
  });

  const scenarios: Array<{ name: string; filters: IssueFilters }> = [
    { name: "view_all_sparse_60", filters: baseAllViewFilters(sparseAgentId) },
    { name: "view_all_medium_450", filters: baseAllViewFilters(mediumAgentId) },
    { name: "view_all_heavy_3500", filters: baseAllViewFilters(heavyAgentId) },
    {
      name: "view_all_medium_page2",
      filters: { ...baseAllViewFilters(mediumAgentId), offset: 100 },
    },
    {
      name: "sort_created_medium",
      filters: {
        ...baseAllViewFilters(mediumAgentId),
        sortField: "created",
        sortDir: "desc",
      },
    },
    {
      name: "priority_bounded_medium",
      filters: {
        ...baseAllViewFilters(mediumAgentId),
        sortField: undefined,
        sortDir: undefined,
      },
    },
    {
      name: "agent_detail_unbounded_sparse",
      filters: {
        readCondition,
        participantAgentId: sparseAgentId,
      },
    },
    {
      name: "search_plus_participant_medium",
      filters: {
        ...baseAllViewFilters(mediumAgentId),
        q: "reconciliation",
      },
    },
  ];

  // Warm up the connection pool before timing so initial TCP/auth handshakes do not skew scenario 1.
  await Promise.all(Array.from({ length: 8 }, () => client.unsafe("select 1")));

  const baselineSvc = baseline.issueService(db);
  const treatmentSvc = issueService(db);

  const report: Record<string, any> = {
    baselineRevision,
    mode,
    withCandidateIndexes,
    commentPadBytes,
    indexBuildTimings: [] as Array<{ name: string; ms: number }>,
    settings,
    counts,
    fixtureMs,
    scenarios: {},
  };

  type ArmResult = {
    times: number[];
    phaseTimes: Record<string, number[]>;
    plans: any[];
  };

  const references = new Map<string, { serialized: unknown; rowCount: number }>();
  const armResultsByScenario = new Map<string, Record<string, ArmResult>>();
  for (const scenario of scenarios) {
    armResultsByScenario.set(scenario.name, {});
  }

  async function runArmGroup(
    armEntries: Array<{ name: string; svc: ReturnType<typeof issueService> }>,
  ) {
    for (const scenario of scenarios) {
      const scenarioArms = armResultsByScenario.get(scenario.name)!;
      for (const entry of armEntries) {
        scenarioArms[entry.name] = { times: [], phaseTimes: {}, plans: [] };
      }

      for (let iteration = -2; iteration < samples; iteration++) {
        const order =
          armEntries.length === 2 && iteration % 2 !== 0
            ? [armEntries[1]!, armEntries[0]!]
            : armEntries;
        for (const entry of order) {
          const started = performance.now();
          const rows = await entry.svc.list(companyId, scenario.filters, {
            timePhase: async (phase, read) => {
              const pStart = performance.now();
              try {
                return await read();
              } finally {
                if (iteration >= 0) {
                  (scenarioArms[entry.name]!.phaseTimes[phase] ??= []).push(
                    performance.now() - pStart,
                  );
                }
              }
            },
          } as never);
          const elapsed = performance.now() - started;
          if (iteration >= 0) scenarioArms[entry.name]!.times.push(elapsed);
          const serialized = JSON.parse(JSON.stringify(rows));
          const existingRef = references.get(scenario.name);
          if (!existingRef) {
            references.set(scenario.name, { serialized, rowCount: rows.length });
          } else {
            assert.deepEqual(
              serialized,
              existingRef.serialized,
              `${scenario.name} (${entry.name}): complete row payloads must match baseline`,
            );
          }
        }
      }

      for (const entry of armEntries) {
        capture = [];
        await entry.svc.list(companyId, scenario.filters);
        const captured = capture;
        capture = null;
        const ranked = [];
        for (const query of captured) {
          const [row] = await client.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`,
            query.params,
          );
          const plan = row["QUERY PLAN"][0];
          ranked.push({
            executionMs: Number(plan["Execution Time"].toFixed(2)),
            planningMs: Number(plan["Planning Time"].toFixed(2)),
            sharedHit: plan.Plan["Shared Hit Blocks"] ?? 0,
            sharedRead: plan.Plan["Shared Read Blocks"] ?? 0,
            sqlPreview: query.sql.replace(/\s+/g, " ").trim().slice(0, 180),
            plan,
          });
        }
        ranked.sort((a, b) => b.executionMs - a.executionMs);
        scenarioArms[entry.name]!.plans = ranked;
      }
    }
  }

  // Phase 1: pre-index arms (baseline SQL vs query-only treatment SQL on identical pre-migration schema).
  await runArmGroup(
    mode === "baseline-only"
      ? [{ name: "baseline", svc: baselineSvc }]
      : [
          { name: "baseline", svc: baselineSvc },
          { name: "query_only", svc: treatmentSvc },
        ],
  );

  // Phase 2: run the real migration through `applyPendingMigrations` on the
  // populated tables, verify idempotent rerun, and time `treatment_indexed`.
  if (withCandidateIndexes && mode !== "baseline-only") {
    const firstRunStart = performance.now();
    await applyPendingMigrations(database.connectionString);
    const firstRunMs = Number((performance.now() - firstRunStart).toFixed(2));
    const rerunStart = performance.now();
    await applyPendingMigrations(database.connectionString);
    const rerunMs = Number((performance.now() - rerunStart).toFixed(2));
    report.migrationTimings = {
      migration: "0524_tired_morbius.sql",
      firstRunMs,
      rerunMs,
    };
    await client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log, issue_inbox_archives");
    await runArmGroup([{ name: "treatment_indexed", svc: treatmentSvc }]);
  }

  for (const scenario of scenarios) {
    const scenarioArms = armResultsByScenario.get(scenario.name)!;
    const ref = references.get(scenario.name)!;
    const scenarioSummary: Record<string, any> = {
      rowCount: ref.rowCount,
      equality:
        Object.keys(scenarioArms).length > 1
          ? "PASS (exact deepEqual)"
          : "baseline-only",
    };
    const plansForDisk: Record<string, any[]> = {};
    for (const [armName, result] of Object.entries(scenarioArms)) {
      const phasesSummary: Record<string, number> = {};
      for (const [phase, vals] of Object.entries(result.phaseTimes)) {
        phasesSummary[phase] = stats(vals).medianMs;
      }
      const totalSharedHit = result.plans.reduce((s, p) => s + p.sharedHit, 0);
      const totalSharedRead = result.plans.reduce((s, p) => s + p.sharedRead, 0);
      scenarioSummary[armName] = {
        ...stats(result.times),
        phasesMedianMs: phasesSummary,
        queryCount: result.plans.length,
        topQueryMs: result.plans[0]?.executionMs ?? 0,
        totalBuffers: totalSharedHit + totalSharedRead,
        topQueryPreview: result.plans[0]?.sqlPreview ?? "",
      };
      plansForDisk[armName] = result.plans;
    }
    if (scenarioSummary.baseline && scenarioSummary.query_only) {
      scenarioSummary.speedupQueryOnly = Number(
        (scenarioSummary.baseline.medianMs / scenarioSummary.query_only.medianMs).toFixed(1),
      );
    }
    if (scenarioSummary.baseline && scenarioSummary.treatment_indexed) {
      scenarioSummary.speedupIndexed = Number(
        (scenarioSummary.baseline.medianMs / scenarioSummary.treatment_indexed.medianMs).toFixed(1),
      );
      scenarioSummary.bufferReductionRatio = Number(
        (
          scenarioSummary.baseline.totalBuffers /
          Math.max(1, scenarioSummary.treatment_indexed.totalBuffers)
        ).toFixed(1),
      );
    }
    report.scenarios[scenario.name] = scenarioSummary;
    if (evidenceDir) {
      await fs.mkdir(evidenceDir, { recursive: true });
      await fs.writeFile(
        path.join(evidenceDir, `plans-${scenario.name}.json`),
        JSON.stringify(plansForDisk, null, 2),
      );
    }
  }

  console.log(JSON.stringify(report, null, 2));
  if (evidenceDir) {
    await fs.mkdir(evidenceDir, { recursive: true });
    await fs.writeFile(
      path.join(evidenceDir, "summary.json"),
      JSON.stringify(report, null, 2),
    );
  }
} finally {
  clearInterval(keepAlive);
  await db?.$client.end().catch(() => {});
  await database?.cleanup().catch(() => {});
  await fs.rm(baselineDir, { recursive: true, force: true }).catch(() => {});
}
