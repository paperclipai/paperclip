import { dotRunnerAssignments as dot, museRunnerAssignments as muse, nativeRunFinalizations as finalization } from "@paperclipai/db";
import type { ExecutionProjection } from "@paperclipai/shared";
import { sql } from "drizzle-orm";

// Runner uses the same expiry code before and after acceptance. Only inspect
// the indexed journal for these terminal failures, in the coordinator read.
// More than one turn means we cannot identify the failed offer from the run.
export function unacceptedExpirySql() {
  // Keep the correlated queries nested. Drizzle removes table qualifiers
  // from top-level columns when rendering a single-table SELECT.
  const singleDotOffer = sql`select count(*) = 1 and count(${dot.acceptedAt}) = 0 from ${dot}
    where ${dot.companyId} = ${finalization.companyId} and ${dot.runId} = ${finalization.runId}`;
  const singleMuseOffer = sql`select count(*) = 1 and count(${muse.nativeAcceptedAt}) = 0 from ${muse}
    where ${muse.companyId} = ${finalization.companyId} and ${muse.runId} = ${finalization.runId}`;
  return sql<boolean>`case
    when ${finalization.phase} <> 'terminal_failure' then false
    when ${finalization.failureDetail}->>'originalFailureCode' = 'dot_assignment_expired' then (${singleDotOffer})
    when ${finalization.failureDetail}->>'originalFailureCode' = 'muse_assignment_expired' then (${singleMuseOffer})
    else false end`;
}

export function expiredPickupProvider(driver: string | null, code: unknown): ExecutionProjection["pickupExpiredFor"] {
  if (code === "muse_assignment_expired" && driver === "muse_external") return "muse";
  if (code !== "dot_assignment_expired") return;
  if (driver === "openai_dot_mcp") return "openai_dot";
  if (driver === "grok_bot_mcp") return "grok_bot";
  if (driver === "claude_duet_mcp") return "claude_duet";
}
