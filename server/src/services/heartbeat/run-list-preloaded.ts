import { sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issues } from "@paperclipai/db";
import type { PreloadedRunRedactionRow } from "../run-secret-redaction.js";

const preloadedRunRedactionsByRow = new WeakMap<object, PreloadedRunRedactionRow>();
const preloadedRunReadDecisionsByRow = new WeakMap<object, boolean>();

export function setPreloadedHeartbeatRunRedaction(
  row: object,
  entry: PreloadedRunRedactionRow,
): void {
  preloadedRunRedactionsByRow.set(row, entry);
}

export function readPreloadedHeartbeatRunRedactions(
  runs: ReadonlyArray<{ id: string }>,
): ReadonlyMap<string, PreloadedRunRedactionRow> | undefined {
  if (runs.length === 0) return undefined;
  const entries = new Map<string, PreloadedRunRedactionRow>();
  for (const run of runs) {
    const preloaded = preloadedRunRedactionsByRow.get(run);
    if (!preloaded) return undefined;
    entries.set(run.id, preloaded);
  }
  return entries;
}

export function setPreloadedHeartbeatRunReadDecision(
  row: object,
  canRead: boolean,
): void {
  preloadedRunReadDecisionsByRow.set(row, canRead);
}

export function readPreloadedHeartbeatRunReadDecisions(
  runs: ReadonlyArray<object>,
): boolean[] | undefined {
  if (runs.length === 0) return [];
  const decisions: boolean[] = [];
  for (const run of runs) {
    const canRead = preloadedRunReadDecisionsByRow.get(run);
    if (canRead === undefined) return undefined;
    decisions.push(canRead);
  }
  return decisions;
}

export type ProjectedListExtras = {
  contextSecretRedactions?: unknown;
  resultSummary?: string | null;
  resultResult?: string | null;
  resultMessage?: string | null;
  resultError?: string | null;
  resultTotalCostUsd?: string | null;
  resultCostUsd?: string | null;
  resultCostUsdCamel?: string | null;
  summaryResultSummary?: string | null;
  summaryResultText?: string | null;
  summaryResultBillingType?: string | null;
  summaryResultCacheAdjustedCostUsd?: string | null;
  summaryResultCostUsdExact?: string | null;
  summaryResultCostUsd?: string | null;
  summaryResultCostUsdSnake?: string | null;
  summaryResultTotalCostUsd?: string | null;
  summaryProviderAccountingUnavailable?: boolean | null;
  summarySourceResolvedWatchdogFold?: Record<string, unknown> | null;
  _canRead?: boolean | null;
};

export function buildHeartbeatRunBoardReadSql(boardReadCondition: SQL<boolean>) {
  return sql<boolean>`coalesce(
    ${heartbeatRuns.scopeKind} = 'company'
    or (
      ${heartbeatRuns.issueId} is not null
      and exists (
        select 1
        from ${issues}
        where ${issues.companyId} = ${heartbeatRuns.companyId}
          and ${issues.id} = ${heartbeatRuns.issueId}
          and ${boardReadCondition}
      )
    ),
    false
  )`.as("_canRead");
}
