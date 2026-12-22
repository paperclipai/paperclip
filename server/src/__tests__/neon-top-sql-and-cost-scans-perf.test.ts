import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentTaskSessions,
  agents,
  companies,
  costEvents,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  startEmbeddedPostgresTestDatabase,
  type Db,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { isCanonicalExecutionUuid } from "../services/execution-identity.js";
import { createHeartbeatTimerPolicy } from "../services/heartbeat/timer-policy.js";
import { agentExecutionStopBlocker } from "../services/agent-execution-stop.js";
import { assessSessionRetention } from "../services/native-runtime/native-session-retention-blockers.js";
import { requestProviderLimitResumeRetry } from "../services/native-runtime/provider-limit-resume.js";
import {
  hasLocalRuntimeSkillObligations,
  migrateRuntimeSkillAssets,
} from "../services/native-runtime/runtime-skill-preservation.js";

describe("Neon top-SQL & cost_events scan regressions", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let otherAgentId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("neon-top-sql-perf-");
    db = createDb(temporary.connectionString);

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
      insert into heartbeat_runs (
        id, company_id, agent_id, status, runtime_mode,
        started_at, finished_at, created_at, updated_at
      )
      select
        gen_random_uuid(),
        ${otherCompanyId}::uuid,
        ${otherAgentId}::uuid,
        'succeeded',
        'native',
        ${oldDate.toISOString()}::timestamptz,
        ${oldDate.toISOString()}::timestamptz,
        ${oldDate.toISOString()}::timestamptz,
        ${oldDate.toISOString()}::timestamptz
      from generate_series(1, 400)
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
    await db.execute(sql`
      insert into environment_leases (
        id, company_id, status, lease_policy, released_at, cleanup_status, metadata
      )
      select
        gen_random_uuid(),
        ${companyId}::uuid,
        'released',
        'ephemeral',
        ${oldDate.toISOString()}::timestamptz,
        'success',
        jsonb_build_object('noise', g)
      from generate_series(1, 500) as g
    `);
    await db.execute(sql`analyze heartbeat_runs, cost_events, environment_leases`);
  }, 120_000);

  afterAll(async () => {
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
    const result = await policy.readTimerHeartbeatSchedules([targetAgent!], now);
    expect(result?.schedules.get(agentId)?.cap).toEqual({
      reason: "heartbeat.daily_cost_limit",
      observed: 600,
      limit: 500,
    });

    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const dayEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const planRows = await db.execute<{ "QUERY PLAN": string }>(sql`
      explain (format text)
      select company_id, agent_id, coalesce(sum(cost_cents), 0)::text
      from cost_events
      where company_id = ${companyId}::uuid
        and agent_id in (${agentId}::uuid)
        and occurred_at >= ${dayStart.toISOString()}::timestamptz
        and occurred_at < ${dayEnd.toISOString()}::timestamptz
      group by company_id, agent_id
      order by company_id, agent_id
      limit 10001
    `);
    const plan = planRows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toMatch(/Index(?: Only)? Scan using cost_events_company_.* on cost_events/);
    expect(plan).not.toContain("Seq Scan on cost_events");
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

    const planRows = await db.execute<{ "QUERY PLAN": string }>(sql`
      explain (format text)
      select coalesce(sum(input_tokens), 0)::int, coalesce(sum(output_tokens), 0)::int, coalesce(sum(cost_cents), 0)::text
      from cost_events
      where company_id = ${companyId}::uuid and heartbeat_run_id = ${run!.id}::uuid
    `);
    const plan = planRows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("cost_events_company_heartbeat_run_idx");
    expect(plan).not.toContain("Seq Scan on cost_events");
  });

  it("validates canonical UUIDs before querying heartbeat_runs and handles malformed runId safely", async () => {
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

    const outcome = await requestProviderLimitResumeRetry(db, {
      companyId,
      actionId: action!.id,
    });
    expect(outcome).toEqual({ requested: false, reason: "source_run_mismatch" });
  });

  it("uses candidate-first lookup in runtime-skill-preservation without scanning historical terminal runs", async () => {
    // No retained unversioned native runs exist yet -> should return false cleanly
    expect(await hasLocalRuntimeSkillObligations(db)).toBe(false);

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
      expect(await hasLocalRuntimeSkillObligations(db)).toBe(true);
      const dryRun = await migrateRuntimeSkillAssets(db, { companyId, apply: false, limit: 10 });
      expect(dryRun.results).toContainEqual({ runId: retainedRun!.id, status: "candidate" });
    } finally {
      await db.delete(agentTaskSessions).where(sql`${agentTaskSessions.id} = ${taskSession!.id}`);
      await db.delete(heartbeatRuns).where(sql`${heartbeatRuns.id} = ${retainedRun!.id}`);
    }
  });

  it("assessSessionRetention matches both live unstamped and released stamped backup leases via partial indexes", async () => {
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

    expect(results.get("released-stamped")?.reason).toBe("live_lease");
    expect(results.get("live-unstamped")?.reason).toBe("live_lease");
  });

  it("agentExecutionStopBlocker detects live agent-metadata leases without scanning released leases", async () => {
    const [isolatedAgent] = await db
      .insert(agents)
      .values({ companyId, name: "Isolated Stop Agent" })
      .returning();

    // No runs and no live leases -> stopped.
    expect(await agentExecutionStopBlocker(db, [isolatedAgent!.id])).toBeNull();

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

    expect(await agentExecutionStopBlocker(db, [isolatedAgent!.id])).toBeNull();
  });
});
