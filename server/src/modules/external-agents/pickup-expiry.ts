import { dotMailboxItems as receipt, dotRunnerAssignments as dot, heartbeatRuns as run, museRunnerAssignments as muse, nativeRunFinalizations as finalization } from "@paperclipai/db";
import type { ExecutionProjection, TaskInterruptionPresentation } from "@paperclipai/shared";
import { sql, type SQLWrapper } from "drizzle-orm";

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

export function expiredAcceptedAssignmentSql(coordinator: Record<"phase" | "issueId" | "resultId" | "failureDetail", SQLWrapper>) {
  // Dot, Grok and Duet share the assignment journal. Identify the worker from
  // the failed run even when the agent has since changed providers.
  return sql`case when ${run.driverKind} in ('openai_dot_mcp', 'grok_bot_mcp', 'claude_duet_mcp')
    and ${run.status} = 'failed' and ${run.errorCode} = 'native_provider_terminal_failed'
    and ${coordinator.issueId} = ${run.nativeIssueId} and ${coordinator.phase} = 'terminal_failure'
    and ${coordinator.resultId} is null and coalesce(${coordinator.failureDetail}->>'successorRunId', '') = ''
    and ${coordinator.failureDetail}->>'originalFailureCode' = 'dot_assignment_expired'
    then (select ${run.driverKind} from ${dot}
      left join ${receipt} on ${receipt.assignmentId} = ${dot.id} and ${receipt.companyId} = ${dot.companyId}
        and ${receipt.bindingId} = ${dot.bindingId} and ${receipt.bindingGeneration} = ${dot.bindingGeneration}
        and ${receipt.kind} = 'authority_revoked' and ${receipt.references}->'externalStopConfirmed' = 'true'::jsonb
      where ${dot.companyId} = ${run.companyId} and ${dot.runId} = ${run.id}
      having count(*) = 1 and count(${receipt.id}) = 0 and bool_and(${dot.agentId} = ${run.agentId}
        and ${dot.status} = 'fenced' and ${dot.acceptedAt} is not null and ${dot.settledAt} is null))
    end`.mapWith(expiredMcpProvider);
}

export function expiredPickupProvider(driver: string | null, code: unknown): ExecutionProjection["pickupExpiredFor"] {
  if (code === "muse_assignment_expired" && driver === "muse_external") return "muse";
  if (code === "dot_assignment_expired") return expiredMcpProvider(driver);
}

function expiredMcpProvider(driver: string | null): TaskInterruptionPresentation["expiredAcceptedAssignment"] {
  if (driver === "openai_dot_mcp") return "openai_dot";
  if (driver === "grok_bot_mcp") return "grok_bot";
  if (driver === "claude_duet_mcp") return "claude_duet";
}
