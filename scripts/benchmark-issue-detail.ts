import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(new URL("../server/package.json", import.meta.url));
const express = require("express");
const request = require("supertest");
import { createDb, applyPendingMigrations, startEmbeddedPostgresTestDatabase, type Db } from "../packages/db/src/index.js";
import { issueRoutes } from "../server/src/routes/issues.js";
import { activityRoutes } from "../server/src/routes/activity.js";
import { agentRoutes } from "../server/src/routes/agents.js";
import { errorHandler } from "../server/src/middleware/index.js";

type Captured = { sql: string; params: unknown[]; durationMs?: number };

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
let db: Db | undefined;

try {
  database = await startEmbeddedPostgresTestDatabase("issue-detail-profile-");
  await applyPendingMigrations(database.connectionString);
  db = createDb(database.connectionString, { maxConnections: 8 });
  const client = db.$client as any;
  let capture: Captured[] | null = null;
  const unsafe = client.unsafe.bind(client);
  client.unsafe = (query: string, params?: unknown[], options?: unknown) => {
    const start = performance.now();
    const res = unsafe(query, params, options);
    if (capture && /^\s*(select|with)\b/i.test(query)) {
      const entry: Captured = { sql: query, params: params ?? [] };
      capture.push(entry);
      if (res && typeof res.then === "function") {
        res.then(() => { entry.durationMs = performance.now() - start; }, () => {});
      }
    }
    return res;
  };
  await client.unsafe("set client_min_messages = warning");

  const companyId = randomUUID();
  const userId = "profile-board-user";
  await client.unsafe(`insert into companies(id,name,issue_prefix) values($1,'Profile Co','BENCH')`, [companyId]);
  await client.unsafe(`insert into "user"(id,name,email,email_verified,created_at,updated_at) values($1,'Board User','board@test.local',true,now(),now())`, [userId]);
  await client.unsafe(`insert into instance_user_roles(id,user_id,role) values(gen_random_uuid(),$1,'instance_admin')`, [userId]);
  await client.unsafe(`insert into company_memberships(id,company_id,principal_type,principal_id,status,membership_role) values(gen_random_uuid(),$1,'user',$2,'active','owner')`, [companyId, userId]);

  const agentIds = Array.from({ length: 5 }, () => randomUUID());
  for (let i = 0; i < agentIds.length; i++) {
    await client.unsafe(`insert into agents(id,company_id,name,role,adapter_type,status) values($1,$2,$3,'engineer','paperclip_runner','active')`, [agentIds[i], companyId, `Agent ${i}`]);
  }
  const projectId = randomUUID();
  await client.unsafe(`insert into projects(id,company_id,name,status) values($1,$2,'Core App','in_progress')`, [projectId, companyId]);

  const seedStart = performance.now();
  // Seed 8,000 issues
  await client.unsafe(`
    insert into issues(id,company_id,project_id,identifier,issue_number,title,description,status,assignee_agent_id,created_by_user_id,created_at,updated_at)
    select
      gen_random_uuid(),
      $1::uuid,
      $2::uuid,
      'BENCH-' || n,
      n,
      'Task ' || n,
      'Description for task ' || n,
      case when n % 20 = 0 then 'in_progress' else 'done' end,
      ($3::uuid[])[1 + (n % 5)],
      $4,
      now() - ((8001 - n) || ' minutes')::interval,
      now() - ((8001 - n) || ' minutes')::interval
    from generate_series(1, 8000) n
  `, [companyId, projectId, agentIds, userId]);

  const [targetActive] = await client.unsafe(`select id, identifier from issues where company_id = $1 and issue_number = 7980`, [companyId]);
  const [targetDone] = await client.unsafe(`select id, identifier from issues where company_id = $1 and issue_number = 4001`, [companyId]);

  // Seed 4,000 heartbeat_runs across company + 1 active run on targetActive
  await client.unsafe(`
    insert into heartbeat_runs(id,company_id,agent_id,issue_id,status,runtime_mode,context_snapshot,started_at,finished_at,created_at)
    select
      gen_random_uuid(),
      $1::uuid,
      ($2::uuid[])[1 + (n % 5)],
      (select id from issues where company_id = $1::uuid and issue_number = 1 + (n % 8000)),
      'succeeded',
      'native',
      jsonb_build_object('issueId', (select id::text from issues where company_id = $1::uuid and issue_number = 1 + (n % 8000))),
      now() - ((4001 - n) || ' minutes')::interval,
      now() - ((4000 - n) || ' minutes')::interval,
      now() - ((4001 - n) || ' minutes')::interval
    from generate_series(1, 4000) n
  `, [companyId, agentIds]);

  const activeRunId = randomUUID();
  await client.unsafe(`
    insert into heartbeat_runs(id,company_id,agent_id,issue_id,status,runtime_mode,context_snapshot,started_at,created_at)
    values($1,$2,$3,$4::uuid,'running','native',jsonb_build_object('issueId',$5::text),now() - interval '2 minutes',now() - interval '2 minutes')
  `, [activeRunId, companyId, agentIds[0], targetActive.id, targetActive.id]);
  await client.unsafe(`update issues set execution_run_id = $1, status = 'in_progress' where id = $2`, [activeRunId, targetActive.id]);

  // Seed 20,000 cost_events
  await client.unsafe(`
    insert into cost_events(id,company_id,agent_id,provider,model,input_tokens,output_tokens,cost_cents,occurred_at)
    select
      gen_random_uuid(),
      $1::uuid,
      ($2::uuid[])[1 + (n % 5)],
      'anthropic',
      'claude-sonnet',
      1000,
      500,
      5,
      now() - ((n % 10000) || ' seconds')::interval
    from generate_series(1, 20000) n
  `, [companyId, agentIds]);

  // Seed 40,000 comments across company + 30 comments on targetActive & targetDone
  await client.unsafe(`
    insert into issue_comments(id,company_id,issue_id,author_type,author_user_id,body,created_at)
    select
      gen_random_uuid(),
      $1::uuid,
      (select id from issues where company_id = $1::uuid and issue_number = 1 + (n % 8000)),
      'user',
      $2,
      'Comment ' || n,
      now() - ((40001 - n) || ' seconds')::interval
    from generate_series(1, 40000) n
  `, [companyId, userId]);

  for (const tid of [targetActive.id, targetDone.id]) {
    await client.unsafe(`
      insert into issue_comments(id,company_id,issue_id,author_type,author_user_id,author_agent_id,created_by_run_id,body,created_at)
      select
        gen_random_uuid(),
        $1::uuid,
        $2::uuid,
        case when n % 2 = 0 then 'user' else 'agent' end,
        case when n % 2 = 0 then $3 else null end,
        case when n % 2 = 0 then null else $4::uuid end,
        case when n % 2 = 0 then null else $5::uuid end,
        'Detailed comment ' || n,
        now() - ((31 - n) || ' minutes')::interval
      from generate_series(1, 30) n
    `, [companyId, tid, userId, agentIds[0], activeRunId]);
  }

  // Seed 160,000 activity_log rows (including 6,000 project rows and 2,000 company_skill rows)
  await client.unsafe(`
    insert into activity_log(id,company_id,actor_type,actor_id,action,entity_type,entity_id,details,created_at)
    select
      gen_random_uuid(),
      $1::uuid,
      'user',
      $2,
      case
        when n <= 6000 then 'project.updated'
        when n <= 8000 then 'company.skill_updated'
        else 'issue.updated'
      end,
      case
        when n <= 6000 then 'project'
        when n <= 8000 then 'company_skill'
        else 'issue'
      end,
      case
        when n <= 6000 then $3::text
        when n <= 8000 then gen_random_uuid()::text
        else (select id::text from issues where company_id = $1::uuid and issue_number = 1 + (n % 8000))
      end,
      jsonb_build_object('seq', n, 'padding', repeat('x', 120)),
      now() - ((160001 - n) || ' seconds')::interval
    from generate_series(1, 160000) n
  `, [companyId, userId, projectId]);

  for (const tid of [targetActive.id, targetDone.id]) {
    await client.unsafe(`
      insert into activity_log(id,company_id,actor_type,actor_id,action,entity_type,entity_id,details,created_at)
      select
        gen_random_uuid(),
        $1::uuid,
        'user',
        $2,
        'issue.comment_added',
        'issue',
        $3::text,
        jsonb_build_object('commentId', id::text),
        created_at
      from issue_comments where issue_id = $3::uuid
    `, [companyId, userId, tid]);
  }

  await client.unsafe("ANALYZE");
  console.log(`Seeded staging-shape DB in ${Math.round(performance.now() - seedStart)}ms`);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId,
      companyIds: [companyId],
      isInstanceAdmin: true,
      source: "session",
    } as any;
    next();
  });
  app.use("/api", issueRoutes(db, {} as never));
  app.use("/api", activityRoutes(db));
  app.use("/api", agentRoutes(db));
  app.use(errorHandler);

  async function measure(label: string, urlPath: string) {
    for (let i = 0; i < 2; i++) {
      const r = await request(app).get(urlPath);
      if (r.status !== 200) throw new Error(`${label} status ${r.status}: ${JSON.stringify(r.body)}`);
    }
    capture = [];
    const capRes = await request(app).get(urlPath);
    const serverTiming = capRes.headers["server-timing"];
    const queries = capture;
    capture = null;

    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      await request(app).get(urlPath);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)]!;

    const explained: Array<{ planMs: number; execMs: number; totalMs: number; wallMs: number; sql: string; plan: string }> = [];
    for (const q of queries) {
      try {
        const res = await client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.sql}`, q.params);
        const planJson = res[0]["QUERY PLAN"][0];
        const planMs = Number(planJson["Planning Time"] ?? 0);
        const execMs = Number(planJson["Execution Time"] ?? 0);
        const root = planJson["Plan"];
        explained.push({
          planMs,
          execMs,
          totalMs: planMs + execMs,
          wallMs: q.durationMs ?? 0,
          sql: q.sql.replace(/\s+/g, " ").slice(0, 140),
          plan: `${root["Node Type"]} (rows=${root["Actual Rows"]}, shared_hit=${root["Shared Hit Blocks"] ?? 0}, shared_read=${root["Shared Read Blocks"] ?? 0})`,
        });
      } catch {
        // skip
      }
    }
    explained.sort((a, b) => b.totalMs - a.totalMs);
    const totalSqlMs = explained.reduce((acc, e) => acc + e.totalMs, 0);
    const totalPlanMs = explained.reduce((acc, e) => acc + e.planMs, 0);
    const totalExecMs = explained.reduce((acc, e) => acc + e.execMs, 0);
    console.log(`\n=== ${label} ===`);
    console.log(`Median HTTP: ${median.toFixed(1)}ms | Samples: ${times.map(t => t.toFixed(1)).join(", ")} | SQL count: ${queries.length} | Sum SQL: ${totalSqlMs.toFixed(1)}ms (plan=${totalPlanMs.toFixed(1)}ms, exec=${totalExecMs.toFixed(1)}ms)`);
    if (serverTiming) console.log(`Server-Timing: ${serverTiming}`);
    console.log("Top 10 slowest SQL (plan + exec):");
    for (const e of explained.slice(0, 10)) {
      console.log(`  ${e.totalMs.toFixed(2)}ms (plan=${e.planMs.toFixed(2)}, exec=${e.execMs.toFixed(2)}, wall=${e.wallMs.toFixed(2)}) | ${e.plan} | ${e.sql}`);
    }
  }

  await measure("ACTIVE task chat-bootstrap", `/api/issues/${targetActive.identifier}/chat-bootstrap`);
  await measure("ACTIVE task GET /issues/:id (full)", `/api/issues/${targetActive.identifier}`);
  await measure("DONE task chat-bootstrap", `/api/issues/${targetDone.identifier}/chat-bootstrap`);
  await measure("DONE task GET /issues/:id (full)", `/api/issues/${targetDone.identifier}`);
} finally {
  await db?.$client.end?.({ timeout: 5 }).catch(() => {});
  await database?.cleanup();
}
