import { and, eq } from "drizzle-orm";
import { agentTaskSessions, environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasAcknowledgedNativeRunStopReceipt } from "../acknowledged-native-stop.js";
import { RUN_CONTENT_DELETED_MARKER } from "../tool-access/connections/run-session-reset.js";
import { loadNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import type { NativeTaskSessionPublicationContext } from "./native-task-session-publication.js";
import { isSettledRemoteWarmControlState } from "./remote-warm-session-recovery.js";

export type StoppedSessionOutcome = "published" | "stop_unproven" | "turn_unsettled" | "session_not_retained"
  | "journal_unsettled" | "unsupported_task" | "superseded" | "session_row_missing" | "already_linked";

type Run = typeof heartbeatRuns.$inferSelect;
type Lease = typeof environmentLeases.$inferSelect;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The last checkpoint this run saved must show an ended turn with nothing waiting. */
function settledSnapshot(run: Run): { sessionId: string; displayId: string } | null {
  const snapshot = record(run.runnerProfileJson?.sessionCheckpoint), identity = record(snapshot.identity);
  const displayId = snapshot.providerSessionId ?? snapshot.sessionId;
  if (identity.companyId !== run.companyId || identity.agentId !== run.agentId || identity.issueId !== run.nativeIssueId
    || identity.runId !== run.id || typeof identity.sessionId !== "string" || identity.sessionId !== run.nativeSessionId
    || typeof displayId !== "string" || !displayId
    || record(snapshot.terminal).runTerminalState !== "cancelled" || snapshot.activeTurnId !== null
    // A provider turn can still follow a turn that waits for background work.
    || snapshot.awaitingProviderTurn === true || snapshot.goal != null
    || (Array.isArray(snapshot.pendingRuntimeRequests) && snapshot.pendingRuntimeRequests.length > 0)) return null;
  return { sessionId: identity.sessionId, displayId };
}

/** The provider reported that this run's task stopped and that its session state can resume. */
function sessionRetained(run: Run, leases: Lease[]): boolean {
  if (leases.length !== 1) return false;
  const [lease] = leases, metadata = record(lease!.metadata), identity = record(metadata.runnerTaskIdentity);
  return lease!.status === "released" && lease!.cleanupStatus === "success" && metadata.runnerTaskLease === true
    && metadata.runnerTaskExecutionStopped === true && metadata.runnerTaskSessionRetained === true
    && identity.runId === run.id && identity.sessionId === run.nativeSessionId && identity.runnerId === run.runnerInstanceId;
}

async function journalSettled(db: Db, run: Run): Promise<boolean> {
  const checkpoint = await loadNativeRunnerCheckpoint(db, { companyId: run.companyId, issueId: run.nativeIssueId!, runId: run.id })
    .catch(() => null);
  if (!checkpoint) return false;
  // The loader validated every record and returns them in sequence order.
  // Terminal evidence is at the end, so read events back only to the terminal.
  const { records } = checkpoint, read = (key: string) => record(JSON.parse(records.get(key)!));
  const keys = [...records.keys()], committedEvents: Record<string, unknown>[] = [];
  for (const key of keys.filter(key => key.startsWith("event:")).reverse()) {
    const event = read(key);
    committedEvents.unshift(event);
    if (event.eventType === "run.terminal") break;
  }
  const identity = record(record(read("header").state).identity);
  const control = { identity, commands: keys.filter(key => key.startsWith("command:")).map(read), committedEvents };
  return identity.runId === run.id && identity.normalizedSessionId === run.nativeSessionId
    && identity.runnerInstanceId === run.runnerInstanceId && isSettledRemoteWarmControlState(control, identity);
}

/**
 * Keeps the session of a task's first run when that run is stopped, so the
 * next message continues the conversation as it does after a later run.
 *
 * A finished run links its session through its accepted result. A stopped run
 * has none, so the link needs the evidence that the next run's resume will ask
 * for: an acknowledged Stop, an ended turn, a settled controller journal, and a
 * stopped task whose provider retained the session. The lease records the last
 * part, so call this after the lease is released. Any missing evidence leaves
 * the task without a link, and its next run starts a new session.
 */
export async function publishStoppedNativeSession(db: Db, runId: string,
  context: NativeTaskSessionPublicationContext): Promise<StoppedSessionOutcome> {
  // Read the journal before taking locks. Its run is terminal and its task is
  // stopped, so no writer can add to it.
  const [observed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).limit(1);
  if (!observed?.nativeIssueId || !hasAcknowledgedNativeRunStopReceipt(observed)) return "stop_unproven";
  if (!settledSnapshot(observed)) return "turn_unsettled";
  if (!await journalSettled(db, observed)) return "journal_unsettled";
  const companyId = observed.companyId, issueId = observed.nativeIssueId;
  return db.transaction(async tx => {
    // Same lock order as the checkpoint writer: coordinator, issue, run, task session.
    const [coordinator] = await tx.select().from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.runId, runId), eq(nativeRunFinalizations.companyId, companyId),
      eq(nativeRunFinalizations.issueId, issueId))).for("update").limit(1);
    const [issue] = await tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .for("no key update").limit(1);
    const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId),
      eq(heartbeatRuns.companyId, companyId))).for("update").limit(1);
    if (!run || run.status !== "cancelled" || run.runtimeMode !== "native" || !hasAcknowledgedNativeRunStopReceipt(run)
      || coordinator?.phase !== "terminal_failure" || coordinator.failureCode !== "native_retry_cancelled"
      || coordinator.resultId || coordinator.leaseOwner || coordinator.recoveryState) return "stop_unproven";
    const session = settledSnapshot(run);
    if (!session) return "turn_unsettled";
    // A conversation reset owns its own session generation.
    if (!issue || issue.conversationAgentId || context.taskKey !== issueId
      || record(run.resultJson)[RUN_CONTENT_DELETED_MARKER]) return "unsupported_task";
    if (issue.executionRunId && issue.executionRunId !== runId) return "superseded";
    const leases = await tx.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, runId)));
    if (!sessionRetained(run, leases)) return "session_not_retained";
    const [row] = await tx.select().from(agentTaskSessions).where(and(eq(agentTaskSessions.companyId, companyId),
      eq(agentTaskSessions.agentId, run.agentId), eq(agentTaskSessions.adapterType, context.adapterType),
      eq(agentTaskSessions.taskKey, context.taskKey))).for("update").limit(1);
    // The run created this row. Its absence can be a reset; never recreate it.
    if (!row) return "session_row_missing";
    if (row.lastRunId || row.sessionParamsJson?.sessionId) return "already_linked";
    if (!row.goalSourceId?.endsWith(`:${runId}`)) return "superseded";
    await tx.update(agentTaskSessions).set({
      sessionParamsJson: { ...context.sessionParamsJson, sessionId: session.sessionId },
      sessionDisplayId: session.displayId, lastRunId: runId, lastError: null, updatedAt: new Date(),
    }).where(eq(agentTaskSessions.id, row.id));
    return "published";
  });
}
