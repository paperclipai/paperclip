/**
 * Cost per accepted task for the model router: routed arm against the pinned baseline arm.
 *
 * Read-only. For every task an agent ran with a model-router decision, it sums
 * the cost events of all of that task's runs (agent work and any decision-model
 * calls), then groups tasks by arm. A task counts as accepted when the issue is
 * done. Use it before widening routing (raising routedPercent, adding families
 * or agents).
 *
 *   DATABASE_URL=... pnpm exec tsx server/scripts/model-router-report.ts --company <id> [--agent <id>] [--since 2026-12-01] [--json out.json]
 *
 * Subscription runs may report no dollar cost. The report therefore also gives
 * tokens per accepted task; read both before deciding.
 */
import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { createDb } from "@paperclipai/db";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const companyId = arg("company");
const agentId = arg("agent") ?? null;
const since = arg("since") ?? "1970-01-01";
const jsonOut = arg("json");
const url = process.env.DATABASE_URL;
if (!companyId || !url) {
  console.error("Usage: DATABASE_URL=... tsx server/scripts/model-router-report.ts --company <id> [--agent <id>] [--since YYYY-MM-DD] [--json out.json]");
  process.exit(2);
}

type TaskRow = {
  task_key: string; agent_id: string; issue_id: string | null; issue_status: string | null; arm: string; mode: string;
  family: string; chosen_model: string; chosen_effort: string | null; runs: number; failed_runs: number;
  cost_cents: number; input_tokens: number; cached_input_tokens: number; output_tokens: number; decision_cost_cents: number;
};

const db = createDb(url);
try {
  const result = await db.execute(sql`
    with decided as (
      select r.id as run_id, r.agent_id, r.status, r.created_at,
             r.context_snapshot -> 'modelRouterDecision' as decision,
             r.context_snapshot -> 'modelRouterDecision' ->> 'taskKey' as task_key,
             nullif(r.context_snapshot ->> 'issueId', '')::uuid as issue_id
      from heartbeat_runs r
      where r.company_id = ${companyId}
        and r.context_snapshot ? 'modelRouterDecision'
        and r.created_at >= ${since}::timestamptz
        and (${agentId}::uuid is null or r.agent_id = ${agentId}::uuid)
    ),
    latest as (
      select distinct on (agent_id, task_key) agent_id, task_key, issue_id, decision
      from decided order by agent_id, task_key, created_at desc
    ),
    run_costs as (
      select d.agent_id, d.task_key,
             count(distinct d.run_id) as runs,
             count(distinct d.run_id) filter (where d.status in ('failed', 'timed_out')) as failed_runs,
             coalesce(sum(c.cost_cents), 0) as cost_cents,
             coalesce(sum(c.input_tokens), 0) as input_tokens,
             coalesce(sum(c.cached_input_tokens), 0) as cached_input_tokens,
             coalesce(sum(c.output_tokens), 0) as output_tokens
      from decided d left join cost_events c on c.heartbeat_run_id = d.run_id and c.company_id = ${companyId}
      group by d.agent_id, d.task_key
    ),
    decision_costs as (
      select l.agent_id, l.task_key, coalesce(sum(c.cost_cents), 0) as decision_cost_cents
      from latest l join cost_events c on c.issue_id = l.issue_id and c.company_id = ${companyId}
        and c.usage_kind = 'decision' and c.occurred_at >= ${since}::timestamptz
      group by l.agent_id, l.task_key
    )
    select l.task_key, l.agent_id, l.issue_id, i.status as issue_status,
           l.decision ->> 'arm' as arm, l.decision ->> 'mode' as mode, l.decision ->> 'family' as family,
           l.decision -> 'chosen' ->> 'model' as chosen_model, l.decision -> 'chosen' ->> 'effort' as chosen_effort,
           rc.runs::int, rc.failed_runs::int, rc.cost_cents::float8, rc.input_tokens::float8, rc.cached_input_tokens::float8,
           rc.output_tokens::float8, coalesce(dc.decision_cost_cents, 0)::float8 as decision_cost_cents
    from latest l
    join run_costs rc on rc.agent_id = l.agent_id and rc.task_key = l.task_key
    left join decision_costs dc on dc.agent_id = l.agent_id and dc.task_key = l.task_key
    left join issues i on i.id = l.issue_id and i.company_id = ${companyId}
  `);
  const rows = (Array.isArray(result) ? result : (result as { rows: TaskRow[] }).rows) as TaskRow[];

  const summarize = (subset: TaskRow[]) => {
    const accepted = subset.filter((row) => row.issue_status === "done");
    const cost = subset.reduce((sum, row) => sum + row.cost_cents + row.decision_cost_cents, 0);
    const tokens = subset.reduce((sum, row) => sum + row.input_tokens + row.output_tokens, 0);
    const finished = subset.filter((row) => row.issue_status === "done" || row.issue_status === "cancelled");
    return {
      tasks: subset.length,
      finished: finished.length,
      accepted: accepted.length,
      acceptanceRate: finished.length ? Number((accepted.length / finished.length).toFixed(3)) : null,
      runsPerTask: subset.length ? Number((subset.reduce((sum, row) => sum + row.runs, 0) / subset.length).toFixed(2)) : null,
      failedRunShare: subset.length ? Number((subset.reduce((sum, row) => sum + row.failed_runs, 0) / Math.max(1, subset.reduce((sum, row) => sum + row.runs, 0))).toFixed(3)) : null,
      // Every task's cost counts, including tasks that were never accepted.
      costCentsPerAcceptedTask: accepted.length ? Number((cost / accepted.length).toFixed(2)) : null,
      tokensPerAcceptedTask: accepted.length ? Math.round(tokens / accepted.length) : null,
      decisionCostCents: Number(subset.reduce((sum, row) => sum + row.decision_cost_cents, 0).toFixed(2)),
      models: subset.reduce<Record<string, number>>((mix, row) => {
        const key = row.chosen_effort ? `${row.chosen_model}@${row.chosen_effort}` : row.chosen_model;
        return { ...mix, [key]: (mix[key] ?? 0) + 1 };
      }, {}),
    };
  };

  const auto = rows.filter((row) => row.mode === "auto");
  const routed = summarize(auto.filter((row) => row.arm === "routed"));
  const baseline = summarize(auto.filter((row) => row.arm === "baseline"));
  const ratio = (a: number | null, b: number | null) => (a !== null && b ? Number((a / b).toFixed(3)) : null);
  const report = {
    companyId, agentId, since,
    auto: {
      routed, baseline,
      costPerAcceptedTaskRatio: ratio(routed.costCentsPerAcceptedTask, baseline.costCentsPerAcceptedTask),
      tokensPerAcceptedTaskRatio: ratio(routed.tokensPerAcceptedTask, baseline.tokensPerAcceptedTask),
      acceptanceRateDelta: routed.acceptanceRate !== null && baseline.acceptanceRate !== null ? Number((routed.acceptanceRate - baseline.acceptanceRate).toFixed(3)) : null,
      readyToWiden: routed.accepted >= 30 && baseline.accepted >= 30
        ? (ratio(routed.costCentsPerAcceptedTask ?? routed.tokensPerAcceptedTask, baseline.costCentsPerAcceptedTask ?? baseline.tokensPerAcceptedTask) ?? 1) < 0.9
          && (routed.acceptanceRate ?? 0) >= (baseline.acceptanceRate ?? 0) - 0.05
        : false,
      note: "readyToWiden needs at least 30 accepted tasks per arm, at least 10% lower cost per accepted task, and acceptance within 5 points of the baseline.",
    },
    shadow: summarize(rows.filter((row) => row.mode === "shadow")),
  };
  console.log(JSON.stringify(report, null, 2));
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ report, rows }, null, 2));
} finally {
  await (db as unknown as { $client?: { end?: () => Promise<void> } }).$client?.end?.();
}
