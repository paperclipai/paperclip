import { and, eq, gt, is, isNull, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { executeUnsafeSql, getUnsafeSqlClient } from "../prepared-statements.js";
import type { NativeSession } from "../../vendor/paperclip-runner/index.js";
import { canonicalProviderPackJson, type ProviderPackIdentity } from "./remote-provider-pack-verification.js";
import { assertNativeRunnerCheckpointOwner } from "./native-runner-checkpoint.js";
import { isTransientLockContention, postgresErrorCode } from "../transient-lock-contention.js";

type Selection = {
  admittedRunId: string;
  companyId: string;
  agentId: string;
  sessionId: string;
  runnerInstanceId: string;
  environmentLeaseId: string;
  providerPackDigest: string;
  opencodeProxySha256: string;
  sourceRevision: string;
};

export type NativeProviderPackAdmission = Omit<Selection, "admittedRunId" | "environmentLeaseId"> & {
  schema: "paperclip.native-provider-pack-admission.v1";
  stage: "session_admitted";
  authority: "core_verified_selection";
  runId: string;
  runnerEnvironmentLeaseId: string;
  inheritedFromRunId?: string;
};

const admitted = new WeakMap<NativeSession, Readonly<Selection>>();
const digest = /^sha256:[a-f0-9]{64}$/;
type NativeRunIdentity = ReturnType<NativeSession["identity"]>;

export type NativeProviderPackAdmissionRefusal = "session_identity_unavailable" | "session_identity_differs"
  | "source_state_pending" | "source_state_unknown" | "source_state_missing" | "receipt_missing"
  | "runner_instance_differs" | "environment_lease_differs" | "receipt_invalid";

export type NativeProviderPackAdmissionSource ={ runId: string; receipt: unknown; state: unknown; artifacts?: unknown };

export function nativeProviderPackAdmissionPending(admissionEpoch: string) {
  return { schema: "paperclip.native-provider-pack-admission-state.v1" as const, state: "pending" as const, admissionEpoch };
}

/** Called under the executor's claim lock, before provider admission. */
export function prepareNativeProviderPackAdmission(runId: string, profile: Record<string, unknown> | null | undefined, admissionEpoch: string) {
  const receipt = profile?.nativeProviderPackAdmission;
  let state = profile?.nativeProviderPackAdmissionState;
  const saved = profile?.nativeProviderPackAdmissionRecovery as Record<string, unknown> | null | undefined;
  const receiptDigest = receipt && typeof receipt === "object" && !Array.isArray(receipt)
    ? `sha256:${createHash("sha256").update(canonicalProviderPackJson(receipt)).digest("hex")}` : null;
  // A pending claim has not selected a different pack. It can carry forward
  // the exact verified proof that the previous claim captured under its lock.
  // Unknown state means selection was refused and must never regain that proof.
  if (admissionState(state, "pending")
    && saved?.schema === "paperclip.native-provider-pack-admission-recovery.v1"
    && Object.keys(saved).sort().join(",") === "receiptDigest,runId,schema,state"
    && saved.runId === runId && receiptDigest !== null && saved.receiptDigest === receiptDigest
    && verifiedState(saved.state)) state = saved.state;
  const recovery = receiptDigest !== null && verifiedState(state)
    ? { schema: "paperclip.native-provider-pack-admission-recovery.v1", runId, receiptDigest, state } : null;
  return {
    source: { runId, receipt, state, artifacts: profile?.nativeProviderArtifacts },
    patch: { nativeProviderPackAdmissionState: nativeProviderPackAdmissionPending(admissionEpoch),
      nativeProviderPackAdmissionRecovery: recovery },
  };
}

function verifiedState(value: unknown): boolean {
  return admissionState(value, "verified");
}

function admissionState(value: unknown, expected: "pending" | "verified"): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return Object.keys(state).sort().join(",") === "admissionEpoch,schema,state"
    && state.schema === "paperclip.native-provider-pack-admission-state.v1" && state.state === expected
    && typeof state.admissionEpoch === "string" && /^[a-f0-9-]{36}$/.test(state.admissionEpoch);
}

function rememberSelection(session: NativeSession, selected: Selection): boolean {
  const prior = admitted.get(session);
  if (prior && canonicalProviderPackJson(prior) === canonicalProviderPackJson({ ...selected, admittedRunId: prior.admittedRunId })) return true;
  admitted.set(session, Object.freeze(selected));
  return true;
}

export function rememberAdmittedNativeProviderPack(session: NativeSession, input: {
  identity: NativeRunIdentity;
  runnerInstanceId: string;
  environmentLeaseId: string;
  manifest: ProviderPackIdentity;
}): boolean {
  const unavailable = () => { admitted.delete(session); return false; };
  if (typeof session.identity !== "function") return unavailable();
  const actual = session.identity();
  if (canonicalProviderPackJson(actual) !== canonicalProviderPackJson(input.identity)) return unavailable();
  const proxy = input.manifest.payload.artifacts.opencodeProxy?.sha256;
  const revision = input.manifest.payload.runnerSourceRevision;
  if (!digest.test(input.manifest.digest)
    || input.manifest.digest !== `sha256:${createHash("sha256").update(canonicalProviderPackJson(input.manifest.payload)).digest("hex")}`
    || !digest.test(proxy ?? "") || !/^[a-f0-9]{40}$/.test(revision)
    || !input.runnerInstanceId || !input.environmentLeaseId) return unavailable();
  const selected: Selection = {
    admittedRunId: actual.runId,
    companyId: actual.companyId, agentId: actual.agentId, sessionId: actual.sessionId,
    runnerInstanceId: input.runnerInstanceId, environmentLeaseId: input.environmentLeaseId,
    providerPackDigest: input.manifest.digest, opencodeProxySha256: proxy!, sourceRevision: revision,
  };
  return rememberSelection(session, selected);
}

export async function rememberRecoveredNativeProviderPack(db: Db, session: NativeSession, input: {
  identity: NativeRunIdentity;
  sourceRunId: string;
  runnerInstanceId: string;
  environmentLeaseId: string;
  source?: NativeProviderPackAdmissionSource;
  /** Diagnostics only: names the check that refused the saved admission. */
  onRefused?: (reason: NativeProviderPackAdmissionRefusal) => void | Promise<void>;
}): Promise<boolean> {
  admitted.delete(session);
  const refuse = async (reason: NativeProviderPackAdmissionRefusal) => {
    try { await input.onRefused?.(reason); } catch { /* diagnostics never change admission */ }
    return false;
  };
  if (typeof session.identity !== "function") return refuse("session_identity_unavailable");
  if (canonicalProviderPackJson(session.identity()) !== canonicalProviderPackJson(input.identity)) return refuse("session_identity_differs");
  const source = input.source?.runId === input.sourceRunId ? input.source : (await db.select({
    receipt: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'nativeProviderPackAdmission'`,
    state: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'nativeProviderPackAdmissionState'`,
  }).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.sourceRunId), eq(heartbeatRuns.companyId, input.identity.companyId),
    eq(heartbeatRuns.agentId, input.identity.agentId), eq(heartbeatRuns.runtimeMode, "native"))).limit(1))[0];
  if (!verifiedState(source?.state)) {
    const state = source?.state && typeof source.state === "object" ? (source.state as Record<string, unknown>).state : undefined;
    return refuse(state === "pending" ? "source_state_pending" : state === "unknown" ? "source_state_unknown" : "source_state_missing");
  }
  const value = source?.receipt;
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("receipt_missing");
  const receipt = value as Record<string, unknown>;
  if (receipt.runnerInstanceId !== input.runnerInstanceId) return refuse("runner_instance_differs");
  if (receipt.runnerEnvironmentLeaseId !== input.environmentLeaseId) return refuse("environment_lease_differs");
  const keys = new Set(["schema", "stage", "authority", "companyId", "agentId", "runId", "sessionId", "runnerInstanceId",
    "runnerEnvironmentLeaseId", "providerPackDigest", "opencodeProxySha256", "sourceRevision", "inheritedFromRunId"]);
  if (Object.keys(receipt).some(key => !keys.has(key)) || receipt.schema !== "paperclip.native-provider-pack-admission.v1"
    || receipt.stage !== "session_admitted" || receipt.authority !== "core_verified_selection"
    || receipt.runId !== input.sourceRunId || receipt.companyId !== input.identity.companyId || receipt.agentId !== input.identity.agentId
    || receipt.sessionId !== input.identity.sessionId || receipt.runnerInstanceId !== input.runnerInstanceId
    || receipt.runnerEnvironmentLeaseId !== input.environmentLeaseId || !digest.test(String(receipt.providerPackDigest))
    || !digest.test(String(receipt.opencodeProxySha256)) || !/^[a-f0-9]{40}$/.test(String(receipt.sourceRevision))
    || (receipt.inheritedFromRunId !== undefined && (typeof receipt.inheritedFromRunId !== "string" || !receipt.inheritedFromRunId))) return refuse("receipt_invalid");
  return rememberSelection(session, { admittedRunId: String(receipt.inheritedFromRunId ?? receipt.runId),
    companyId: input.identity.companyId, agentId: input.identity.agentId, sessionId: input.identity.sessionId,
    runnerInstanceId: input.runnerInstanceId, environmentLeaseId: input.environmentLeaseId,
    providerPackDigest: String(receipt.providerPackDigest), opencodeProxySha256: String(receipt.opencodeProxySha256),
    sourceRevision: String(receipt.sourceRevision) });
}

export function admittedNativeProviderPack(session: NativeSession, identity: NativeRunIdentity): NativeProviderPackAdmission | null {
  const selected = admitted.get(session);
  if (!selected) return null;
  const actual = session.identity();
  if (canonicalProviderPackJson(actual) !== canonicalProviderPackJson(identity)
    || actual.companyId !== selected.companyId || actual.agentId !== selected.agentId || actual.sessionId !== selected.sessionId) return null;
  const { admittedRunId, environmentLeaseId, ...identityFields } = selected;
  return { schema: "paperclip.native-provider-pack-admission.v1", stage: "session_admitted",
    authority: "core_verified_selection", ...identityFields, runId: actual.runId, runnerEnvironmentLeaseId: environmentLeaseId,
    ...(admittedRunId === actual.runId ? {} : { inheritedFromRunId: admittedRunId }) };
}

type AdmissionInput = {
  session: NativeSession;
  identity: NativeRunIdentity;
  admissionEpoch: string;
  claim: { leaseOwner: string; attempt: number; controllerGeneration: number; controllerBootId: string };
  waitForClaim?: boolean;
};

/** Attempts of one admission write while its claim is contended. */
export const NATIVE_PROVIDER_PACK_ADMISSION_ATTEMPTS = 5;

export const nativeProviderPackAdmissionFailureCode = postgresErrorCode;

/**
 * Saves the session's verified provider-pack admission on its run row. A run
 * that waits for its claim retries a contended write: the runner's durable
 * checkpoint writes hold the same coordinator row, and on a loaded database one
 * can outlast a single lock wait. Each attempt is a new transaction that
 * re-proves the claim, the run and the admission epoch, so a retry never
 * admits anything the first attempt would have refused. Only contention is
 * retried; a stale claim still returns false and other errors still throw.
 */
export async function recordNativeProviderPackAdmission(db: Db, input: AdmissionInput): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await recordNativeProviderPackAdmissionOnce(db, input);
    } catch (error) {
      if (!input.waitForClaim || attempt >= NATIVE_PROVIDER_PACK_ADMISSION_ATTEMPTS
        || !isTransientLockContention(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
}

const FAST_ADMISSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pendingBackgroundAdmissions = new Map<string, Promise<void>>();

export function hasPendingNativeProviderPackAdmission(runId: string): boolean {
  return pendingBackgroundAdmissions.has(runId);
}

export async function settlePendingNativeProviderPackAdmission(runId: string): Promise<void> {
  const pending = pendingBackgroundAdmissions.get(runId);
  if (!pending) return;
  await pending.catch(() => undefined);
}

const FAST_RECORD_NATIVE_PROVIDER_PACK_ADMISSION_SQL = `
  with owner as (
    select run_id
    from native_run_finalizations
    where run_id = $1::uuid
      and company_id = $2::uuid
      and issue_id = $3::uuid
      and lease_owner = $4::text
      and attempt = $5::integer
      and controller_generation = $6::integer
      and controller_boot_id = $7::text
      and lease_expires_at > clock_timestamp()
      and phase = 'observed'
      and result_id is null
    for update nowait
  ), locked_run as (
    select
      id,
      runner_profile_json,
      (jsonb_typeof(runner_profile_json -> 'nativeProviderPackAdmissionState') = 'object'
        and runner_profile_json #>> '{nativeProviderPackAdmissionState,schema}' = 'paperclip.native-provider-pack-admission-state.v1'
        and runner_profile_json #>> '{nativeProviderPackAdmissionState,admissionEpoch}' = $9::text
        and (runner_profile_json #>> '{nativeProviderPackAdmissionState,state}') in ('pending', 'verified', 'unknown')
      ) as state_valid,
      coalesce(runner_profile_json #>> '{nativeProviderPackAdmissionState,state}', '') as current_state,
      (runner_profile_json -> 'nativeProviderPackAdmission' is not null
        and jsonb_typeof(runner_profile_json -> 'nativeProviderPackAdmission') <> 'null'
      ) as has_previous,
      (runner_profile_json -> 'nativeProviderPackAdmissionRecovery' is not null
        and jsonb_typeof(runner_profile_json -> 'nativeProviderPackAdmissionRecovery') <> 'null'
      ) as has_recovery
    from heartbeat_runs
    where id = $1::uuid
      and company_id = $2::uuid
      and agent_id = $8::uuid
      and native_issue_id = $3::uuid
      and runtime_mode = 'native'
      and status = 'running'
      and exists (select 1 from owner)
    for update
  ), decision as (
    select
      lr.id,
      lr.has_recovery,
      case
        when not lr.state_valid or lr.current_state = 'unknown' then 'refuse_no_write'
        when not $10::boolean then 'write_unknown'
        when not lr.has_previous and lr.current_state = 'pending' then 'write_verified'
        when not lr.has_previous and lr.current_state = 'verified' then 'write_unknown'
        else 'fallback'
      end as action
    from locked_run lr
  ), updated_run as (
    update heartbeat_runs r
    set
      runner_profile_json = coalesce(r.runner_profile_json, '{}'::jsonb) || (
        case
          when d.action = 'write_verified' and d.has_recovery then $13::jsonb
          when d.action = 'write_verified' then $14::jsonb
          when d.has_recovery then $11::jsonb
          else $12::jsonb
        end
      ),
      updated_at = $15::timestamptz
    from decision d
    where r.id = d.id
      and d.action in ('write_verified', 'write_unknown')
    returning d.action
  )
  select
    (select count(*)::int from owner) as owner_count,
    (select count(*)::int from locked_run) as run_count,
    coalesce((select action from decision limit 1), 'no_row') as action,
    (select count(*)::int from updated_run) as updated_count`;

async function recordNativeProviderPackAdmissionOnce(db: Db, input: AdmissionInput): Promise<boolean> {
  const receipt = admittedNativeProviderPack(input.session, input.identity);
  if (
    !input.waitForClaim &&
    !is(db, PgTransaction) &&
    FAST_ADMISSION_UUID_RE.test(input.identity.runId) &&
    FAST_ADMISSION_UUID_RE.test(input.identity.companyId) &&
    FAST_ADMISSION_UUID_RE.test(input.identity.issueId) &&
    FAST_ADMISSION_UUID_RE.test(input.identity.agentId)
  ) {
    const unsafeClient = getUnsafeSqlClient(db);
    if (unsafeClient) {
      const pendingBase = nativeProviderPackAdmissionPending(input.admissionEpoch);
      const unknownState = { ...pendingBase, state: "unknown" as const };
      const verifiedStatePatch = { ...pendingBase, state: "verified" as const };
      const runFastSql = () => executeUnsafeSql<{
        owner_count: number;
        run_count: number;
        action: string;
        updated_count: number;
      }>(unsafeClient, FAST_RECORD_NATIVE_PROVIDER_PACK_ADMISSION_SQL, [
        input.identity.runId,
        input.identity.companyId,
        input.identity.issueId,
        input.claim.leaseOwner,
        input.claim.attempt,
        input.claim.controllerGeneration,
        input.claim.controllerBootId,
        input.identity.agentId,
        input.admissionEpoch,
        receipt !== null,
        JSON.stringify({
          nativeProviderPackAdmissionRecovery: null,
          nativeProviderPackAdmissionState: unknownState,
        }),
        JSON.stringify({
          nativeProviderPackAdmissionState: unknownState,
        }),
        JSON.stringify({
          ...(receipt ? { nativeProviderPackAdmission: receipt } : {}),
          nativeProviderPackAdmissionRecovery: null,
          nativeProviderPackAdmissionState: verifiedStatePatch,
        }),
        JSON.stringify({
          ...(receipt ? { nativeProviderPackAdmission: receipt } : {}),
          nativeProviderPackAdmissionState: verifiedStatePatch,
        }),
        new Date().toISOString(),
      ]);
      if (receipt === null) {
        const prior = pendingBackgroundAdmissions.get(input.identity.runId) ?? Promise.resolve();
        const task = prior
          .catch(() => undefined)
          .then(async () => {
            await runFastSql();
          })
          .finally(() => {
            if (pendingBackgroundAdmissions.get(input.identity.runId) === task) {
              pendingBackgroundAdmissions.delete(input.identity.runId);
            }
          });
        pendingBackgroundAdmissions.set(input.identity.runId, task);
        void task.catch(() => undefined);
        return false;
      }
      const [fast] = await runFastSql();
      if (fast && fast.action !== "fallback") {
        if (fast.action === "write_verified") {
          return fast.updated_count === 1;
        }
        return false;
      }
    }
  }
  return db.transaction(async tx => {
    // Bounds every lock wait below, including the run-row lock. A run-event
    // append holds that row FOR UPDATE for milliseconds; NOWAIT there lost the
    // admission and then failed the run as admission_unverified.
    await tx.execute(sql`select set_config('lock_timeout', '1000ms', true)`);
    if (input.waitForClaim) {
      await assertNativeRunnerCheckpointOwner(tx, { companyId: input.identity.companyId,
        issueId: input.identity.issueId, runId: input.identity.runId, authorityRunId: input.identity.runId,
        bootId: input.claim.controllerBootId, leaseOwner: input.claim.leaseOwner,
        generation: input.claim.controllerGeneration }, false);
    }
    const [owner] = await tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.runId, input.identity.runId), eq(nativeRunFinalizations.companyId, input.identity.companyId),
      eq(nativeRunFinalizations.issueId, input.identity.issueId), eq(nativeRunFinalizations.leaseOwner, input.claim.leaseOwner),
      eq(nativeRunFinalizations.attempt, input.claim.attempt), eq(nativeRunFinalizations.controllerGeneration, input.claim.controllerGeneration),
      eq(nativeRunFinalizations.controllerBootId, input.claim.controllerBootId), gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
      eq(nativeRunFinalizations.phase, "observed"), isNull(nativeRunFinalizations.resultId),
    )).for("update", { noWait: true }).limit(1);
    if (!owner) return false;
    const [run] = await tx.select({ profile: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, input.identity.runId), eq(heartbeatRuns.companyId, input.identity.companyId),
      eq(heartbeatRuns.agentId, input.identity.agentId), eq(heartbeatRuns.nativeIssueId, input.identity.issueId),
      eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.status, "running"),
    )).for("update").limit(1);
    if (!run) return false;
    const current = run.profile?.nativeProviderPackAdmissionState as Record<string, unknown> | undefined;
    if (current?.schema !== "paperclip.native-provider-pack-admission-state.v1" || current.admissionEpoch !== input.admissionEpoch
      || !["pending", "verified", "unknown"].includes(String(current.state))) return false;
    if (current.state === "unknown") return false;
    const previous = run.profile?.nativeProviderPackAdmission;
    const unchanged = previous != null && receipt != null
      && canonicalProviderPackJson({ ...(previous as Record<string, unknown>), inheritedFromRunId: null })
        === canonicalProviderPackJson({ ...receipt, inheritedFromRunId: null });
    const superseded = previous != null && !unchanged && receipt != null && current.state === "pending"
      && receipt.inheritedFromRunId === undefined && run.profile?.nativeProviderArtifacts == null;
    const verified = receipt != null && (previous == null ? current.state === "pending" : unchanged || superseded);
    if (verified && current.state === "verified") return true;
    const patch = { ...(verified && (previous == null || superseded) ? { nativeProviderPackAdmission: receipt } : {}),
      ...(run.profile?.nativeProviderPackAdmissionRecovery != null ? { nativeProviderPackAdmissionRecovery: null } : {}),
      nativeProviderPackAdmissionState: { ...nativeProviderPackAdmissionPending(input.admissionEpoch), state: verified ? "verified" : "unknown" } };
    const saved = await tx.update(heartbeatRuns).set({
      runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
      updatedAt: new Date(),
    }).where(and(eq(heartbeatRuns.id, input.identity.runId), eq(heartbeatRuns.companyId, input.identity.companyId),
      eq(heartbeatRuns.agentId, input.identity.agentId), eq(heartbeatRuns.nativeIssueId, input.identity.issueId),
      eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.status, "running"),
    )).returning({ id: heartbeatRuns.id });
    return verified && saved.length === 1;
  });
}
