import { hasHermesGatewayTerminalStopProof } from "@paperclipai/hermes-paperclip-adapter/gateway/server";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { readProcessStartedAt } from "./hot-restart.js";
import { runProcessOwnerStamp } from "./native-runtime/native-owner-stamps.js";
import { proveOwnerGone } from "./owner-proof.js";
import { legacyControllerBootId } from "./legacy-controller-lease.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";
import { preparedStatement, preparedStatements } from "./prepared-statements.js";

const LOCAL_CONVERSATION_ADAPTER_TYPES = [
  "claude_local", "codex_local", "cursor", "gemini_local", "opencode_local",
  "pi_local", "grok_local", "kimi_local", "hermes_local",
] as const;

// These adapters accept a conversation turn. Retrying a process or webhook can
// replay the action itself, so those adapters retain their recovery contract.
export const CONVERSATION_ADAPTER_TYPES = [
  ...LOCAL_CONVERSATION_ADAPTER_TYPES,
  "hermes_gateway",
] as const;

export function isConversationAdapter(adapterType: string): boolean {
  return (CONVERSATION_ADAPTER_TYPES as readonly string[]).includes(adapterType);
}

/** Remote hermes_gateway runs have no local host PID; require adapter-confirmed stop proof. */
export function isConversationContinuationEligible(
  adapterType: string,
  resultJson: Record<string, unknown> | null | undefined,
): boolean {
  if (!isConversationAdapter(adapterType)) return false;
  if (adapterType === "hermes_gateway") return hasHermesGatewayTerminalStopProof(resultJson);
  return true;
}

export const CONVERSATION_CONTINUATION_POLICY = "continue_conversation_v1";

export function hasConversationContinuationPolicy(result: Record<string, unknown> | null | undefined): boolean {
  return result?.workspaceRestoreFailure !== "restore_unsafe_archive" && !hasRequiredWorkspaceRecovery(result) && result?.conversationContinuation === CONVERSATION_CONTINUATION_POLICY;
}

/** Persisted by the server when it claims the run, before remote provisioning. */
export function claimedAdapterType(run: Pick<typeof heartbeatRuns.$inferSelect, "runnerProfileJson">): string | null {
  const dispatch = run.runnerProfileJson?.adapterDispatch as Record<string, unknown> | undefined;
  return typeof dispatch?.adapterType === "string" ? dispatch.adapterType : null;
}

function conversationRunPredicate() {
  return or(
    inArray(sql`${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType'`, [...LOCAL_CONVERSATION_ADAPTER_TYPES]),
    sql`${heartbeatRuns.resultJson}->>'conversationContinuation' = ${CONVERSATION_CONTINUATION_POLICY}`,
    sql`exists (
      select 1 from ${heartbeatRunEvents}
      where ${heartbeatRunEvents.companyId} = ${heartbeatRuns.companyId}
        and ${heartbeatRunEvents.runId} = ${heartbeatRuns.id}
        and ${heartbeatRunEvents.eventType} = 'adapter.invoke'
        and ${inArray(sql`${heartbeatRunEvents.payload}->>'adapterType'`, [...LOCAL_CONVERSATION_ADAPTER_TYPES])}
    )`,
  );
}

/** Recovery must not infer the old adapter from the agent's mutable settings. */
export async function historicalAdapterType(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "runnerProfileJson">): Promise<string | null> {
  const selected = claimedAdapterType(run);
  if (selected) return selected;
  const [invocation] = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents)
    .where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      eq(heartbeatRunEvents.eventType, "adapter.invoke")))
    .orderBy(desc(heartbeatRunEvents.seq)).limit(1);
  const adapterType = invocation?.payload?.adapterType;
  return typeof adapterType === "string" ? adapterType : null;
}

export async function runUsedConversationAdapter(db: Db, run: typeof heartbeatRuns.$inferSelect): Promise<boolean> {
  if (run.resultJson?.workspaceRestoreFailure === "restore_unsafe_archive" || hasRequiredWorkspaceRecovery(run.resultJson)) return false;
  const adapterType = await historicalAdapterType(db, run);
  if (adapterType === "hermes_gateway") return hasHermesGatewayTerminalStopProof(run.resultJson);
  if (hasConversationContinuationPolicy(run.resultJson)) return true;
  return adapterType !== null && isConversationAdapter(adapterType);
}

/** Only immutable run evidence can retire a historical conversation hold.
 * An agent's current adapter can differ from the one that executed this run.
 * Missing evidence retains the hold; the current agent is never a fallback.
 */
export function conversationRecoveryActionPredicate() {
  return and(
    sql`${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation'`,
    sql`exists (
      select 1 from ${heartbeatRuns}
      where ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
        and ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`${issueRecoveryActions.evidence}->>'runId'`)}
        and ${or(
          eq(heartbeatRuns.nativeIssueId, issueRecoveryActions.sourceIssueId),
          and(isNull(heartbeatRuns.nativeIssueId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueRecoveryActions.sourceIssueId}::text`),
        )}
        and ${heartbeatRuns.runtimeMode} = 'legacy'
        and coalesce(${heartbeatRuns.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
        and coalesce(${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema', '') <> 'paperclip.workspace-restore-recovery.v1'
        and ${inArray(heartbeatRuns.status, ['failed', 'timed_out', 'interrupted', 'cancelled'])}
        and ${conversationRunPredicate()}
        and ${or(
          sql`${heartbeatRuns.resultJson}->>'conversationContinuation' = ${CONVERSATION_CONTINUATION_POLICY}`,
          eq(heartbeatRuns.status, "interrupted"),
          inArray(heartbeatRuns.errorCode, ["process_lost", "server_shutdown_interrupted", "execution_reconciliation_required"]),
          and(eq(heartbeatRuns.status, "cancelled"), sql`${heartbeatRuns.resultJson}->'executionCancellation'->>'state' = 'acknowledged'`),
          and(eq(heartbeatRuns.status, "cancelled"), sql`${heartbeatRuns.runtimeMode} = 'legacy'
            and ${heartbeatRuns.executionStage} = 'preparing'
            and ${heartbeatRuns.processPid} is null
            and ${heartbeatRuns.processGroupId} is null
            and ${heartbeatRuns.processStartedAt} is null
            and ${heartbeatRuns.nativeSessionId} is null
            and ${heartbeatRuns.nativeIssueId} is null
            and ${heartbeatRuns.sessionIdAfter} is null
            and ${heartbeatRuns.controllerBootId} is not null
            and ${heartbeatRuns.controllerBootId} <> ${legacyControllerBootId}
            and ${heartbeatRuns.controllerLeaseExpiresAt} <= clock_timestamp()
            and not exists (
              select 1 from ${environmentLeases}
              where ${environmentLeases.companyId} = ${heartbeatRuns.companyId}
                and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id}
                and (coalesce(${environmentLeases.provider}, '') <> 'local'
                  or ${environmentLeases.releasedAt} is null
                  or ${environmentLeases.status} = 'pending_cleanup'
                  or ${environmentLeases.cleanupStatus} = 'failed'
                  or ${environmentLeases.metadata}->>'pendingCleanupInFlight' = 'true')
            )
            and not exists (
              select 1 from ${heartbeatRunEvents}
              where ${heartbeatRunEvents.companyId} = ${heartbeatRuns.companyId}
                and ${heartbeatRunEvents.runId} = ${heartbeatRuns.id}
                and ${executionStartedEventPredicate()}
            )`),
        )}
    )`,
  );
}

/** OS liveness probes do not signal or stop the process. Unknown ownership holds. */
function processMayBeAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_CONVERSATION_ADAPTER_SET: ReadonlySet<string> = new Set(LOCAL_CONVERSATION_ADAPTER_TYPES);
const localConversationAdaptersSql = sql.join(
  LOCAL_CONVERSATION_ADAPTER_TYPES.map(adapterType => sql.raw(`'${adapterType}'`)),
  sql`, `,
);

export type ConversationOwnershipBlocker = {
  runId: string;
  agentId: string;
  cause: "execution_owner_active";
  nextAction: string;
};

type OwnershipCandidateRow = {
  id: string;
  agentId: string;
  createdAt?: Date;
  processPid: number | null;
  processGroupId: number | null;
  processStartedAt: Date | null;
  processHostHash: string | null;
  resultJson: Record<string, unknown> | null;
  activeLease: boolean;
};

const ownershipRecoveryLeasesStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: environmentLeases.id,
      companyId: environmentLeases.companyId,
      heartbeatRunId: environmentLeases.heartbeatRunId,
      provider: environmentLeases.provider,
      providerLeaseId: environmentLeases.providerLeaseId,
      releasedAt: environmentLeases.releasedAt,
      cleanupStatus: environmentLeases.cleanupStatus,
      status: environmentLeases.status,
      metadata: sql<Record<string, unknown> | null>`case when ${environmentLeases.metadata} is null then null else jsonb_build_object(
        'remoteExecutionTermination', ${environmentLeases.metadata}->'remoteExecutionTermination'
      ) end`,
    })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.companyId, sql.placeholder("companyId")),
      sql`${environmentLeases.heartbeatRunId} = any(${sql.placeholder("runIds")}::uuid[])`,
    ))
    .prepare("conv_ownership_recovery_leases"),
);

async function evaluateConversationOwnershipCandidates(
  db: Db,
  companyId: string,
  byIssue: ReadonlyMap<string, OwnershipCandidateRow[]>,
): Promise<Map<string, ConversationOwnershipBlocker>> {
  const result = new Map<string, ConversationOwnershipBlocker>();
  const recoveryLeaseRunIds = [...new Set(
    [...byIssue.values()].flatMap(list => list.flatMap(run => (hasRequiredWorkspaceRecovery(run.resultJson) ? [run.id] : []))),
  )];
  const leaseRows = recoveryLeaseRunIds.length
    ? await ownershipRecoveryLeasesStatement(db).execute({ companyId, runIds: recoveryLeaseRunIds })
    : [];
  const leasesByRun = new Map<string, typeof leaseRows>();
  for (const lease of leaseRows) {
    if (!lease.heartbeatRunId) continue;
    const list = leasesByRun.get(lease.heartbeatRunId) ?? [];
    list.push(lease);
    leasesByRun.set(lease.heartbeatRunId, list);
  }

  for (const [issueId, list] of byIssue) {
    for (const run of list) {
      if (hasRequiredWorkspaceRecovery(run.resultJson)) {
        const leases = leasesByRun.get(run.id) ?? [];
        const retainedIds = (run.resultJson!.workspaceRestoreRecovery as { leaseIds?: unknown }).leaseIds;
        const remoteLeases = leases.filter(lease => lease.provider !== "local");
        const remoteStopped = Array.isArray(retainedIds) && retainedIds.length > 0
          && retainedIds.every(id => typeof id === "string" && remoteLeases.some(lease =>
            lease.id === id && hasRemoteTerminationReceipt(lease)))
          && remoteLeases.every(hasRemoteTerminationReceipt);
        if (!remoteStopped) {
          result.set(issueId, {
            runId: run.id, agentId: run.agentId, cause: "execution_owner_active",
            nextAction: "The retained workspace environment has not confirmed that it stopped. Wait for cleanup before continuing this task.",
          });
          break;
        }
        // These PIDs came from the sandbox. A matching process on this host is
        // unrelated and must not hide the repair action or block a repaired task.
        // A separate local lease keeps the existing host process checks below.
        if (leases.every(lease => lease.provider !== "local")) continue;
      }
      let groupAlive = run.processGroupId !== null && processMayBeAlive(-run.processGroupId);
      let pidAlive = run.processPid !== null && processMayBeAlive(run.processPid);
      if (groupAlive && pidAlive && run.processGroupId === run.processPid && run.processStartedAt) {
        // A live group number can belong to a newer leader. Only the shared
        // owner proof can release both numbers. A lease is independent.
        const proof = await proveOwnerGone(runProcessOwnerStamp(run, "conversation_ownership"));
        if (proof.verdict === "gone" && proof.reason === "pid_reused") {
          pidAlive = false;
          groupAlive = false;
        }
      } else if (pidAlive && run.processStartedAt) {
        // A recycled PID cannot keep an old task blocked. An unreadable identity
        // stays conservative; the original process may still own execution.
        const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
        if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) pidAlive = false;
      }
      if (pidAlive || groupAlive || run.activeLease) {
        result.set(issueId, {
          runId: run.id,
          agentId: run.agentId,
          cause: "execution_owner_active",
          nextAction: pidAlive || groupAlive
            ? "The previous provider process is still running. Stop it before continuing this task."
            : "The previous execution has not released its environment lease. Wait for cleanup before continuing this task.",
        });
        break;
      }
    }
  }
  return result;
}

const ownershipResultJson = sql<Record<string, unknown> | null>`case when ${heartbeatRuns.resultJson} is null then null else jsonb_build_object(
  'conversationContinuation', ${heartbeatRuns.resultJson}->'conversationContinuation',
  'workspaceRestoreFailure', ${heartbeatRuns.resultJson}->'workspaceRestoreFailure',
  'workspaceRestoreRecovery', ${heartbeatRuns.resultJson}->'workspaceRestoreRecovery') end`;

type OwnershipCandidateShape = "single_uuid" | "multi_uuid" | "single_ctx" | "multi_ctx";

const ownershipCandidatesStatements = preparedStatements((db: Db, shape: OwnershipCandidateShape) => {
  const commonWhere = and(
    eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
    sql`${heartbeatRuns.runtimeMode} = 'legacy'`,
    sql`${heartbeatRuns.status} in ('failed', 'timed_out', 'interrupted', 'cancelled')`,
  );
  const directOwnershipSignal = or(
    isNotNull(heartbeatRuns.processPid),
    isNotNull(heartbeatRuns.processGroupId),
    sql`${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema' = 'paperclip.workspace-restore-recovery.v1'`,
  );
  const unsettledLeaseProbe = db
    .select({ present: sql<number>`1`.as("lease_present") })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.companyId, heartbeatRuns.companyId),
      eq(environmentLeases.heartbeatRunId, heartbeatRuns.id),
      or(
        isNull(environmentLeases.releasedAt),
        sql`${environmentLeases.status} = 'pending_cleanup'`,
        sql`${environmentLeases.cleanupStatus} = 'failed'`,
      ),
    ))
    .limit(1)
    .as("ownership_unsettled_lease");
  const baseFields = {
    id: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    createdAt: heartbeatRuns.createdAt,
    processPid: heartbeatRuns.processPid,
    processGroupId: heartbeatRuns.processGroupId,
    processStartedAt: heartbeatRuns.processStartedAt,
    processHostHash: heartbeatRuns.processHostHash,
    resultJson: ownershipResultJson.as("ownership_result_json"),
    claimedAdapterType: sql<string | null>`${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType'`.as("claimed_adapter_type"),
    activeLease: sql<boolean>`(${unsettledLeaseProbe.present} is not null)`.as("ownership_active_lease"),
  };
  const hasOwnershipSignal = or(directOwnershipSignal, isNotNull(unsettledLeaseProbe.present));

  const ctxIssueFilter = shape === "single_uuid" || shape === "single_ctx"
    ? sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${sql.placeholder("issueIdText")}`
    : sql`${heartbeatRuns.contextSnapshot}->>'issueId' = any(${sql.placeholder("issueIds")}::text[])`;
  const ctxBranch = db
    .select({ issueId: sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`.as("ownership_issue_id"), ...baseFields })
    .from(heartbeatRuns)
    .leftJoinLateral(unsettledLeaseProbe, sql`true`)
    .where(and(commonWhere, isNull(heartbeatRuns.nativeIssueId), ctxIssueFilter, hasOwnershipSignal));

  if (shape === "single_ctx" || shape === "multi_ctx") {
    return ctxBranch.prepare(`conv_ownership_candidates_${shape}`);
  }

  const nativeIssueFilter = shape === "single_uuid"
    ? eq(heartbeatRuns.nativeIssueId, sql.placeholder("issueId"))
    : sql`${heartbeatRuns.nativeIssueId} = any(${sql.placeholder("uuidIssueIds")}::uuid[])`;
  return unionAll(
    db.select({ issueId: sql<string>`${heartbeatRuns.nativeIssueId}::text`.as("ownership_issue_id"), ...baseFields })
      .from(heartbeatRuns)
      .leftJoinLateral(unsettledLeaseProbe, sql`true`)
      .where(and(commonWhere, nativeIssueFilter, hasOwnershipSignal)),
    ctxBranch,
  ).prepare(`conv_ownership_candidates_${shape}`);
});

const ownershipInvokeRunsStatement = preparedStatement((db: Db) =>
  db
    .selectDistinct({ runId: heartbeatRunEvents.runId })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, sql.placeholder("companyId")),
      sql`${heartbeatRunEvents.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
      sql`${heartbeatRunEvents.eventType} = 'adapter.invoke'`,
      sql`${heartbeatRunEvents.payload}->>'adapterType' in (${localConversationAdaptersSql})`,
    ))
    .prepare("conv_ownership_invoke_runs"),
);

/**
 * Batched terminal-conversation ownership check across multiple issues.
 * Shares `evaluateConversationOwnershipCandidates` with `getConversationOwnershipBlocker`
 * while avoiding Hashed SubPlan sequential scans over `environment_leases` or
 * `heartbeat_run_events` and excluding preparation-cancelled turns lacking ownership signals.
 */
export async function listConversationOwnershipBlockers(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
): Promise<Map<string, ConversationOwnershipBlocker>> {
  const uniqueIds = issueIds.length <= 1 ? [...issueIds] : [...new Set(issueIds)];
  const result = new Map<string, ConversationOwnershipBlocker>();
  if (!uniqueIds.length) return result;

  const uuidIssueIds = uniqueIds.filter(id => CANONICAL_UUID_RE.test(id));
  const rawCandidates = uuidIssueIds.length
    ? uniqueIds.length === 1
      ? await ownershipCandidatesStatements(db, "single_uuid").execute({
          companyId,
          issueId: uuidIssueIds[0]!,
          issueIdText: uniqueIds[0]!,
        })
      : await ownershipCandidatesStatements(db, "multi_uuid").execute({
          companyId,
          uuidIssueIds,
          issueIds: uniqueIds,
        })
    : uniqueIds.length === 1
      ? await ownershipCandidatesStatements(db, "single_ctx").execute({
          companyId,
          issueIdText: uniqueIds[0]!,
        })
      : await ownershipCandidatesStatements(db, "multi_ctx").execute({
          companyId,
          issueIds: uniqueIds,
        });
  if (!rawCandidates.length) return result;

  type OwnershipCandidate = (typeof rawCandidates)[number];
  const isDirectConversationRun = (row: OwnershipCandidate) =>
    (row.claimedAdapterType !== null && LOCAL_CONVERSATION_ADAPTER_SET.has(row.claimedAdapterType))
    || row.resultJson?.conversationContinuation === CONVERSATION_CONTINUATION_POLICY;
  const ambiguousRunIds = [...new Set(rawCandidates.flatMap(row => (isDirectConversationRun(row) ? [] : [row.id])))];
  const invokeRunIds = ambiguousRunIds.length
    ? new Set((await ownershipInvokeRunsStatement(db).execute({ companyId, runIds: ambiguousRunIds })).map(row => row.runId))
    : new Set<string>();
  const candidates = rawCandidates.filter(row => isDirectConversationRun(row) || invokeRunIds.has(row.id));
  if (!candidates.length) return result;

  const byIssue = new Map<string, OwnershipCandidate[]>();
  for (const candidate of candidates) {
    const list = byIssue.get(candidate.issueId) ?? [];
    list.push(candidate);
    byIssue.set(candidate.issueId, list);
  }
  for (const list of byIssue.values()) {
    list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
  }
  return evaluateConversationOwnershipCandidates(db, companyId, byIssue);
}

/** A terminal conversation row does not prove that its execution authority ended.
 * Other adapters keep their existing bootstrap and ownership protocols.
 */
export async function getConversationOwnershipBlocker(db: Db, companyId: string, issueId: string) {
  return (await listConversationOwnershipBlockers(db, companyId, [issueId])).get(issueId) ?? null;
}
