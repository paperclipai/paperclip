import { useState } from "react";
import type { RunEfficiencyGroup } from "@paperclipai/shared";
import { Link } from "../lib/router";
import { formatDateTime, formatDetailedCents, formatNumber, formatTokens } from "../lib/utils";

const labels: Record<RunEfficiencyGroup["reason"], string> = {
  retry: "Retries",
  assignment: "Assignments",
  timer: "Timers",
  comment: "Comments",
  automation: "Other automation",
  on_demand: "On demand",
  other: "Other",
};

const advice = {
  retry: "Compare the failures before increasing the retry limit.",
  timer: "Check whether the timer interval is shorter than the work requires.",
  assignment: "Check for repeated handoffs or automation that reassigns the same task.",
};

function tokens(group: RunEfficiencyGroup) {
  return group.inputTokens + group.cachedInputTokens + group.outputTokens;
}

function spend(row: { costCents: number; unpricedEventCount: number }) {
  if (!row.unpricedEventCount) return formatDetailedCents(row.costCents);
  return row.costCents ? `${formatDetailedCents(row.costCents)} + unpriced` : "Unpriced";
}

export function RunEfficiency({ groups }: { groups: RunEfficiencyGroup[] }) {
  const [reduction, setReduction] = useState(25);
  if (!groups.length) {
    return <p className="py-8 text-sm text-muted-foreground">No visible agent runs have usage records in this period.</p>;
  }

  const total = groups.reduce((sum, group) => sum + tokens(group), 0);
  const repeats = groups.reduce((sum, group) => sum + group.repeatedRuns, 0);
  const metered = groups.reduce((sum, group) => sum + group.repeatedMeteredCents, 0);
  return (
    <section aria-label="Run efficiency" className="space-y-5 text-sm">
      <div className="space-y-1">
        <h2 className="font-medium">Why agents ran</h2>
        <p className="text-muted-foreground">
          Visible runs with recorded usage in this period. Expand a reason to inspect up to five runs, with repeats first.
        </p>
      </div>
      <div className="divide-y rounded-lg border">
        {groups.map(group => {
          const share = total ? tokens(group) / total : 0;
          return (
            <details key={group.reason} className="group">
              <summary className="cursor-pointer list-none rounded-lg px-4 py-3 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
                <span className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 md:grid-cols-[10rem_1fr_12rem]">
                  <span className="font-medium">
                    <span aria-hidden className="mr-2 inline-block group-open:rotate-90">›</span>
                    {labels[group.reason]}
                  </span>
                  <span className="col-span-2 row-start-2 flex items-center gap-3 md:col-span-1 md:col-start-2 md:row-start-1">
                    <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                      <span className="block h-full bg-primary" style={{ width: `${share * 100}%` }} />
                    </span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {formatTokens(tokens(group))} tokens · {Math.round(share * 100)}%
                    </span>
                  </span>
                  <span className="text-right tabular-nums">
                    {spend(group)}{group.estimatedEventCount > 0 && <span className="block text-xs text-muted-foreground">Includes estimates</span>}
                  </span>
                </span>
                <span className="mt-1 block text-xs text-muted-foreground">
                  {formatNumber(group.runCount)} {group.runCount === 1 ? "run" : "runs"}
                  {group.repeatedRuns > 0 && ` · ${formatNumber(group.repeatedRuns)} flagged for review`}
                </span>
              </summary>
              <div className="space-y-3 bg-muted/30 px-4 py-3">
                <dl className="grid grid-cols-2 gap-3 tabular-nums md:grid-cols-4">
                  {[
                    ["Fresh input", formatNumber(group.inputTokens)],
                    ["Cached input", formatNumber(group.cachedInputTokens)],
                    ["Output", formatNumber(group.outputTokens)],
                    ["Prior session recorded", group.sessionKnownRuns
                      ? `${formatNumber(group.priorSessionRuns)} of ${formatNumber(group.sessionKnownRuns)} with session data` : "Unknown"],
                  ].map(([label, value]) => (
                    <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd>{value}</dd></div>
                  ))}
                </dl>
                {group.repeatedRuns > 0 && (group.reason === "retry" || group.reason === "timer" || group.reason === "assignment") && (
                  <p>{advice[group.reason]}</p>
                )}
                <ul className="divide-y">
                  {group.runs.map(run => (
                    <li key={run.runId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <Link className="min-w-0 break-words underline underline-offset-4" to={`/agents/${run.agentId}/runs/${run.runId}`}>
                        {run.agentName} · {formatDateTime(run.createdAt, { includeSeconds: true })}
                      </Link>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {run.repeated && "Repeat · "}{run.status} · {formatTokens(run.tokens)} tokens · {spend(run)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          );
        })}
      </div>
      <div className="space-y-2">
        <h3 className="font-medium">{repeats ? `${formatNumber(repeats)} potential repeat${repeats === 1 ? "" : "s"}` : "No repeat patterns found"}</h3>
        <p className="text-muted-foreground">
          For the same agent and task, we flag another retry within an hour, or another assignment or timer of the same kind within five minutes.
          These runs may be intentional.
        </p>
        {metered > 0 && (
          <div className="space-y-2 rounded-lg bg-muted/50 p-4">
            <label className="flex flex-wrap items-center justify-between gap-3">
              <span>What if repeat API spending fell by {reduction}%?</span>
              <input type="range" min="0" max="100" step="5" value={reduction} aria-label="Reduction in repeat API spending"
                onChange={event => setReduction(Number(event.target.value))} />
            </label>
            <p className="tabular-nums">{formatDetailedCents(metered * reduction / 100)} potential savings on {formatDetailedCents(metered)} of metered usage.</p>
            <p className="text-xs text-muted-foreground">This scenario excludes subscriptions and unpriced usage. It makes no changes to your agents.</p>
          </div>
        )}
      </div>
    </section>
  );
}
