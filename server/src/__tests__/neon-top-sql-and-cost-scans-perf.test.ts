import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentTaskSessions,
  agents,
  budgetRunAttempts,
  companies,
  costEvents,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  projects,
  startEmbeddedPostgresTestDatabase,
  teamMembers,
  teams,
  type Db,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { computeObservedSpends, type SpendPolicy } from "../services/budget-exposure.js";
import { isCanonicalExecutionUuid } from "../services/execution-identity.js";
import { createHeartbeatTimerPolicy } from "../services/heartbeat/timer-policy.js";
import { agentExecutionStopBlocker } from "../services/agent-execution-stop.js";
import { assessSessionRetention } from "../services/native-runtime/native-session-retention-blockers.js";
import { requestProviderLimitResumeRetry } from "../services/native-runtime/provider-limit-resume.js";
import {
  hasLocalRuntimeSkillObligations,
  migrateRuntimeSkillAssets,
} from "../services/native-runtime/runtime-skill-preservation.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  captureClientQueries,
  captureTransactionQueries,
  explainGenericPlan,
  type CapturedQuery,
} from "./helpers/query-plan.js";

type ExplainNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: ExplainNode[];
};

function collectPlanNodes(root: ExplainNode): ExplainNode[] {
  const out: ExplainNode[] = [root];
  for (const child of root.Plans ?? []) {
    out.push(...collectPlanNodes(child));
  }
  return out;
}

async function explainAnalyzeJson(db: Db, query: string, params: unknown[] = []): Promise<ExplainNode[]> {
  const rows = await db.$client.unsafe<Array<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>>(
    `explain (analyze, buffers, format json) ${query}`,
    params as never[],
  );
  const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) throw new Error("Expected EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) plan");
  return collectPlanNodes(plan);
}

describe("Neon top-SQL & cost_events scan regressions", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let otherAgentId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("neon-top-sql-perf-");
    db = createDb(temporary.connectionString);
    meter = meterDatabaseStatements(db, temporary.connectionString);

    const [company] = await db
      .insert(companies)
      .values({ name: "Perf Co", issuePrefix: "PRF" })
      .returning();
    const [otherCompany] = await db
      .insert(companies)
      .values({ name: "Other Perf Co", issuePrefix: "OPF" })
      .returning();
    companyId = company!.id;
    otherCompanyId = otherCompany!.id;

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Timer Agent",
        runtimeConfig: {
          heartbeat: {
            enabled: true,
            intervalSec: 60,
            maxDailyRuns: 10,
            maxDailyCostCents: 500,
            skipTimerWhenNoActionableWork: true,
          },
        },
      })
      .returning();
    const [otherAgent] = await db
      .insert(agents)
      .values({ companyId: otherCompanyId, name: "Other Agent" })
      .returning();
    agentId = agent!.id;
    otherAgentId = otherAgent!.id;

    // Seed enough historical noise rows across cost_events, heartbeat_runs, and
    // environment_leases so Postgres chooses index plans over seq scans when
    // predicates match indexes.
    const oldDate = new Date("2025-01-01T00:00:00.000Z");
    await db.execute(sql`
      with inserted_runs as (
        insert into heartbeat_runs (
          id, company_id, agent_id, status, runtime_mode,
          started_at, finished_at, created_at, updated_at
        )
        select
          gen_random_uuid(),
          case when g % 2 = 0 then ${companyId}::uuid else ${otherCompanyId}::uuid end,
          case when g % 2 = 0 then ${agentId}::uuid else ${otherAgentId}::uuid end,
          'succeeded',
          'native',
          ${oldDate.toISOString()}::timestamptz,
          ${oldDate.toISOString()}::timestamptz,
          ${oldDate.toISOString()}::timestamptz,
          ${oldDate.toISOString()}::timestamptz
        from generate_series(1, 1500) as g
        returning id, company_id
      )
      insert into environment_leases (
        id, company_id, heartbeat_run_id, status, lease_policy, released_at, cleanup_status, metadata
      )
      select
        gen_random_uuid(),
        r.company_id,
        r.id,
        'released',
        'ephemeral',
        ${oldDate.toISOString()}::timestamptz,
        'success',
        jsonb_build_object('noise', r.id::text)
      from inserted_runs r
    `);
    await db.execute(sql`
      insert into cost_events (
        id, company_id, agent_id, provider, model, cost_cents, occurred_at
      )
      select
        gen_random_uuid(),
        ${otherCompanyId}::uuid,
        ${otherAgentId}::uuid,
        'openai',
        'gpt-5',
        1,
        ${oldDate.toISOString()}::timestamptz
      from generate_series(1, 500)
    `);
    await db.execute(sql`analyze heartbeat_runs, cost_events, environment_leases`);
  }, 120_000);

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("scopes readTimerHeartbeatSchedules cost_events query by company_id and avoids Seq Scan", async () => {
    const now = new Date();
    const [targetAgent] = await db.select().from(agents).where(sql`${agents.id} = ${agentId}`);
    await db.insert(issues).values({
      companyId,
      title: "Actionable timer issue",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "openai",
      model: "gpt-5",
      costCents: 600,
      occurredAt: now,
    });
    await db.execute(sql`analyze cost_events`);

    const policy = createHeartbeatTimerPolicy(db);
    meter.startLog();
    const before = meter.read();
    const result = await policy.readTimerHeartbeatSchedules([targetAgent!], now);
    const after = meter.read();
    const statements = meter.stopLog();

    expect(result?.schedules.get(agentId)?.cap).toEqual({
      reason: "heartbeat.daily_cost_limit",
      observed: 600,
      limit: 500,
    });
    expect(after.statements - before.statements).toBe(3);
    const costStmt = statements.find((entry) => entry.sql.includes('"cost_events"'));
    expect(costStmt?.sql).toContain('"company_id"');

    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const dayEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const nodes = await explainAnalyzeJson(
      db,
      `select company_id, agent_id, coalesce(sum(cost_cents), 0)::text
       from cost_events
       where company_id = $1::uuid
         and agent_id in ($2::uuid)
         and occurred_at >= $3::timestamptz
         and occurred_at < $4::timestamptz
       group by company_id, agent_id
       order by company_id, agent_id
       limit 10001`,
      [companyId, agentId, dayStart.toISOString(), dayEnd.toISOString()],
    );
    expect(nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cost_events")).toBe(false);
    expect(
      nodes.some(
        (n) =>
          (n["Node Type"] === "Index Scan" || n["Node Type"] === "Index Only Scan" || n["Node Type"] === "Bitmap Index Scan") &&
          Boolean(n["Index Name"]?.startsWith("cost_events_company_")),
      ),
    ).toBe(true);
  });

  it("uses cost_events_company_heartbeat_run_idx when company_id is included for status-card usage", async () => {
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "succeeded",
        runtimeMode: "native",
        finishedAt: new Date(),
      })
      .returning();
    await db.insert(costEvents).values({
      companyId,
      agentId,
      heartbeatRunId: run!.id,
      provider: "openai",
      model: "gpt-5",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 25,
      occurredAt: new Date(),
    });
    await db.execute(sql`analyze cost_events`);

    const nodes = await explainAnalyzeJson(
      db,
      `select coalesce(sum(input_tokens), 0)::int, coalesce(sum(output_tokens), 0)::int, coalesce(sum(cost_cents), 0)::text
       from cost_events
       where company_id = $1::uuid and heartbeat_run_id = $2::uuid`,
      [companyId, run!.id],
    );
    expect(nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cost_events")).toBe(false);
    expect(nodes.some((n) => n["Index Name"] === "cost_events_company_heartbeat_run_idx")).toBe(true);
  });

  it("validates canonical UUIDs before querying heartbeat_runs and avoids id::text scans", async () => {
    expect(isCanonicalExecutionUuid(randomUUID())).toBe(true);
    expect(isCanonicalExecutionUuid("not-a-uuid")).toBe(false);
    expect(isCanonicalExecutionUuid(randomUUID().toUpperCase())).toBe(false);

    const [issue] = await db
      .insert(issues)
      .values({ companyId, title: "Malformed runId hold", status: "in_progress" })
      .returning();
    const [action] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId: issue!.id,
        kind: "active_run_watchdog",
        cause: "native_provider_usage_limit",
        status: "active",
        fingerprint: `malformed-${randomUUID()}`,
        nextAction: "retry when capacity is available",
        evidence: { runId: "malformed-historical-run-id" },
      })
      .returning();

    meter.startLog();
    const outcome = await requestProviderLimitResumeRetry(db, {
      companyId,
      actionId: action!.id,
    });
    const statements = meter.stopLog();

    expect(outcome).toEqual({ requested: false, reason: "source_run_mismatch" });
    // Malformed runId short-circuits before issuing any heartbeat_runs lookup.
    expect(statements.some((entry) => entry.sql.includes('"heartbeat_runs"'))).toBe(false);

    const [validRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status: "failed",
        runtimeMode: "native",
        finishedAt: new Date(),
      })
      .returning();
    const nodes = await explainAnalyzeJson(
      db,
      `select id, status, error_code from heartbeat_runs where company_id = $1::uuid and id = $2::uuid`,
      [companyId, validRun!.id],
    );
    expect(nodes.some((n) => n["Index Name"] === "heartbeat_runs_pkey")).toBe(true);
    expect(nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "heartbeat_runs")).toBe(false);
  });

  it("uses bounded candidate-first lookup in runtime-skill-preservation without detoasting historical terminal runs", async () => {
    // No retained unversioned native runs exist yet -> single candidate query, zero JSONB scans.
    meter.startLog();
    const beforeEmpty = meter.read();
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);
    const afterEmpty = meter.read();
    const emptyStatements = meter.stopLog();

    expect(afterEmpty.statements - beforeEmpty.statements).toBe(1);
    expect(emptyStatements.every((entry) => !entry.sql.includes("runner_profile_json"))).toBe(true);

    const [issue] = await db
      .insert(issues)
      .values({ companyId, title: "Retained skill run", status: "in_progress" })
      .returning();
    const runId = randomUUID();
    const [retainedRun] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        issueId: issue!.id,
        nativeIssueId: issue!.id,
        status: "succeeded",
        runtimeMode: "native",
        startedAt: new Date(),
        finishedAt: new Date(),
        runnerProfileJson: {
          nativeExecutionInput: {
            binding: { companyId, runId, agentId, issueId: issue!.id },
            runtimeContext: {
              skills: [{ key: "local-skill", runtimeName: "local-skill", versionId: null }],
            },
          },
        },
      })
      .returning();

    // Terminal settled run with no task session / finalization / lease is not retained.
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);

    // Referencing it from agent_task_sessions makes it retained and detected.
    const [taskSession] = await db
      .insert(agentTaskSessions)
      .values({
        companyId,
        agentId,
        adapterType: "codex",
        taskKey: `perf-skill-${runId}`,
        lastRunId: retainedRun!.id,
      })
      .returning();

    try {
      meter.startLog();
      const beforeRetained = meter.read();
      expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
      const afterRetained = meter.read();
      const retainedStatements = meter.stopLog();

      expect(afterRetained.statements - beforeRetained.statements).toBe(2);
      expect(retainedStatements.some((entry) => entry.sql.includes("= any("))).toBe(true);

      const dryRun = await migrateRuntimeSkillAssets(db, { companyId, apply: false, limit: 10 });
      expect(dryRun.results).toContainEqual({ runId: retainedRun!.id, status: "candidate" });
    } finally {
      await db.delete(agentTaskSessions).where(sql`${agentTaskSessions.id} = ${taskSession!.id}`);
      await db.delete(heartbeatRuns).where(sql`${heartbeatRuns.id} = ${retainedRun!.id}`);
    }
  });

  it("assessSessionRetention uses partial indexes on environment_leases without scanning historical released leases", async () => {
    const oldDate = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const closedBefore = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [issue1] = await db
      .insert(issues)
      .values({ companyId, title: "Released stamped", status: "done", completedAt: oldDate })
      .returning();
    const session1 = randomUUID();
    const [run1] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        issueId: issue1!.id,
        nativeIssueId: issue1!.id,
        nativeSessionId: session1,
        status: "succeeded",
        runtimeMode: "native",
        finishedAt: oldDate,
      })
      .returning();
    await db.insert(nativeRunFinalizations).values({
      runId: run1!.id,
      companyId,
      issueId: issue1!.id,
      phase: "committed",
    });
    const scopeDigest1 = createHash("sha256").update(session1).digest("hex");
    await db.insert(environmentLeases).values({
      companyId,
      status: "released",
      releasedAt: oldDate,
      cleanupStatus: "success",
      metadata: {
        nativeHarnessBackup: {
          normalizedSessionId: session1,
          sessionScopeSha256: scopeDigest1,
        },
      },
    });

    const [issue2] = await db
      .insert(issues)
      .values({ companyId, title: "Live unstamped", status: "done", completedAt: oldDate })
      .returning();
    const session2 = randomUUID();
    const [run2] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        issueId: issue2!.id,
        nativeIssueId: issue2!.id,
        nativeSessionId: session2,
        status: "succeeded",
        runtimeMode: "native",
        finishedAt: oldDate,
      })
      .returning();
    await db.insert(nativeRunFinalizations).values({
      runId: run2!.id,
      companyId,
      issueId: issue2!.id,
      phase: "committed",
    });
    await db.insert(environmentLeases).values({
      companyId,
      status: "pending_cleanup",
      metadata: {
        nativeHarnessBackup: {
          normalizedSessionId: session2,
        },
      },
    });
    await db.execute(sql`analyze environment_leases`);

    meter.startLog();
    const results = await assessSessionRetention(
      db,
      [
        {
          key: "released-stamped",
          scopeDigest: null,
          identity: { runId: run1!.id, normalizedSessionId: session1, environmentLeaseId: null },
        },
        {
          key: "live-unstamped",
          scopeDigest: null,
          identity: { runId: run2!.id, normalizedSessionId: session2, environmentLeaseId: null },
        },
      ],
      { closedBefore, checkpoint: true },
    );
    const statements = meter.stopLog();

    expect(results.get("released-stamped")?.reason).toBe("live_lease");
    expect(results.get("live-unstamped")?.reason).toBe("live_lease");

    const retentionSql = statements.find((entry) => entry.sql.includes("unindexed_live_lease_sessions"))?.sql;
    expect(retentionSql).toBeDefined();
    const nodes = await explainAnalyzeJson(db, retentionSql!, [
      JSON.stringify([
        { key: "released-stamped", run_id: run1!.id, session_id: session1, scope_digest: null, lease_id: null },
        { key: "live-unstamped", run_id: run2!.id, session_id: session2, scope_digest: null, lease_id: null },
      ]),
      closedBefore.toISOString(),
      true,
    ]);
    const leaseNodes = nodes.filter((n) => n["Relation Name"] === "environment_leases");
    expect(leaseNodes.filter((n) => n["Node Type"] === "Seq Scan")).toEqual([]);
    expect(nodes.some((n) => n["Index Name"] === "environment_leases_live_status_id_idx")).toBe(true);
    expect(nodes.some((n) => n["Index Name"] === "environment_leases_native_backup_scope_idx")).toBe(true);
  });

  it("agentExecutionStopBlocker uses indexed O(1)-param lookups and preserves failed-cleanup lease semantics", async () => {
    const [isolatedAgent] = await db
      .insert(agents)
      .values({ companyId, name: "Isolated Stop Agent" })
      .returning();
    await db.execute(sql`analyze environment_leases, heartbeat_runs`);

    // No runs and no live/failed leases -> stopped, with O(1) waits and zero Seq Scan.
    meter.startLog();
    const before = meter.read();
    expect(await agentExecutionStopBlocker(db, [isolatedAgent!.id])).toBeNull();
    const after = meter.read();
    const statements = meter.stopLog();

    expect(after.waits - before.waits).toBeLessThanOrEqual(2);
    expect(statements.every((entry) => entry.parameters <= 2)).toBe(true);
    expect(statements.every((entry) => !entry.sql.includes(" in (select "))).toBe(true);

    for (const stmt of statements.filter((entry) => entry.sql.includes('"environment_leases"'))) {
      const nodes = await explainAnalyzeJson(db, stmt.sql, [[isolatedAgent!.id]]);
      expect(nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "environment_leases")).toBe(false);
    }

    // Live prewarm lease keyed only by metadata.agentId -> blocked.
    const [liveLease] = await db
      .insert(environmentLeases)
      .values({
        companyId,
        status: "active",
        metadata: { agentId: isolatedAgent!.id },
      })
      .returning();
    try {
      expect(await agentExecutionStopBlocker(db, [isolatedAgent!.id])).toBe("environment_lease_unreleased");
    } finally {
      await db.delete(environmentLeases).where(sql`${environmentLeases.id} = ${liveLease!.id}`);
    }

    // Released lease with failed cleanup and no heartbeatRunId -> still blocked (exact parity).
    const [failedReleasedLease] = await db
      .insert(environmentLeases)
      .values({
        companyId,
        status: "released",
        releasedAt: new Date(),
        cleanupStatus: "failed",
        metadata: { agentId: isolatedAgent!.id },
      })
      .returning();
    try {
      expect(await agentExecutionStopBlocker(db, [isolatedAgent!.id])).toBe("environment_lease_unreleased");
    } finally {
      await db.delete(environmentLeases).where(sql`${environmentLeases.id} = ${failedReleasedLease!.id}`);
    }

    expect(await agentExecutionStopBlocker(db, [isolatedAgent!.id])).toBeNull();
  });

  it("uses agent and project indexes for team budget ledger and run-cap exposure without company-wide cost_events scans", async () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const recent = new Date("2026-12-15T11:00:00.000Z");
    const fiveDaysAgo = new Date("2026-12-10T12:00:00.000Z");
    const monthStart = new Date("2026-12-01T00:00:00.000Z");
    const earlyMonthNow = new Date("2026-12-03T12:00:00.000Z");
    const priorMonthInRolling7d = new Date("2026-11-29T12:00:00.000Z");

    const [teamCo] = await db
      .insert(companies)
      .values({ name: "Team Budget Perf Co", issuePrefix: "TBP" })
      .returning();
    const [secondCo] = await db
      .insert(companies)
      .values({ name: "Second Team Budget Co", issuePrefix: "STB" })
      .returning();
    const teamCompanyId = teamCo!.id;
    const secondCompanyId = secondCo!.id;

    const [noiseAgent] = await db.insert(agents).values({ companyId: teamCompanyId, name: "High-Volume Agent" }).returning();
    const [noiseProject] = await db
      .insert(projects)
      .values({ companyId: teamCompanyId, name: "High-Volume Project", status: "in_progress" })
      .returning();
    const [teamA] = await db.insert(teams).values({ companyId: teamCompanyId, name: "Team Alpha", slug: "team-alpha" }).returning();
    const [teamB] = await db.insert(teams).values({ companyId: secondCompanyId, name: "Team Beta", slug: "team-beta" }).returning();

    const [memberAgent] = await db.insert(agents).values({ companyId: teamCompanyId, name: "Member Agent" }).returning();
    const [ownedAgent] = await db
      .insert(agents)
      .values({ companyId: teamCompanyId, name: "Owned Agent", ownerTeamId: teamA!.id })
      .returning();
    const [dualAgent] = await db
      .insert(agents)
      .values({ companyId: teamCompanyId, name: "Dual Agent", ownerTeamId: teamA!.id })
      .returning();
    const [teamBagent] = await db
      .insert(agents)
      .values({ companyId: secondCompanyId, name: "Beta Owned Agent", ownerTeamId: teamB!.id })
      .returning();
    const [ownedProject] = await db
      .insert(projects)
      .values({ companyId: teamCompanyId, name: "Team Alpha Project", status: "in_progress", ownerTeamId: teamA!.id })
      .returning();

    await db.insert(teamMembers).values([
      { companyId: teamCompanyId, teamId: teamA!.id, subjectType: "agent", subjectId: memberAgent!.id },
      { companyId: teamCompanyId, teamId: teamA!.id, subjectType: "agent", subjectId: dualAgent!.id },
      { companyId: teamCompanyId, teamId: teamA!.id, subjectType: "agent", subjectId: "legacy-non-uuid-subject" },
      { companyId: teamCompanyId, teamId: teamA!.id, subjectType: "user", subjectId: "board-user-1" },
    ]);

    // Seed 15,000 in-month non-team cost_events and 4,000 non-team budget_run_attempts
    // inside the same company so any fallback to Seq Scan or company_occurred_idx is caught.
    await db.execute(sql`
      insert into cost_events (
        id, company_id, agent_id, project_id, provider, model, cost_cents, occurred_at
      )
      select
        gen_random_uuid(),
        ${teamCompanyId}::uuid,
        ${noiseAgent!.id}::uuid,
        case when g % 2 = 0 then ${noiseProject!.id}::uuid else null end,
        'openai',
        'gpt-5',
        1,
        ${monthStart.toISOString()}::timestamptz + ((g % 20) || ' days')::interval
      from generate_series(1, 15000) as g
    `);
    await db.execute(sql`
      insert into budget_run_attempts (
        id, company_id, agent_id, project_id, outcome, trigger_kind, attempted_at
      )
      select
        gen_random_uuid(),
        ${teamCompanyId}::uuid,
        ${noiseAgent!.id}::uuid,
        case when g % 2 = 0 then ${noiseProject!.id}::uuid else null end,
        'admitted',
        'scheduled',
        ${monthStart.toISOString()}::timestamptz + ((g % 20) || ' days')::interval
      from generate_series(1, 4000) as g
    `);

    // Team Alpha ledger rows:
    // Within rolling_24h (recent = now - 1h, inside [now - 24h, now)):
    //   10 (memberAgent) + 20 (ownedAgent) + 5 (dualAgent) + 30 (noiseAgent on ownedProject)
    //   + 7 (decision null-agent on ownedProject) + 40 (memberAgent + ownedProject overlap, counted once) = 112
    // Earlier in calendar_month_utc (fiveDaysAgo, outside rolling_24h):
    //   15 (ownedAgent) -> monthly total = 127, rolling_24h total = 112
    // Plus 1 blocking unpriced row on memberAgent + ownedProject (counted once).
    await db.insert(costEvents).values([
      { companyId: teamCompanyId, agentId: memberAgent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 10, occurredAt: recent },
      { companyId: teamCompanyId, agentId: ownedAgent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 20, occurredAt: recent },
      { companyId: teamCompanyId, agentId: ownedAgent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 15, occurredAt: fiveDaysAgo },
      { companyId: teamCompanyId, agentId: ownedAgent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 25, occurredAt: priorMonthInRolling7d },
      { companyId: teamCompanyId, agentId: dualAgent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 5, occurredAt: recent },
      { companyId: teamCompanyId, agentId: noiseAgent!.id, projectId: ownedProject!.id, provider: "openai", model: "gpt-5", costCents: 30, occurredAt: recent },
      {
        companyId: teamCompanyId,
        usageKind: "decision",
        agentId: null,
        projectId: ownedProject!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 7,
        occurredAt: recent,
      },
      {
        companyId: teamCompanyId,
        agentId: memberAgent!.id,
        projectId: ownedProject!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 40,
        occurredAt: recent,
      },
      {
        companyId: teamCompanyId,
        agentId: memberAgent!.id,
        projectId: ownedProject!.id,
        provider: "openai",
        model: "gpt-5",
        billingType: "metered_api",
        costStatus: "unpriced",
        inputTokens: 120,
        outputTokens: 30,
        costCents: 0,
        occurredAt: recent,
      },
      { companyId: secondCompanyId, agentId: teamBagent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 88, occurredAt: recent },
      { companyId: secondCompanyId, agentId: teamBagent!.id, projectId: null, provider: "openai", model: "gpt-5", costCents: 12, occurredAt: fiveDaysAgo },
    ]);

    // Team Alpha run attempts:
    // Within rolling_24h: 1 (memberAgent manual) + 1 (noiseAgent on ownedProject scheduled) + 1 (overlap delegated) = 3
    // Within rolling_7d (fiveDaysAgo): + 1 (ownedAgent retried) = 4
    await db.insert(budgetRunAttempts).values([
      { companyId: teamCompanyId, agentId: memberAgent!.id, projectId: null, outcome: "admitted", triggerKind: "manual", attemptedAt: now },
      { companyId: teamCompanyId, agentId: noiseAgent!.id, projectId: ownedProject!.id, outcome: "admitted", triggerKind: "scheduled", attemptedAt: now },
      { companyId: teamCompanyId, agentId: memberAgent!.id, projectId: ownedProject!.id, outcome: "admitted", triggerKind: "delegated", attemptedAt: now },
      { companyId: teamCompanyId, agentId: ownedAgent!.id, projectId: null, outcome: "admitted", triggerKind: "retried", attemptedAt: fiveDaysAgo },
      { companyId: secondCompanyId, agentId: teamBagent!.id, projectId: null, outcome: "admitted", triggerKind: "webhook", attemptedAt: now },
      { companyId: secondCompanyId, agentId: teamBagent!.id, projectId: null, outcome: "admitted", triggerKind: "manual", attemptedAt: fiveDaysAgo },
    ]);

    await db.execute(sql`analyze teams, team_members, agents, projects, cost_events, budget_run_attempts`);

    const teamAlphaBillable: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "team",
      scopeId: teamA!.id,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };
    const teamAlphaRolling24h: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "team",
      scopeId: teamA!.id,
      windowKind: "rolling_24h",
      metric: "billed_cents",
    };
    const teamBetaBillable: SpendPolicy = {
      companyId: secondCompanyId,
      scopeType: "team",
      scopeId: teamB!.id,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };
    const teamBetaRolling24h: SpendPolicy = {
      companyId: secondCompanyId,
      scopeType: "team",
      scopeId: teamB!.id,
      windowKind: "rolling_24h",
      metric: "billed_cents",
    };
    const memberAgentBillable: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "agent",
      scopeId: memberAgent!.id,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };
    const betaAgentBillable: SpendPolicy = {
      companyId: secondCompanyId,
      scopeType: "agent",
      scopeId: teamBagent!.id,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };
    const teamAlphaAttempts24h: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "team",
      scopeId: teamA!.id,
      windowKind: "rolling_24h",
      metric: "attempted_runs",
    };
    const teamAlphaAttempts7d: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "team",
      scopeId: teamA!.id,
      windowKind: "rolling_7d",
      metric: "attempted_runs",
    };
    const teamBetaAttempts24h: SpendPolicy = {
      companyId: secondCompanyId,
      scopeType: "team",
      scopeId: teamB!.id,
      windowKind: "rolling_24h",
      metric: "attempted_runs",
    };
    const teamBetaAttempts7d: SpendPolicy = {
      companyId: secondCompanyId,
      scopeType: "team",
      scopeId: teamB!.id,
      windowKind: "rolling_7d",
      metric: "attempted_runs",
    };

    const assertIndexedCostEventsPlan = async (captured: CapturedQuery) => {
      const autoNodes = await explainAnalyzeJson(db, captured.query, captured.params);
      expect(autoNodes.filter((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cost_events")).toEqual([]);
      expect(autoNodes.filter((n) => n["Index Name"] === "cost_events_company_occurred_idx")).toEqual([]);
      expect(autoNodes.some((n) => n["Index Name"] === "cost_events_company_agent_occurred_idx")).toBe(true);
      expect(autoNodes.some((n) => n["Index Name"] === "cost_events_company_project_occurred_idx")).toBe(true);

      const genericNodes = await explainGenericPlan(db, captured);
      expect(genericNodes.filter((n) => n.type === "Seq Scan" && n.relation === "cost_events")).toEqual([]);
      expect(genericNodes.filter((n) => n.index === "cost_events_company_occurred_idx")).toEqual([]);
      expect(genericNodes.some((n) => n.index === "cost_events_company_agent_occurred_idx")).toBe(true);
      expect(genericNodes.some((n) => n.index === "cost_events_company_project_occurred_idx")).toBe(true);
      const removedCostRows = genericNodes
        .filter((n) => n.relation === "cost_events")
        .reduce((sum, n) => sum + n.removed, 0);
      expect(removedCostRows).toBeLessThan(20);
    };

    // 1. Root Db path: multiple windows on the same team combine into ONE grouped team scan
    // (`team_ledger_0`, zero `team_ledger_1`) and reuse the compiled ledger-only template across teams.
    const rootAlpha = await captureClientQueries(db, () =>
      computeObservedSpends(db, [teamAlphaBillable, teamAlphaRolling24h], now),
    );
    expect(rootAlpha.result[0]).toMatchObject({
      ledgerCents: "127.0000000",
      totalExact: "127.0000000",
      unpricedEventCount: 1,
    });
    expect(rootAlpha.result[1]).toMatchObject({
      ledgerCents: "112.0000000",
      totalExact: "112.0000000",
      unpricedEventCount: 1,
    });
    const rootLedgerQuery = rootAlpha.queries.find((q) => q.query.includes("cost_events"));
    expect(rootLedgerQuery).toBeDefined();
    expect(rootLedgerQuery!.query).toContain("team_ledger_0");
    expect(rootLedgerQuery!.query).not.toContain("team_ledger_1");
    await assertIndexedCostEventsPlan(rootLedgerQuery!);

    const rootBeta = await captureClientQueries(db, () =>
      computeObservedSpends(db, [teamBetaBillable, teamBetaRolling24h], now),
    );
    const rootBetaLedgerQuery = rootBeta.queries.find((q) => q.query.includes("cost_events"));
    expect(rootBetaLedgerQuery?.query).toBe(rootLedgerQuery!.query);
    expect(rootBeta.result[0]).toMatchObject({
      ledgerCents: "100.0000000",
      totalExact: "100.0000000",
      unpricedEventCount: 0,
    });
    expect(rootBeta.result[1]).toMatchObject({
      ledgerCents: "88.0000000",
      totalExact: "88.0000000",
      unpricedEventCount: 0,
    });

    // 2. Transactional path batching [agent, team monthly, team rolling_24h, team attempts 24h, team attempts 7d]
    // in a single grouped scan per team, followed by identical policy types & ordering on Team Beta
    // to prove true compiled transactional template reuse across both billable and run-cap templates.
    const txAlpha = await captureTransactionQueries(db, (wrappedDb) =>
      wrappedDb.transaction((tx) =>
        computeObservedSpends(
          tx as unknown as Db,
          [memberAgentBillable, teamAlphaBillable, teamAlphaRolling24h, teamAlphaAttempts24h, teamAlphaAttempts7d],
          now,
        ),
      ),
    );
    expect(txAlpha.result[0]).toMatchObject({ ledgerCents: "50.0000000", unpricedEventCount: 1 });
    expect(txAlpha.result[1]).toMatchObject({ ledgerCents: "127.0000000", unpricedEventCount: 1 });
    expect(txAlpha.result[2]).toMatchObject({ ledgerCents: "112.0000000", unpricedEventCount: 1 });
    expect(txAlpha.result[3]).toMatchObject({
      total: 3,
      attemptBreakdown: { manual: 1, scheduled: 1, delegated: 1, webhook: 0, retried: 0, preLeaseFailed: 0 },
    });
    expect(txAlpha.result[4]).toMatchObject({
      total: 4,
      attemptBreakdown: { manual: 1, scheduled: 1, delegated: 1, webhook: 0, retried: 1, preLeaseFailed: 0 },
    });

    const txBillableQuery = txAlpha.queries.find((q) => q.query.includes("cost_events"));
    expect(txBillableQuery).toBeDefined();
    expect(txBillableQuery!.query).toContain("team_ledger_0");
    expect(txBillableQuery!.query).not.toContain("team_ledger_1");
    await assertIndexedCostEventsPlan(txBillableQuery!);

    const txAttemptQuery = txAlpha.queries.find((q) => q.query.includes("budget_run_attempts"));
    expect(txAttemptQuery).toBeDefined();
    expect(txAttemptQuery!.query).toContain("team_attempts_0");
    expect(txAttemptQuery!.query).not.toContain("team_attempts_1");
    const genericAttemptNodes = await explainGenericPlan(db, txAttemptQuery!);
    expect(genericAttemptNodes.filter((n) => n.type === "Seq Scan" && n.relation === "budget_run_attempts")).toEqual([]);
    expect(genericAttemptNodes.filter((n) => n.index === "budget_run_attempts_company_attempted_at_idx")).toEqual([]);
    expect(genericAttemptNodes.some((n) => n.index === "budget_run_attempts_company_agent_attempted_at_idx")).toBe(true);
    expect(genericAttemptNodes.some((n) => n.index === "budget_run_attempts_company_project_attempted_at_idx")).toBe(true);

    const txBeta = await captureTransactionQueries(db, (wrappedDb) =>
      wrappedDb.transaction((tx) =>
        computeObservedSpends(
          tx as unknown as Db,
          [betaAgentBillable, teamBetaBillable, teamBetaRolling24h, teamBetaAttempts24h, teamBetaAttempts7d],
          now,
        ),
      ),
    );
    const txBetaBillableQuery = txBeta.queries.find((q) => q.query.includes("cost_events"));
    const txBetaAttemptQuery = txBeta.queries.find((q) => q.query.includes("budget_run_attempts"));
    expect(txBetaBillableQuery?.query).toBe(txBillableQuery!.query);
    expect(txBetaAttemptQuery?.query).toBe(txAttemptQuery!.query);
    expect(txBeta.result[0]).toMatchObject({ ledgerCents: "100.0000000", unpricedEventCount: 0 });
    expect(txBeta.result[1]).toMatchObject({ ledgerCents: "100.0000000", unpricedEventCount: 0 });
    expect(txBeta.result[2]).toMatchObject({ ledgerCents: "88.0000000", unpricedEventCount: 0 });
    expect(txBeta.result[3]).toMatchObject({
      total: 1,
      attemptBreakdown: { manual: 0, scheduled: 0, delegated: 0, webhook: 1, retried: 0, preLeaseFailed: 0 },
    });
    expect(txBeta.result[4]).toMatchObject({
      total: 2,
      attemptBreakdown: { manual: 1, scheduled: 0, delegated: 0, webhook: 1, retried: 0, preLeaseFailed: 0 },
    });

    // 3. Early-month cross-scope regression: batching a company `rolling_7d` policy alongside
    // team `rolling_7d` and `calendar_month_utc` policies must NOT drop prior-month charges
    // from the team's `rolling_7d` envelope.
    const companyRolling7d: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "company",
      scopeId: teamCompanyId,
      windowKind: "rolling_7d",
      metric: "billed_cents",
    };
    const teamAlphaRolling7d: SpendPolicy = {
      companyId: teamCompanyId,
      scopeType: "team",
      scopeId: teamA!.id,
      windowKind: "rolling_7d",
      metric: "billed_cents",
    };
    const earlyMonthResults = await db.transaction((tx) =>
      computeObservedSpends(
        tx as unknown as Db,
        [companyRolling7d, teamAlphaRolling7d, teamAlphaBillable],
        earlyMonthNow,
      ),
    );
    expect(earlyMonthResults[1]).toMatchObject({
      ledgerCents: "25.0000000",
      totalExact: "25.0000000",
    });
    expect(earlyMonthResults[2]).toMatchObject({
      ledgerCents: "127.0000000",
      totalExact: "127.0000000",
      unpricedEventCount: 1,
    });
  });
});
