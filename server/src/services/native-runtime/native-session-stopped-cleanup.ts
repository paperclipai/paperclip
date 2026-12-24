import { nativeLeaseHolder, notifyNativeTokenLeaseClaimed } from "./native-token-lease-settlement.js";
import { releaseRetainedNativeSessionCleanup } from "../retained-native-session-cleanup-notifications.js";
import type { NativeCleanupOutcome } from "./retained-native-session-cleanup.js";
import { notifyNativeFinalizationWork } from "../native-finalization-notifications.js";
import { RUNNERD_CONTROL_PLANE_STATE_SCHEMAS } from "./native-bootstrap-proof.js";
import { stoppedCodexTurnIsTextOnly } from "./stopped-codex-turn.js";
import { readNativeLocalProcessStop, recordedLocalExecutionStopped, PRIOR_OWNER_FENCE_REFUSED, PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED, withReleasedNativeRunProcess } from "../native-local-process-stop.js";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { NativeSessionCleanupQuarantinedError, completeRetainedNativeSessionCleanup, completeTerminatedLocalNativeSessionCleanup, nativeSessionCleanupBlock, parseNativeExecutionInput, retainedRunnerdMaintenanceIsIdle, drainRetainedRunnerdMaintenanceOperations, settleRetainedRunnerdSession, validatePrpEvent, validatePrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import type { Db } from "@paperclipai/db";
import { and, desc, eq, gt, inArray, isNull, isNotNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { nativeSha256 } from "./canonical.js";
import { resolveValidLockedToolContractFingerprint } from "./native-session-resume.js";
import { verifyRetainedMaintenanceNoLaunch } from "./native-maintenance-no-launch.js";
import { activeNativeSessions } from "./native-session-registry.js";
import { ACPX_PROVIDER_STATE_SCHEMA, CLEANUP_ACTIVATION_FILE, CLEANUP_CANONICAL_FILES, RUNNERD_STATE_SCHEMA, appendRetainedNativeCleanupEvent, buildNativeProviderEnvironment, canonicalJson, cleanupArchiveRootIdentity, cleanupCanonicalVacancy, cleanupProcessAbsent, cleanupProviderHomeSnapshot, cleanupStateSnapshot, copyCleanupProviderHome, durableIdentityMatchesExecution, executingRunnerdSessionScopes, initializingSessionToolAuthorities, isSafeNativeStateDirectory, nativeSessionKey, nativeSessionScopeKey, readBoundedNativeFile, rebaseRetainedNativeCleanupProviderHome, record, retainedNativeCleanupJournalMatches, runnerProviderStateFilename, runnerdStateBase, scopedRunnerdStateRoot, scrubRunnerdQuarantineLaunchState, warmNativeSessions } from "./native-session-executor.js";

export function failedStartupRetired(attempt: unknown): boolean {
  if (attempt == null) return true;
  const startup = record(attempt);
  return startup.phase === "initialization_failed" && startup.directChildExitObserved === true &&
    cleanupProcessAbsent(startup.processId) &&
    (startup.processGroupId == null || cleanupProcessAbsent(startup.processGroupId));
}

/** The session's state root, or, when only the fence's quarantine holds it,
 * that one `identity_indeterminate` copy. Several copies are ambiguous. */
export function quarantinedOwnerStateRoot(scoped: string): string {
  if (existsSync(scoped)) return scoped;
  const quarantine = resolve(runnerdStateBase(), "quarantine");
  if (!isSafeNativeStateDirectory(quarantine)) return scoped;
  const copies = readdirSync(quarantine).filter(name => name.startsWith(`${basename(scoped)}.identity_indeterminate.`));
  return copies.length === 1 ? resolve(quarantine, copies[0]!) : scoped;
}

export async function verifyStoppedNativeSessionForContinuation(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "runtimeMode" |
    "status" | "finishedAt" | "nativeIssueId" | "nativeSessionId" | "runnerInstanceId" | "runnerProfileJson" |
    "errorCode" | "createdAt" | "processPid" | "processGroupId" | "processStartedAt">,
): Promise<{ evidence: Record<string, unknown>; retire: () => boolean } | null> {
  try {
    if (run.runtimeMode !== "native" || !["failed", "cancelled", "interrupted", "timed_out"].includes(run.status) ||
        !run.finishedAt || !run.nativeIssueId || !run.nativeSessionId || !run.runnerInstanceId) return null;
    const execution = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput);
    if (!(["codex", "acpx"] as string[]).includes(execution.provider.kind) ||
        execution.binding.runId !== run.id || execution.binding.companyId !== run.companyId ||
        execution.binding.agentId !== run.agentId || execution.binding.issueId !== run.nativeIssueId ||
        nativeSessionKey(execution) !== run.nativeSessionId) return null;
    const scope = nativeSessionScopeKey(execution);
    const idle = () => !activeNativeSessions.has(run.id) && !executingRunnerdSessionScopes.has(scope) &&
      !initializingSessionToolAuthorities.has(scope) && !warmNativeSessions.has(scope);
    if (!idle()) return null;
    const leases = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
    if (leases.some(lease => lease.provider !== "local" || !lease.releasedAt ||
        lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return null;
    // A run refused at the prior-owner fence moved the owner's state to
    // quarantine before it failed. That single exact copy is the owner's state.
    const root = quarantinedOwnerStateRoot(scopedRunnerdStateRoot(execution));
    const providerFile = runnerProviderStateFilename(execution);
    const snapshot = cleanupStateSnapshot(root, providerFile);
    const identity = record(snapshot.control.identity);
    let owner = run;
    let ownerExecution = execution;
    if (identity.runId !== run.id) {
      // Only a run refused before launch can stand in for the saved state's
      // owner: the cleanup quarantine or the prior-owner runner-state fence.
      const [fenced] = run.errorCode === "native_session_cleanup_quarantined" ? [] : await db.select({ id: heartbeatRunEvents.id })
        .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
          isNull(heartbeatRunEvents.sourceEventId), eq(heartbeatRunEvents.eventType, PRIOR_OWNER_FENCE_REFUSED))).limit(1);
      if ((run.errorCode !== "native_session_cleanup_quarantined" && !fenced) || typeof identity.runId !== "string") return null;
      const [started] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
        inArray(heartbeatRunEvents.eventType, [PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED,
          "session.started", "session.resumed", "session.reconciled"]))).limit(1);
      if (started) return null;
      const [retainedRow] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, identity.runId),
        eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.nativeIssueId, run.nativeIssueId),
        eq(heartbeatRuns.nativeSessionId, run.nativeSessionId), eq(heartbeatRuns.runnerInstanceId, run.runnerInstanceId),
      )).for("update", { noWait: true }).limit(1);
      const retained = retainedRow ? await withReleasedNativeRunProcess(db, retainedRow) : null;
      if (!retained || retained.runtimeMode !== "native" ||
          !["succeeded", "failed", "cancelled", "interrupted", "timed_out"].includes(retained.status) ||
          !retained.finishedAt || retained.finishedAt > run.createdAt ||
          retained.controllerLeaseExpiresAt && retained.controllerLeaseExpiresAt > new Date() ||
          // A run refused before launch (no launch event, checked above) and
          // with no process record owns no process: only the previous owner's
          // stop evidence below can certify the session. A source that does
          // carry a process identity must still match the owner's exactly.
          (run.processPid || run.processGroupId || run.processStartedAt) &&
            (!retained.processStartedAt || !run.processStartedAt ||
              retained.processStartedAt.getTime() !== run.processStartedAt.getTime() ||
              retained.processPid !== run.processPid || retained.processGroupId !== run.processGroupId)) return null;
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(and(
        eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.issueId, run.nativeIssueId),
        eq(nativeRunFinalizations.runId, retained.id),
      )).for("update", { noWait: true }).limit(1);
      if (!coordinator || !["committed", "terminal_failure"].includes(coordinator.phase) || coordinator.leaseOwner ||
          coordinator.nextAttemptAt || coordinator.recoveryState) return null;
      ownerExecution = parseNativeExecutionInput(record(retained.runnerProfileJson).nativeExecutionInput);
      if (ownerExecution.binding.runId !== retained.id || ownerExecution.binding.companyId !== run.companyId ||
          ownerExecution.binding.agentId !== run.agentId || ownerExecution.binding.issueId !== run.nativeIssueId ||
          nativeSessionScopeKey(ownerExecution) !== scope || ownerExecution.workspace.cwd !== execution.workspace.cwd) return null;
      const ownerLeases = await db.select().from(environmentLeases).where(and(
        eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, retained.id)));
      if (ownerLeases.some(lease => lease.provider !== "local" || !lease.releasedAt ||
          lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return null;
      owner = retained;
    }
    let stop = await readNativeLocalProcessStop(db, owner.companyId, owner.id);
    if (!stop && owner.processPid && owner.processPid > 1 && owner.processGroupId === owner.processPid &&
        await recordedLocalExecutionStopped(db, owner)) {
      stop = { processPid: owner.processPid, processGroupId: owner.processPid,
        ...(owner.processStartedAt ? { processStartedAt: owner.processStartedAt.toISOString() } : {}) };
    }
    const stopped = stop;
    if (!stopped || activeNativeSessions.has(owner.id)) return null;
    if (!durableIdentityMatchesExecution(identity, ownerExecution) || identity.runnerInstanceId !== owner.runnerInstanceId ||
        !["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"].every(key =>
          typeof identity[key] === "string" && identity[key] && snapshot.runner[key] === identity[key]) ||
        !Array.isArray(snapshot.control.committedEvents)) return null;
    // An incomplete provider launch can own a process that never emitted its
    // session identity. It cannot be certified from an earlier owner's receipt.
    if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(snapshot.control.schema)) ||
        snapshot.runner.schema !== RUNNERD_STATE_SCHEMA ||
        snapshot.provider.schema !== (execution.provider.kind === "codex" ? "paperclip.runner.codex-provider-state.v1" : ACPX_PROVIDER_STATE_SCHEMA) ||
        !["turn_active", "prepared", "suspended", "session_open"].includes(String(snapshot.provider.lifecycle)) ||
        !failedStartupRetired(snapshot.provider.startupAttempt)) return null;
    const pending = JSON.stringify([snapshot.runner.outbox, snapshot.provider.pendingEvents, snapshot.provider.queuedEvents]);
    if (/session\.(started|resumed|reconciled)/.test(pending)) return null;
    const events = snapshot.control.committedEvents.map(entry => record(record(record(entry).envelope).payload));
    const providerEvents = events.filter(event => ["session.started", "session.resumed", "session.reconciled"].includes(String(event.eventType)));
    if (!providerEvents.length) return null;
    const receipts = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, owner.id),
      eq(heartbeatRunEvents.sourceInstanceId, owner.runnerInstanceId!),
      inArray(heartbeatRunEvents.eventType, ["session.started", "session.resumed", "session.reconciled", "harness.diagnostic"])));
    const providerReceipts = receipts.filter(row => row.eventType !== "harness.diagnostic")
      .sort((a, b) => Number(a.sourceSeq) - Number(b.sourceSeq));
    if (providerReceipts.length !== providerEvents.length) return null;
    const providerPids = new Set<number>();
    for (const [index, event] of providerEvents.entries()) {
      const provider = record(event.payload);
      if (!validatePrpEvent(event).ok || event.sourceKind !== "runner" || event.sourceInstanceId !== owner.runnerInstanceId ||
          event.runId !== owner.id || event.normalizedSessionId !== run.nativeSessionId ||
          typeof provider.providerSessionId !== "string" || !provider.providerSessionId ||
          !cleanupProcessAbsent(provider.processId) || provider.processId === stopped.processPid) return null;
      if (event.eventType === "session.reconciled" &&
          (!providerPids.has(Number(provider.previousProcessId)) || !cleanupProcessAbsent(provider.previousProcessId))) return null;
      const receipt = providerReceipts[index];
      const durable = record(record(receipt?.payload).prpEvent);
      const durableProvider = record(durable.payload);
      if (!receipt || !validatePrpEvent(durable).ok || durable.sourceInstanceId !== event.sourceInstanceId ||
          durable.runId !== owner.id || durable.normalizedSessionId !== run.nativeSessionId ||
          // Normalized session-open receipts omit turn/item IDs. Those belong
          // to the durable runner identity checked above, not the open event.
          durable.sourceSeq !== receipt.sourceSeq || durable.eventType !== event.eventType ||
          receipt.eventType !== durable.eventType || receipt.sourceInstanceId !== durable.sourceInstanceId ||
          receipt.sourceEventId !== `${owner.runnerInstanceId}:${owner.id}:${durable.sourceSeq}` ||
          durable.sourceEventId !== receipt.sourceEventId ||
          receipt.sourcePayloadSha256 !== nativeSha256(durable) ||
          (durableProvider.processId !== undefined && durableProvider.processId !== provider.processId) ||
          (durableProvider.driverSessionId ?? durableProvider.providerSessionId) !== provider.providerSessionId) return null;
      providerPids.add(provider.processId);
    }
    // ACPX's sidecar is not its agent process. Include separately recorded
    // owners from both the durable journal and the independent DB/checkpoint.
    // Extra evidence can only add a stop requirement, never waive one.
    const owners: Record<string, unknown>[] = [record(record(run.runnerProfileJson?.sessionCheckpoint).process),
      record(record(owner.runnerProfileJson?.sessionCheckpoint).process),
      snapshot.provider, record(snapshot.provider.identity), record(snapshot.provider.descriptor)];
    for (const event of [...events, ...receipts.map(row => record(record(row.payload).prpEvent))]) {
      const payload = record(event.payload);
      if (["session.started", "session.resumed", "session.reconciled"].includes(String(event.eventType))) {
        owners.push(payload, record(payload.providerDescriptor), record(payload.providerIdentity), record(payload.runtimeIdentity));
      } else if (event.eventType === "harness.diagnostic" && payload.providerMethod === "acpx/process") {
        owners.push({ agentPid: payload.pid });
      }
    }
    for (const owner of owners) for (const key of [
      "processId", "process_id", "processGroupId", "providerPid", "codexPid", "sidecarPid", "agentPid", "agentProcessId",
    ]) {
      const pid = owner[key];
      if (pid === null || pid === undefined) continue;
      if (!cleanupProcessAbsent(pid)) return null;
      providerPids.add(pid);
    }
    const startup = record(snapshot.provider.startupAttempt);
    for (const pid of [startup.processId, startup.processGroupId]) if (pid != null) providerPids.add(pid as number);
    const unchanged = () => idle() && !activeNativeSessions.has(owner.id) && cleanupProcessAbsent(stopped.processPid) &&
      [...providerPids].every(cleanupProcessAbsent) && cleanupStateSnapshot(root, providerFile).fingerprint === snapshot.fingerprint;
    return {
      evidence: { schema: "paperclip.stopped_native_conversation.v1", runId: run.id,
        ownerRunId: owner.id,
        executionWorkspaceId: execution.binding.executionWorkspaceId, workspaceCwd: execution.workspace.cwd,
        nativeSessionId: run.nativeSessionId, runnerInstanceId: run.runnerInstanceId,
        processPid: stopped.processPid, providerPids: [...providerPids], stateFingerprint: snapshot.fingerprint },
      retire: () => {
        try { return unchanged() && [owner.id, run.id].every(runId => completeTerminatedLocalNativeSessionCleanup({
          companyId: run.companyId, runId, runnerInstanceId: run.runnerInstanceId!,
        })); } catch { return false; }
      },
    };
  } catch { return null; }
}

export function isCurrentLocalCodexToolContractFingerprint(fingerprint: unknown): boolean {
  return (
    resolveValidLockedToolContractFingerprint({
      executionTargetKind: "local", providerKind: "codex", lockedFingerprint: fingerprint,
    }) !== undefined
  );
}

/** Prove that a crashed local Codex turn ended without external effects. No provider
 * is launched and no retained state is rewritten. The successor must use a fresh
 * normalized session; the old directory remains available for investigation. */
export async function verifyStoppedNativeSessionForReplacement(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<{ evidence: Record<string, unknown>; retire: () => boolean } | null> {
  try {
    if (run.runtimeMode !== "native" || run.status !== "failed" || !run.finishedAt ||
        !run.nativeIssueId || !run.nativeSessionId || !run.runnerInstanceId) return null;
    const execution = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput);
    if (execution.provider.kind !== "codex" || execution.session.driverKind !== "codex_app_server" ||
        execution.binding.runId !== run.id || execution.binding.companyId !== run.companyId ||
        execution.binding.agentId !== run.agentId || execution.binding.issueId !== run.nativeIssueId ||
        nativeSessionKey(execution) !== run.nativeSessionId ||
        !isCurrentLocalCodexToolContractFingerprint(record(run.runnerProfileJson).nativeToolContractFingerprint)) return null;
    const scope = nativeSessionScopeKey(execution);
    const idle = () => !activeNativeSessions.has(run.id) && !executingRunnerdSessionScopes.has(scope) &&
      !initializingSessionToolAuthorities.has(scope) && !warmNativeSessions.has(scope);
    if (!idle()) return null;
    const leases = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
    if (leases.some(lease => lease.provider !== "local" || !lease.releasedAt)) return null;
    const stopped = await readNativeLocalProcessStop(db, run.companyId, run.id);
    if (!stopped) return null;
    const root = scopedRunnerdStateRoot(execution);
    const snapshot = cleanupStateSnapshot(root);
    const identity = record(snapshot.control.identity);
    if (!durableIdentityMatchesExecution(identity, execution) || identity.runnerInstanceId !== run.runnerInstanceId ||
        !["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"].every(key =>
          typeof identity[key] === "string" && identity[key] && snapshot.runner[key] === identity[key]) ||
        snapshot.runner.lifecycle !== "ready" || snapshot.provider.lifecycle !== "turn_active" ||
        record(snapshot.provider.config).provider !== "codex" || record(snapshot.provider.config).cwd !== execution.workspace.cwd ||
        !Array.isArray(snapshot.control.committedEvents) || !Array.isArray(snapshot.control.commands)) return null;
    const events = snapshot.control.committedEvents.map(entry => record(record(record(entry).envelope).payload));
    const providerEvent = events.filter(event => ["session.started", "session.resumed"].includes(String(event.eventType))).at(-1);
    const provider = record(providerEvent?.payload);
    const bound = (event: Record<string, unknown>) => validatePrpEvent(event).ok && event.sourceKind === "runner" &&
      event.sourceInstanceId === run.runnerInstanceId && event.runId === run.id &&
      event.normalizedSessionId === run.nativeSessionId && event.turnId === identity.turnId && event.itemId === identity.itemId;
    if (!providerEvent || !bound(providerEvent) || !cleanupProcessAbsent(provider.processId) ||
        provider.processId === stopped.processPid || typeof provider.providerSessionId !== "string" ||
        snapshot.provider.threadId !== provider.providerSessionId ||
        typeof snapshot.provider.activeProviderTurnId !== "string") return null;
    const receipts = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      eq(heartbeatRunEvents.sourceInstanceId, run.runnerInstanceId),
      inArray(heartbeatRunEvents.eventType, ["session.started", "session.resumed"]))).limit(2);
    const receipt = receipts.length === 1 ? receipts[0] : undefined;
    const durableEvent = record(record(receipt?.payload).prpEvent);
    // The persisted adapter enriches identity payloads with driverSessionId. Bind
    // the normalized and provider identities explicitly instead of comparing raw JSON.
    const durableProvider = record(durableEvent.payload);
    if (!receipt || !validatePrpEvent(durableEvent).ok || durableEvent.runId !== run.id ||
        durableEvent.sourceInstanceId !== run.runnerInstanceId || durableEvent.normalizedSessionId !== run.nativeSessionId ||
        receipt.sourceEventId !== `${run.runnerInstanceId}:${run.id}:${durableEvent.sourceSeq}` ||
        receipt.sourcePayloadSha256 !== nativeSha256(durableEvent) ||
        (durableProvider.processId !== undefined && durableProvider.processId !== provider.processId) ||
        (durableProvider.driverSessionId ?? durableProvider.providerSessionId) !== provider.providerSessionId) return null;
    const turnId = snapshot.provider.activeProviderTurnId;
    if (!snapshot.control.commands.map(record).some(command => command.type === "turn.start" && command.status === "completed" &&
        record(record(command.result).result).providerTurnId === turnId) ||
        !events.some(event => bound(event) && event.eventType === "turn.accepted" &&
          record(event.payload).providerTurnId === turnId && record(event.payload).providerSessionId === provider.providerSessionId)) return null;
    // Completion bookkeeping may precede the final answer. Its exact accepted
    // receipt is safe to preserve; arbitrary provider tools still prevent replay.
    const completedTaskControlCalls: Array<{ callId: string; input: unknown }> = [];
    for (const event of events.filter(event => event.eventType === "semantic_tool.input")) {
      const semantic = record(record(event.payload).semantic_tool);
      const correlation = record(semantic.correlation);
      if (!bound(event) || semantic.operationId !== "paperclip_finish" || semantic.phase !== "input" ||
          typeof semantic.callId !== "string" || !validatePrpStructuredRunResult(semantic.input).ok ||
          correlation.runId !== run.id || correlation.normalizedSessionId !== run.nativeSessionId ||
          correlation.turnId !== identity.turnId || correlation.itemId !== identity.itemId ||
          record(semantic.content).digest !== `sha256:${nativeSha256(semantic.input)}` ||
          !events.some(resultEvent => {
            const result = record(record(resultEvent.payload).semantic_tool);
            return bound(resultEvent) && resultEvent.eventType === "semantic_tool.result" &&
              result.operationId === semantic.operationId && result.callId === semantic.callId &&
              result.outcome === "succeeded" && result.operationReceiptId === `operation_${semantic.callId}` &&
              canonicalJson(result.correlation) === canonicalJson(semantic.correlation);
          }) || !snapshot.control.commands.map(record).some(command => {
            const payload = record(command.payload);
            return command.type === "semantic_tool.result" && command.status === "completed" &&
              payload.callId === semantic.callId && payload.operationId === semantic.operationId &&
              payload.sourceEventId === event.sourceEventId && payload.isError === false &&
              record(payload.result).success === true && canonicalJson(payload.input) === canonicalJson(semantic.input) &&
              canonicalJson(payload.correlation) === canonicalJson(semantic.correlation);
          })) return null;
      completedTaskControlCalls.push({ callId: semantic.callId, input: semantic.input });
    }
    if (completedTaskControlCalls.length > 1) return null;
    const pendingInventory = JSON.stringify([snapshot.runner.outbox, snapshot.provider.pendingEvents, snapshot.provider.queuedEvents]);
    if (/semantic_tool\.input|mcp_app\.tool_input|runtime\.input\.requested|runtime_request\.created/.test(pendingInventory) ||
        events.some(event => ["mcp_app.tool_input", "runtime.input.requested", "runtime_request.created"].includes(String(event.eventType)))) return null;
    if (snapshot.control.commands.map(record).some(command => command.status === "pending" &&
        !["turn.stop", "runner.drain", "runner.suspend"].includes(String(command.type)))) return null;
    const home = cleanupProviderHomeSnapshot(resolve(root, "codex-home"), false);
    const rollouts = home.entries.filter(entry => !entry.directory && entry.path.startsWith("sessions/") &&
      basename(entry.path).endsWith(`-${provider.providerSessionId}.jsonl`));
    if (rollouts.length !== 1 || rollouts[0]!.size > 32 * 1024 * 1024) return null;
    const rolloutPath = resolve(root, "codex-home", rollouts[0]!.path);
    const bytes = readBoundedNativeFile(rolloutPath, 32 * 1024 * 1024, "native_crash_inventory_unproven");
    // A partial final write is not a closed transcript.
    if (!bytes.toString("utf8").endsWith("\n")) return null;
    const rows = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    if (!stoppedCodexTurnIsTextOnly({ rows, threadId: provider.providerSessionId, turnId, cwd: execution.workspace.cwd ?? "", completedTaskControlCalls })) return null;
    const rolloutSha256 = nativeSha256(bytes.toString("utf8"));
    const evidence = { schema: "paperclip.stopped_text_turn.v1", runId: run.id, nativeSessionId: run.nativeSessionId,
      runnerInstanceId: run.runnerInstanceId, processPid: stopped.processPid, providerPid: provider.processId,
      providerSessionId: provider.providerSessionId, providerTurnId: turnId,
      stateFingerprint: snapshot.fingerprint, rolloutSha256,
      completedTaskControlCallIds: completedTaskControlCalls.map(call => call.callId) };
    return {
      evidence,
      retire: () => idle() && cleanupProcessAbsent(stopped.processPid) && cleanupProcessAbsent(provider.processId) &&
        cleanupStateSnapshot(root).fingerprint === snapshot.fingerprint &&
        nativeSha256(readBoundedNativeFile(rolloutPath, 32 * 1024 * 1024, "native_crash_inventory_unproven").toString("utf8")) === rolloutSha256 &&
        completeTerminatedLocalNativeSessionCleanup({ companyId: run.companyId, runId: run.id, runnerInstanceId: run.runnerInstanceId! }),
    };
  } catch { return null; }
}

export async function verifyStoppedNativeSessionForAutomaticReplacement(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<{ evidence: Record<string, unknown>; retire: () => boolean } | null> {
  const replacement = await verifyStoppedNativeSessionForReplacement(db, run);
  if (replacement || run.errorCode !== "native_session_cleanup_quarantined") return replacement;
  return verifyStoppedNativeSessionForContinuation(db, run);
}

export const SESSION_OPEN_EVENT_TYPES = ["session.started", "session.resumed", "session.reconciled"] as const;

/** This local run's exact runner process and group are durably recorded as
 * stopped (no later launch), and every provider process it recorded is gone.
 * Remote process IDs belong to another host, so remote runs never qualify. */
export async function provenStoppedOwnNativeSession(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "runtimeMode" | "runnerInstanceId" | "runnerProfileJson"
    | "processPid" | "processGroupId" | "processStartedAt">,
): Promise<{ processPid: number; processGroupId: number; providerPids: number[] } | null> {
  if (run.runtimeMode !== "native" || !run.runnerInstanceId || process.platform === "win32") return null;
  if (activeNativeSessions.has(run.id)) return null;
  const leases = await db.select({ provider: environmentLeases.provider }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
  if (leases.some(lease => lease.provider !== "local")) return null;
  // A finished run whose process fields were never cleared proves its stop
  // from the recorded launch identity instead (the same prover as above).
  const stopped = await readNativeLocalProcessStop(db, run.companyId, run.id)
    ?? (run.processPid && run.processPid > 1 && run.processGroupId === run.processPid
      && await recordedLocalExecutionStopped(db, run) ? { processPid: run.processPid, processGroupId: run.processPid } : null);
  if (!stopped) return null;
  const events = await db.select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload })
    .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
      inArray(heartbeatRunEvents.eventType, [...SESSION_OPEN_EVENT_TYPES, "harness.diagnostic"])));
  // Every recorded provider process identity, from the durable projection,
  // the saved checkpoint and the run's own raw runner journal. Codex session
  // opens carry the PID only in the raw journal; ACPX reports its sidecar in
  // a diagnostic. Extra identities can only add a stop requirement.
  const providerPids: unknown[] = [];
  const pidKeys = ["processId", "process_id", "pid", "processGroupId", "providerPid", "codexPid", "sidecarPid", "agentPid",
    "agentProcessId", "previousProcessId"];
  const collect = (...owners: unknown[]) => {
    for (const owner of owners) for (const key of pidKeys) {
      const value = record(owner)[key];
      if (value != null) providerPids.push(value);
    }
  };
  const collectSessionOpen = (payload: Record<string, unknown>) =>
    collect(payload, payload.runtimeIdentity, payload.providerDescriptor, payload.providerIdentity, payload.started);
  let sessionOpens = 0;
  for (const event of events) {
    const payload = record(record(record(event.payload).prpEvent).payload);
    if (event.eventType === "harness.diagnostic") {
      if (payload.providerMethod === "acpx/process") providerPids.push(payload.pid);
      if (payload.code === "acpx_process") {
        const details = record(payload.details);
        // A sidecar in its own group may leave its agent behind, which no record names.
        if (details.processGroupId != null) return null;
        providerPids.push(details.pid);
      }
      continue;
    }
    sessionOpens += 1;
    collectSessionOpen(payload);
  }
  const checkpoint = record(record(run.runnerProfileJson).sessionCheckpoint);
  collect(checkpoint.process);
  // Without a parseable execution input there is no raw journal to locate;
  // the projection and checkpoint above remain the evidence.
  let execution: NativeExecutionInput | null = null;
  try {
    execution = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput);
  } catch {
    execution = null;
  }
  // An existing journal that cannot be read may name a live provider, so it fails closed.
  try {
    const root = execution ? scopedRunnerdStateRoot(execution) : null;
    if (execution && root && existsSync(root)) {
      const snapshot = cleanupStateSnapshot(root, runnerProviderStateFilename(execution));
      if (record(snapshot.control.identity).runId === run.id) {
        collect(snapshot.provider, record(snapshot.provider).identity, record(snapshot.provider).startupAttempt);
        for (const entry of Array.isArray(snapshot.control.committedEvents) ? snapshot.control.committedEvents : []) {
          const event = record(record(record(entry).envelope).payload);
          if (!(SESSION_OPEN_EVENT_TYPES as readonly string[]).includes(String(event.eventType))) continue;
          sessionOpens += 1;
          collectSessionOpen(record(event.payload));
        }
      }
    }
  } catch {
    return null;
  }
  // A provider that opened a session but left no process identity cannot be proven gone.
  if (sessionOpens > 0 && providerPids.length === 0) return null;
  if (!providerPids.every(cleanupProcessAbsent)) return null;
  return { processPid: stopped.processPid, processGroupId: stopped.processGroupId, providerPids: providerPids as number[] };
}

export type CleanupGateOwner = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "runtimeMode"
  | "nativeIssueId" | "runnerInstanceId" | "runnerProfileJson" | "processPid" | "processGroupId" | "processStartedAt">;
// Runs the gate refused before launch also count toward this bound, so it is
// wide enough for a long refused-Retry history behind the owner.
export const CLEANUP_GATE_OWNER_SCAN_LIMIT = 50;

/**
 * A local session close can fail without proof that its runner suspended (for
 * example while the server was paused), which leaves an operator-required
 * cleanup gate in this process. It refuses every later session of the task:
 * the run's own same-run recovery, and a follow-up run for a new message.
 * The gate guards process ownership only. When the host proves that the
 * owner's exact runner process and group stopped, and every provider process
 * the owner recorded is gone, nothing can still own that session, so the gate
 * is retired before the next session is admitted.
 *
 * This never authorizes provider work: the caller's own recovery or admission
 * decision, made from durable records, still decides how the task continues.
 * Returns true when no operator-required gate blocks the task afterwards.
 */
export async function retireStoppedSessionCleanupGates(
  db: Db,
  input: { companyId: string; issueId: string; run?: CleanupGateOwner;
    /** Read-only: true when some finished owner of the task is proven stopped. Retires nothing. */
    preview?: boolean },
): Promise<boolean> {
  const blocked = () => nativeSessionCleanupBlock({ companyId: input.companyId, issueId: input.issueId }) === "operator_required";
  if (!blocked()) return true;
  const finished = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.nativeIssueId, input.issueId),
    eq(heartbeatRuns.runtimeMode, "native"), isNotNull(heartbeatRuns.finishedAt), isNotNull(heartbeatRuns.runnerInstanceId),
    inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out", "interrupted"]),
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(CLEANUP_GATE_OWNER_SCAN_LIMIT);
  const owners: CleanupGateOwner[] = [...(input.run ? [input.run] : []), ...finished.filter(row => row.id !== input.run?.id)];
  for (const owner of owners) {
    if (!blocked()) break;
    if (!owner.runnerInstanceId || owner.companyId !== input.companyId) continue;
    const stopped = await provenStoppedOwnNativeSession(db, owner);
    if (!stopped) continue;
    if (input.preview) return true;
    let retired = false;
    try {
      retired = completeTerminatedLocalNativeSessionCleanup({
        companyId: owner.companyId, runId: owner.id, runnerInstanceId: owner.runnerInstanceId,
      });
    } catch {
      continue;
    }
    // True also when this owner held no entry; record only a real release.
    if (!retired || blocked()) continue;
    await appendHeartbeatRunEvent(db, {
      companyId: owner.companyId, runId: owner.id, agentId: owner.agentId,
      eventType: "native.session_cleanup_gate_retired", stream: "system", level: "info",
      message: "The run's runner and provider processes are verified stopped, so its session cleanup gate was retired.",
      payload: { processPid: stopped.processPid, processGroupId: stopped.processGroupId, providerPids: stopped.providerPids },
    }).catch(() => undefined);
  }
  return !blocked();
}

/** Exact local cleanup only: the accepted result and original quarantine are
 * never rewritten. A failed/interrupted maintenance attempt is retained for
 * inspection, not retried from an older snapshot with unknown process owners. */
export async function reconcileRetainedNativeSessionCleanup(
  db: Db,
  input: { companyId: string; runId: string },
): Promise<NativeCleanupOutcome> {

  const outcome = await inspectRetainedNativeSessionCleanup(db, input)
    .finally(() => drainRetainedRunnerdMaintenanceOperations());
  if (outcome.status === "deferred" && outcome.waitFor === "maintenance_settlement") {
    releaseRetainedNativeSessionCleanup(db, input);
  }
  return outcome;
}

export async function inspectRetainedNativeSessionCleanup(
  db: Db,
  input: { companyId: string; runId: string },
): Promise<NativeCleanupOutcome> {
  const denied = () => new Error("native_cleanup_maintenance_unproven");
  const leaseOwner = `native-cleanup:${randomUUID()}`;
  let reservedScope: string | null = null;
  const releaseScope = () => {
    if (
      reservedScope &&
      executingRunnerdSessionScopes.get(reservedScope) === leaseOwner
    ) {
      executingRunnerdSessionScopes.delete(reservedScope);
    }
  };
  type CleanupClaim = {
    execution: NativeExecutionInput;
    run: typeof heartbeatRuns.$inferSelect;
    quarantine: string;
    root: string;
    emptyRoot: ReturnType<typeof cleanupCanonicalVacancy>;
    source: ReturnType<typeof cleanupStateSnapshot>;
    providerHome: ReturnType<typeof cleanupProviderHomeSnapshot>;
    sourceArchive: {
      intent: Record<string, unknown>;
      fromCanonical: boolean;
      completed: boolean;
    } | null;
    copySource: {
      directory: string;
      snapshot: ReturnType<typeof cleanupStateSnapshot>;
      requestId: string;
    } | null;
    providerPid: number;
    providerSessionId: string;
    identity: {
      runnerInstanceId: string;
      environmentLeaseId: string;
      runId: string;
      normalizedSessionId: string;
      turnId: string;
      itemId: string;
    };
    history: Array<Record<string, unknown>>;
  };
  type DeferredCleanup = Extract<NativeCleanupOutcome, { status: "deferred" }>;
  const defer = (waitFor: Exclude<DeferredCleanup["waitFor"], "lease_expiry">): DeferredCleanup => ({
    runId: input.runId, status: "deferred", waitFor,
  });
  let claim: CleanupClaim | DeferredCleanup | null = null;
  try {
    claim = await db.transaction(async (tx) => {
      const row = await tx
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, input.runId),
            eq(heartbeatRuns.companyId, input.companyId),
          ),
        )
        .for("update", { noWait: true })
        .limit(1)
        .then((rows) => rows[0]);
      const run = row
        ? await withReleasedNativeRunProcess(tx as unknown as Db, row)
        : row;
      if (
        !run ||
        run.runtimeMode !== "native" ||
        !run.nativeIssueId ||
        !run.nativeSessionId ||
        !run.runnerInstanceId ||
        !["succeeded", "failed"].includes(run.status) ||
        !run.finishedAt ||
        process.platform === "win32" ||
        !Number.isSafeInteger(run.processPid) || Number(run.processPid) <= 0 ||
        run.processGroupId !== run.processPid
      )
        return null;
      if (!cleanupProcessAbsent(run.processPid)) return defer("process_exit");
      const execution = parseNativeExecutionInput(
        record(run.runnerProfileJson).nativeExecutionInput,
      );
      const failure = record(record(run.resultJson).recoveredExecutionFailure);
      const errorCode = run.errorCode ?? failure.errorCode;
      const error = run.error ?? failure.error;
      if (
        !["adapter_failed", "provider_transport_failed"].includes(String(errorCode)) ||
        error !==
          "provider_transport_failed: runner did not durably suspend before checkpoint" ||
        execution.binding.companyId !== run.companyId ||
        execution.binding.agentId !== run.agentId ||
        execution.binding.issueId !== run.nativeIssueId ||
        execution.binding.runId !== run.id ||
        nativeSessionKey(execution) !== run.nativeSessionId ||
        execution.provider.kind !== "codex" ||
        execution.session.driverKind !== "codex_app_server" ||
        !isCurrentLocalCodexToolContractFingerprint(
          record(run.runnerProfileJson).nativeToolContractFingerprint,
        )
      )
        return null;
      const scope = nativeSessionScopeKey(execution);
      if (
        activeNativeSessions.has(run.id) ||
        executingRunnerdSessionScopes.has(scope) ||
        initializingSessionToolAuthorities.has(scope) ||
        warmNativeSessions.has(scope)
      )
        return defer("session_release");
      executingRunnerdSessionScopes.set(scope, leaseOwner);
      reservedScope = scope;
      const coordinator = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, run.id),
            eq(nativeRunFinalizations.companyId, run.companyId),
            eq(nativeRunFinalizations.issueId, run.nativeIssueId),
          ),
        )
        .for("update", { noWait: true })
        .limit(1)
        .then((rows) => rows[0]);
      if (
        !coordinator ||
        coordinator.phase !== "committed" ||
        !coordinator.resultId ||
        !coordinator.assessmentId ||
        !coordinator.decisionId ||
        coordinator.nextAttemptAt ||
        coordinator.recoveryHistory.some(
          (event) => event.kind === "native_cleanup_runner_epoch",
        )
      )
        return null;
      if (coordinator.leaseOwner && coordinator.leaseExpiresAt && coordinator.leaseExpiresAt > new Date()) {
        return { runId: input.runId, status: "deferred" as const, waitFor: "lease_expiry" as const, retryAt: coordinator.leaseExpiresAt };
      }
      const result = await tx
        .select()
        .from(nativeRunResults)
        .where(
          and(
            eq(nativeRunResults.id, coordinator.resultId),
            eq(nativeRunResults.runId, run.id),
            eq(nativeRunResults.companyId, run.companyId),
            eq(nativeRunResults.issueId, run.nativeIssueId),
          ),
        )
        .for("share", { noWait: true })
        .limit(1)
        .then((rows) => rows[0]);
      if (!result || result.schemaStatus !== "accepted") return null;
      const environment = await tx
        .select({ id: environmentLeases.id })
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.companyId, run.companyId),
            eq(environmentLeases.heartbeatRunId, run.id),
            inArray(environmentLeases.status, ["active", "pending_cleanup"]),
          ),
        )
        .limit(1);
      if (environment.length) return defer("environment_release");
      const root = scopedRunnerdStateRoot(execution);
      const maintenanceHistory = coordinator.recoveryHistory.filter(
        (event) => event.kind === "native_cleanup_maintenance",
      );
      const archiveHistory = coordinator.recoveryHistory.filter(
        (event) => event.kind === "native_cleanup_source_archive",
      );
      const parent = resolve(runnerdStateBase(), "quarantine");
      if (existsSync(parent) && !isSafeNativeStateDirectory(parent))
        return null;
      const entries = existsSync(parent) ? readdirSync(parent) : [];
      if (entries.length > 4096) return null;
      const candidates = entries.filter((name) =>
        name.startsWith(`${basename(root)}.identity_indeterminate.`),
      );
      let emptyRoot: ReturnType<typeof cleanupCanonicalVacancy> = null;
      let sourceDirectory: string;
      let quarantine: string;
      let sourceArchive: CleanupClaim["sourceArchive"] = null;
      const rootExists = !!lstatSync(root, { throwIfNoEntry: false });
      if (rootExists && !isSafeNativeStateDirectory(root)) return null;
      if (archiveHistory.length) {
        const prepared = archiveHistory[0]!;
        const archived = archiveHistory[1];
        if (
          maintenanceHistory.length ||
          archiveHistory.length > 2 ||
          prepared.version !== 1 ||
          prepared.phase !== "prepared" ||
          prepared.companyId !== run.companyId ||
          prepared.agentId !== run.agentId ||
          prepared.runId !== run.id ||
          prepared.nativeSessionId !== run.nativeSessionId ||
          prepared.runnerInstanceId !== run.runnerInstanceId ||
          prepared.stateKey !== basename(root) ||
          typeof prepared.requestId !== "string" ||
          !prepared.requestId.startsWith("native-cleanup:") ||
          typeof prepared.archiveName !== "string" ||
          prepared.archiveName.length > 192 ||
          basename(prepared.archiveName) !== prepared.archiveName ||
          !prepared.archiveName.startsWith(
            `${basename(root)}.identity_indeterminate.cleanup.`,
          ) ||
          typeof prepared.sourceFingerprint !== "string" ||
          !/^[0-9a-f]{64}$/.test(prepared.sourceFingerprint) ||
          typeof prepared.providerHomeFingerprint !== "string" ||
          !/^[0-9a-f]{64}$/.test(prepared.providerHomeFingerprint) ||
          (archived &&
            (archived.phase !== "archived" ||
              Object.entries(prepared).some(
                ([key, value]) =>
                  key !== "phase" &&
                  canonicalJson(archived[key]) !== canonicalJson(value),
              )))
        )
          return null;
        quarantine = resolve(parent, prepared.archiveName);
        if (rootExists) {
          if (archived || candidates.length || existsSync(quarantine))
            return null;
          sourceDirectory = root;
        } else {
          if (candidates.length !== 1 || candidates[0] !== prepared.archiveName)
            return null;
          sourceDirectory = quarantine;
        }
        sourceArchive = {
          intent: prepared,
          fromCanonical: rootExists,
          completed: !!archived,
        };
      } else if (rootExists && readdirSync(root).length) {
        if (maintenanceHistory.length || candidates.length) return null;
        sourceDirectory = root;
        quarantine = resolve(
          parent,
          `${basename(root)}.identity_indeterminate.cleanup.${randomUUID()}`,
        );
        sourceArchive = {
          intent: {},
          fromCanonical: true,
          completed: false,
        };
      } else {
        // A refused successor may create only the directory before admission
        // fails. Inventory that exact empty inode, never replace another owner.
        emptyRoot = cleanupCanonicalVacancy(root);
        if (candidates.length !== 1) return null;
        quarantine = resolve(parent, candidates[0]!);
        sourceDirectory = quarantine;
      }
      const archiveRootIdentity = sourceArchive
        ? cleanupArchiveRootIdentity(sourceDirectory)
        : null;
      if (sourceArchive) {
        const scopeEntries = readdirSync(runnerdStateBase());
        if (
          scopeEntries.length > 4096 ||
          scopeEntries.some((name) =>
            name.startsWith(`${basename(root)}.cleanup-`),
          )
        )
          return null;
      }
      const source = cleanupStateSnapshot(sourceDirectory);
      const identity = record(source.control.identity);
      if (
        !durableIdentityMatchesExecution(identity, execution) ||
        identity.runnerInstanceId !== run.runnerInstanceId ||
        ![
          "runnerInstanceId",
          "environmentLeaseId",
          "runId",
          "normalizedSessionId",
          "turnId",
          "itemId",
        ].every(
          (key) =>
            typeof identity[key] === "string" &&
            identity[key] &&
            source.runner[key] === identity[key],
        ) ||
        source.runner.lifecycle !== "ready" ||
        source.provider.lifecycle !== "turn_active" ||
        record(source.provider.config).provider !== "codex" ||
        record(source.provider.config).command !== "codex" ||
        record(source.provider.config).cwd !== execution.workspace.cwd ||
        !Array.isArray(source.control.committedEvents)
      )
        return null;
      const providerEvents = source.control.committedEvents
        .map((entry) => record(record(record(entry).envelope).payload))
        .filter((event) =>
          ["session.started", "session.resumed"].includes(
            String(event.eventType),
          ),
        );
      const providerEvent = providerEvents.at(-1);
      const provider = record(providerEvent?.payload);
      if (
        !providerEvent ||
        !validatePrpEvent(providerEvent).ok ||
        providerEvent.sourceKind !== "runner" ||
        providerEvent.turnId !== identity.turnId ||
        providerEvent.itemId !== identity.itemId ||
        !Number.isSafeInteger(provider.processId) || Number(provider.processId) <= 0 ||
        typeof provider.providerSessionId !== "string" ||
        source.provider.threadId !== provider.providerSessionId ||
        providerEvent.runId !== run.id ||
        providerEvent.sourceInstanceId !== run.runnerInstanceId ||
        providerEvent.normalizedSessionId !== run.nativeSessionId ||
        typeof providerEvent.sourceEventId !== "string"
      )
        return null;
      if (!cleanupProcessAbsent(provider.processId)) return defer("process_exit");
      const persisted = await tx
        .select()
        .from(heartbeatRunEvents)
        .where(
          and(
            eq(heartbeatRunEvents.runId, run.id),
            eq(heartbeatRunEvents.companyId, run.companyId),
            or(
              and(
                eq(heartbeatRunEvents.sourceInstanceId, run.runnerInstanceId),
                inArray(heartbeatRunEvents.eventType, [
                  "session.started",
                  "session.resumed",
                ]),
              ),
              sql`${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'control_plane'`,
            ),
          ),
        )
        .limit(20);
      if (
        persisted.length >= 20 ||
        !retainedNativeCleanupJournalMatches({
          run,
          execution,
          accepted: result,
          control: source.control,
          providerSessionId: provider.providerSessionId,
          providerAccountSessionId:
            typeof provider.providerAccountSessionId === "string"
              ? provider.providerAccountSessionId
              : null,
          persistedEvents: persisted,
        })
      )
        return null;
      let copySource: {
        directory: string;
        snapshot: ReturnType<typeof cleanupStateSnapshot>;
        requestId: string;
      } | null = null;
      const providerHome = cleanupProviderHomeSnapshot(
        resolve(sourceDirectory, "codex-home"),
        true,
      );
      if (sourceArchive) {
        if (archiveHistory.length) {
          if (
            sourceArchive.intent.sourceFingerprint !== source.fingerprint ||
            sourceArchive.intent.providerHomeFingerprint !==
              providerHome.fingerprint ||
            canonicalJson(sourceArchive.intent.rootIdentity) !==
              canonicalJson(archiveRootIdentity)
          )
            return null;
        } else {
          sourceArchive.intent = {
            kind: "native_cleanup_source_archive",
            version: 1,
            phase: "prepared",
            requestId: leaseOwner,
            companyId: run.companyId,
            agentId: run.agentId,
            runId: run.id,
            nativeSessionId: run.nativeSessionId,
            runnerInstanceId: run.runnerInstanceId,
            stateKey: basename(root),
            archiveName: basename(quarantine),
            rootIdentity: archiveRootIdentity,
            sourceFingerprint: source.fingerprint,
            providerHomeFingerprint: providerHome.fingerprint,
          };
        }
      }
      if (maintenanceHistory.length) {
        if (
          maintenanceHistory.length !== 2 ||
          typeof maintenanceHistory[0]?.requestId !== "string"
        )
          return null;
        const priorRequestId = maintenanceHistory[0].requestId;
        const scopeEntries = readdirSync(runnerdStateBase());
        if (scopeEntries.length > 4096) return null;
        const attemptedNames = scopeEntries.filter((name) =>
          name.startsWith(`${basename(root)}.cleanup-`),
        );
        if (attemptedNames.length !== 1) return null;
        const directory = resolve(runnerdStateBase(), attemptedNames[0]!);
        if (lstatSync(resolve(directory, CLEANUP_ACTIVATION_FILE), { throwIfNoEntry: false })) return null;
        if (!retainedRunnerdMaintenanceIsIdle(directory)) return defer("maintenance_settlement");
        const attempted = cleanupStateSnapshot(directory);
        const receipts = await tx
          .select()
          .from(heartbeatRunEvents)
          .where(
            and(
              eq(heartbeatRunEvents.companyId, run.companyId),
              eq(heartbeatRunEvents.runId, run.id),
              eq(heartbeatRunEvents.eventType, "native.cleanup.event"),
              eq(
                heartbeatRunEvents.sourceInstanceId,
                `${run.runnerInstanceId}:cleanup:${priorRequestId}`,
              ),
            ),
          )
          .limit(513);
        if (
          receipts.length > 512 ||
          !verifyRetainedMaintenanceNoLaunch({
            companyId: run.companyId,
            agentId: run.agentId,
            identity: identity as {
              runnerInstanceId: string;
              environmentLeaseId: string;
              runId: string;
              normalizedSessionId: string;
              turnId: string;
              itemId: string;
            },
            original: source,
            attempted,
            requestId: priorRequestId,
            requestHistory: coordinator.recoveryHistory,
            receipts,
            now: new Date(),
          })
        )
          return null;
        copySource = {
          directory,
          snapshot: attempted,
          requestId: priorRequestId,
        };
      }
      const history = [
        ...coordinator.recoveryHistory,
        ...(sourceArchive
          ? archiveHistory.length
            ? []
            : [sourceArchive.intent]
          : [
              {
                kind: "native_cleanup_maintenance",
                version: 1,
                phase: "started",
                requestId: leaseOwner,
                sourceFingerprint:
                  copySource?.snapshot.fingerprint ?? source.fingerprint,
                ...(copySource
                  ? {
                      originalFingerprint: source.fingerprint,
                      copiedFromRequestId: copySource.requestId,
                      copiedFromStagingName: basename(copySource.directory),
                    }
                  : {}),
                startedAt: new Date().toISOString(),
              },
            ]),
      ];
      await notifyNativeTokenLeaseClaimed(tx, { companyId: run.companyId, runId: run.id });
      await tx
        .update(nativeRunFinalizations)
        .set({
          leaseOwner,
          leaseExpiresAt: new Date(Date.now() + 60_000),
          // This process, bound to the token (shared ownership path).
          leaseHolder: nativeLeaseHolder(leaseOwner),
          recoveryHistory: history,
          updatedAt: new Date(),
        })
        .where(eq(nativeRunFinalizations.runId, run.id));
      return {
        execution,
        run,
        quarantine,
        root,
        emptyRoot,
        source,
        providerHome,
        sourceArchive,
        copySource,
        providerPid: provider.processId,
        providerSessionId: provider.providerSessionId,
        identity: identity as {
          runnerInstanceId: string;
          environmentLeaseId: string;
          runId: string;
          normalizedSessionId: string;
          turnId: string;
          itemId: string;
        },
        history,
      };
    });
  } catch (error) {
    releaseScope();

    const code = record(error).code;
    if (error instanceof SyntaxError || code === "native_execution_input_invalid"
      || code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP"
      || (error instanceof Error && ["native_cleanup_maintenance_unproven", "native_state_file_changed"].includes(error.message))) {
      return { status: "not_eligible", runId: input.runId };
    }
    throw error;
  }
  if (!claim) {
    releaseScope();
    return { status: "not_eligible", runId: input.runId };
  }
  if ("status" in claim) {
    releaseScope();
    return claim;
  }
  const owned = claim;
  let stagingDirectory: string | null = null;
  let maintenanceStarted = !owned.sourceArchive;
  const archiveReference = owned.sourceArchive
    ? { sourceArchiveRequestId: owned.sourceArchive.intent.requestId }
    : {};
  const assertLease = async () => {
    const lease = await db
      .select({ runId: nativeRunFinalizations.runId })
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.runId, owned.run.id),
          eq(nativeRunFinalizations.companyId, owned.run.companyId),
          eq(nativeRunFinalizations.phase, "committed"),
          eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
        ),
      )
      .limit(1);
    if (
      !lease.length ||
      !reservedScope ||
      executingRunnerdSessionScopes.get(reservedScope) !== leaseOwner ||
      !cleanupProcessAbsent(owned.run.processPid) ||
      !cleanupProcessAbsent(owned.providerPid)
    )
      throw denied();
  };
  const authorize = async () => {
    await assertLease();
    if (
      cleanupStateSnapshot(owned.quarantine).fingerprint !==
        owned.source.fingerprint ||
      cleanupProviderHomeSnapshot(
        resolve(owned.quarantine, "codex-home"),
        false,
      ).metadataFingerprint !== owned.providerHome.metadataFingerprint ||
      (owned.copySource &&
        (!retainedRunnerdMaintenanceIsIdle(owned.copySource.directory) ||
          cleanupStateSnapshot(owned.copySource.directory).fingerprint !==
            owned.copySource.snapshot.fingerprint ||
          lstatSync(
            resolve(owned.copySource.directory, CLEANUP_ACTIVATION_FILE),
            { throwIfNoEntry: false },
          ))) ||
      canonicalJson(cleanupCanonicalVacancy(owned.root)) !==
        canonicalJson(owned.emptyRoot)
    )
      throw denied();
  };
  const appendMaintenanceHistory = async (entry: Record<string, unknown>) => {
    const history = await db.transaction(async (tx) => {
      const current = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.companyId, owned.run.companyId),
            eq(nativeRunFinalizations.phase, "committed"),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
            gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (!current || current.leaseOwner !== leaseOwner) throw denied();
      const next = [
        ...current.recoveryHistory,
        {
          ...entry,
          ...(entry.kind === "native_cleanup_source_archive"
            ? {}
            : archiveReference),
        },
      ];
      await tx
        .update(nativeRunFinalizations)
        .set({ recoveryHistory: next, updatedAt: new Date() })
        .where(eq(nativeRunFinalizations.runId, owned.run.id));
      return next;
    });
    owned.history = history;
  };
  try {
    if (owned.sourceArchive) {
      const archive = owned.sourceArchive;
      await assertLease();
      const sourceDirectory = archive.fromCanonical
        ? owned.root
        : owned.quarantine;
      if (
        canonicalJson(cleanupArchiveRootIdentity(sourceDirectory)) !==
          canonicalJson(archive.intent.rootIdentity) ||
        cleanupStateSnapshot(sourceDirectory).fingerprint !==
          owned.source.fingerprint ||
        cleanupProviderHomeSnapshot(
          resolve(sourceDirectory, "codex-home"),
          true,
        ).fingerprint !== owned.providerHome.fingerprint ||
        (archive.fromCanonical
          ? existsSync(owned.quarantine)
          : existsSync(owned.root))
      )
        throw denied();
      if (archive.fromCanonical) {
        const parent = dirname(owned.quarantine);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        if (!isSafeNativeStateDirectory(parent)) throw denied();
        // Preserve the original inode and every byte. In particular, do not
        // invoke ordinary quarantine scrubbing on this evidence-only archive.
        renameSync(owned.root, owned.quarantine);
        archive.fromCanonical = false;
      }
      const archivedHome = cleanupProviderHomeSnapshot(
        resolve(owned.quarantine, "codex-home"),
        true,
      );
      if (
        cleanupStateSnapshot(owned.quarantine).fingerprint !==
          owned.source.fingerprint ||
        archivedHome.fingerprint !== owned.providerHome.fingerprint ||
        canonicalJson(cleanupArchiveRootIdentity(owned.quarantine)) !==
          canonicalJson(archive.intent.rootIdentity) ||
        existsSync(owned.root)
      )
        throw denied();
      owned.providerHome = archivedHome;
      if (!archive.completed) {
        await appendMaintenanceHistory({
          ...archive.intent,
          phase: "archived",
        });
        archive.completed = true;
      }
      await authorize();
      await appendMaintenanceHistory({
        kind: "native_cleanup_maintenance",
        version: 1,
        phase: "started",
        requestId: leaseOwner,
        sourceFingerprint: owned.source.fingerprint,
        startedAt: new Date().toISOString(),
      });
      maintenanceStarted = true;
    }
    await authorize();
    const copy = mkdtempSync(
      resolve(runnerdStateBase(), `${basename(owned.root)}.cleanup-`),
    );
    stagingDirectory = copy;
    chmodSync(copy, 0o700);
    for (const folder of ["runner", "control-plane"])
      mkdirSync(resolve(copy, folder), { mode: 0o700 });
    for (const file of CLEANUP_CANONICAL_FILES) {
      copyFileSync(
        resolve(owned.copySource?.directory ?? owned.quarantine, file),
        resolve(copy, file),
        constants.COPYFILE_EXCL,
      );
      chmodSync(resolve(copy, file), 0o600);
    }
    copyCleanupProviderHome(
      resolve(owned.quarantine, "codex-home"),
      resolve(copy, "codex-home"),
      owned.providerHome,
    );
    rebaseRetainedNativeCleanupProviderHome(
      resolve(copy, "codex-home"),
      resolve(owned.root, "codex-home"),
      owned.providerSessionId,
      "staging",
    );
    await authorize();
    await appendMaintenanceHistory({
      kind: "native_cleanup_maintenance",
      version: 1,
      phase: "staged",
      requestId: leaseOwner,
      sourceFingerprint:
        owned.copySource?.snapshot.fingerprint ?? owned.source.fingerprint,
      stagingName: basename(copy),
      providerHomeFingerprint: owned.providerHome.fingerprint,
      providerHomeBytes: owned.providerHome.bytes,
      stagedProviderHomeFingerprint: cleanupProviderHomeSnapshot(
        resolve(copy, "codex-home"),
        true,
      ).fingerprint,
    });
    const proof = await settleRetainedRunnerdSession({
      requestId: leaseOwner,
      binding: {
        companyId: owned.run.companyId,
        issueId: owned.run.nativeIssueId!,
        agentId: owned.run.agentId,
        runId: owned.run.id,
        sessionId: owned.run.nativeSessionId!,
      },
      identity: owned.identity,
      backend: { kind: "runner", name: "codex_app_server" },
      stateDirectory: copy,
      activationDirectory: owned.root,
      sourceFingerprint:
        owned.copySource?.snapshot.fingerprint ?? owned.source.fingerprint,
      providerSessionId: owned.providerSessionId,
      originalRunnerPid: owned.run.processPid!,
      originalProviderPid: owned.providerPid,
      // The control-only provider resume still needs normal host discovery
      // and auth-file lookup. Inherit only the existing host allowlist.
      environment: buildNativeProviderEnvironment(
        {},
        process.env,
        owned.execution.workspace.cwd ?? undefined,
      ),
      authorize,
      recordEpoch: async (receipt: any) => {
        if (receipt.requestId !== leaseOwner || receipt.stateDirectory !== copy)
          throw denied();
        await appendMaintenanceHistory({
          kind: "native_cleanup_runner_epoch",
          version: 1,
          ...receipt,
        });
      },
      appendEvent: async (event: any) => {
        await appendRetainedNativeCleanupEvent(db, {
          companyId: owned.run.companyId,
          agentId: owned.run.agentId,
          runId: owned.run.id,
          nativeSessionId: owned.run.nativeSessionId!,
          runnerInstanceId: owned.run.runnerInstanceId!,
          requestId: leaseOwner,
          event,
        });
      },
    });
    // Commit intent before the filesystem handoff. A crash can then be
    // distinguished from an unattempted quarantine; never replay its source.
    if (
      cleanupProviderHomeSnapshot(resolve(owned.quarantine, "codex-home"), true)
        .fingerprint !== owned.providerHome.fingerprint
    )
      throw denied();
    rebaseRetainedNativeCleanupProviderHome(
      resolve(copy, "codex-home"),
      resolve(owned.root, "codex-home"),
      owned.providerSessionId,
      "canonical",
    );
    const settledHome = cleanupProviderHomeSnapshot(
      resolve(copy, "codex-home"),
      true,
    );
    const emptyRootArchive = owned.emptyRoot
      ? `${basename(owned.root)}.empty-before-cleanup.${leaseOwner}`
      : null;
    const preparedHistory = [
      ...owned.history,
      {
        kind: "native_cleanup_maintenance",
        version: 1,
        phase: "activation_prepared",
        ...archiveReference,
        requestId: leaseOwner,
        sourceFingerprint: proof.sourceFingerprint,
        settledFingerprint: proof.settledFingerprint,
        settledProviderHomeFingerprint: settledHome.fingerprint,
        stagingName: basename(copy),
        ...(emptyRootArchive
          ? { emptyRootArchive, emptyRoot: owned.emptyRoot }
          : {}),
        nativeSessionId: owned.run.nativeSessionId,
        runnerInstanceId: owned.run.runnerInstanceId,
        providerSessionId: owned.providerSessionId,
      },
    ];
    writeFileSync(
      resolve(copy, CLEANUP_ACTIVATION_FILE),
      JSON.stringify({
        schema: "paperclip.native_cleanup_activation.v1",
        companyId: owned.run.companyId,
        issueId: owned.run.nativeIssueId,
        runId: owned.run.id,
        requestId: leaseOwner,
        sourceFingerprint: proof.sourceFingerprint,
        settledFingerprint: proof.settledFingerprint,
        settledProviderHomeFingerprint: settledHome.fingerprint,
      }),
      { flag: "wx", mode: 0o600 },
    );
    const prepared = await db
      .update(nativeRunFinalizations)
      .set({ recoveryHistory: preparedHistory, updatedAt: new Date() })
      .where(
        and(
          eq(nativeRunFinalizations.runId, owned.run.id),
          eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
        ),
      )
      .returning({ runId: nativeRunFinalizations.runId });
    if (!prepared.length) throw denied();
    owned.history = preparedHistory;
    await db.transaction(async (tx) => {
      const current = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
            gt(nativeRunFinalizations.leaseExpiresAt, sql`now()`),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (!current || current.phase !== "committed") throw denied();
      await authorize();
      if (
        cleanupProviderHomeSnapshot(resolve(copy, "codex-home"), false)
          .metadataFingerprint !== settledHome.metadataFingerprint
      )
        throw denied();
      if (emptyRootArchive) {
        const archive = resolve(runnerdStateBase(), emptyRootArchive);
        if (lstatSync(archive, { throwIfNoEntry: false })) throw denied();
        // Preserve even an empty predecessor directory as evidence. The
        // scope reservation and durable prepared intent cover this handoff.
        renameSync(owned.root, archive);
      }
      renameSync(copy, owned.root);
      await notifyNativeFinalizationWork(tx, { companyId: owned.run.companyId, runId: owned.run.id });
      await tx
        .update(nativeRunFinalizations)
        .set({
          leaseOwner: null,
          leaseExpiresAt: null,
          recoveryHistory: [
            ...owned.history,
            {
              kind: "native_cleanup_maintenance",
              version: 1,
              phase: "settled",
              ...archiveReference,
              requestId: leaseOwner,
              sourceFingerprint: proof.sourceFingerprint,
              settledFingerprint: proof.settledFingerprint,
              settledProviderHomeFingerprint: settledHome.fingerprint,
              nativeSessionId: owned.run.nativeSessionId,
              runnerInstanceId: owned.run.runnerInstanceId,
              providerSessionId: owned.providerSessionId,
              settledAt: new Date().toISOString(),
            },
          ],
          updatedAt: new Date(),
        })
        .where(eq(nativeRunFinalizations.runId, owned.run.id));
    });
    if (
      cleanupProviderHomeSnapshot(resolve(owned.root, "codex-home"), true)
        .fingerprint !== settledHome.fingerprint
    )
      throw denied();
    completeRetainedNativeSessionCleanup(proof);
    rmSync(resolve(owned.root, CLEANUP_ACTIVATION_FILE));
    return { status: "settled", runId: input.runId };
  } catch {
    if (stagingDirectory && existsSync(stagingDirectory)) {
      // Keep the failed journal, not transient copied provider credentials.
      try {
        scrubRunnerdQuarantineLaunchState(stagingDirectory);
      } catch {
        /* retain fail-closed ownership */
      }
    }
    await db.transaction(async (tx) => {
      const current = await tx
        .select()
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (!current || current.leaseOwner !== leaseOwner) return;
      await notifyNativeFinalizationWork(tx, { companyId: owned.run.companyId, runId: owned.run.id });
      await tx
        .update(nativeRunFinalizations)
        .set({
          leaseOwner: null,
          leaseExpiresAt: null,
          // A timed-out epoch callback may have committed before this lock.
          // Preserve its evidence rather than replacing it from a stale copy.
          recoveryHistory: [
            ...current.recoveryHistory,
            {
              kind: maintenanceStarted
                ? "native_cleanup_maintenance"
                : "native_cleanup_source_archive",
              version: 1,
              phase: "operator_required",
              requestId: leaseOwner,
              ...archiveReference,
              code: "native_cleanup_maintenance_unproven",
            },
          ],
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(nativeRunFinalizations.runId, owned.run.id),
            eq(nativeRunFinalizations.leaseOwner, leaseOwner),
          ),
        );
    });
    return { status: "operator_required", runId: input.runId };
  } finally {
    releaseScope();
  }
}

/** Read-only scoped admission fence; never grants provider or recovery authority. */
export async function assertRetainedNativeSourceArchiveSettled(
  db: Db,
  input: { companyId: string; issueId: string; stateKey: string },
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(input.stateKey))
    throw new NativeSessionCleanupQuarantinedError();
  const owners = await db
    .select({
      phase: nativeRunFinalizations.phase,
      recoveryHistory: nativeRunFinalizations.recoveryHistory,
    })
    .from(nativeRunFinalizations)
    .where(
      and(
        eq(nativeRunFinalizations.companyId, input.companyId),
        eq(nativeRunFinalizations.issueId, input.issueId),
        sql`${nativeRunFinalizations.recoveryHistory} @> '[{"kind":"native_cleanup_source_archive","phase":"prepared"}]'::jsonb`,
        sql`exists (
      select 1 from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory}) prepared
      where prepared->>'kind' = 'native_cleanup_source_archive'
        and prepared->>'phase' = 'prepared'
        and jsonb_typeof(prepared->'stateKey') = 'string'
        and prepared->>'stateKey' = ${input.stateKey}
        and not coalesce(${nativeRunFinalizations.phase} = 'committed'
          and (select count(*) from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory}) duplicate
            where duplicate->>'kind' = 'native_cleanup_source_archive'
              and duplicate->>'phase' = 'prepared'
              and duplicate->'stateKey' = prepared->'stateKey') = 1
          and prepared->'version' = '1'::jsonb
          and jsonb_typeof(prepared->'requestId') = 'string'
          and prepared->>'requestId' like 'native-cleanup:%'
          and jsonb_typeof(prepared->'sourceFingerprint') = 'string'
          and prepared->>'sourceFingerprint' ~ '^[a-f0-9]{64}$'
          and (
          select settled.value->>'phase' = 'settled'
            and jsonb_typeof(settled.value->'sourceArchiveRequestId') = 'string'
            and jsonb_typeof(settled.value->'sourceFingerprint') = 'string'
            and settled.value->>'sourceFingerprint' = prepared->>'sourceFingerprint'
          from jsonb_array_elements(${nativeRunFinalizations.recoveryHistory})
            with ordinality as settled(value, position)
          where settled.value->>'kind' = 'native_cleanup_maintenance'
            and settled.value->>'sourceArchiveRequestId' = prepared->>'requestId'
          order by settled.position desc limit 1
        ), false)
    )`,
      ),
    )
    .limit(1);
  for (const owner of owners) {
    const history = Array.isArray(owner.recoveryHistory)
      ? owner.recoveryHistory
      : [];
    const intents = history.filter(
      (entry) =>
        entry.kind === "native_cleanup_source_archive" &&
        entry.phase === "prepared" &&
        entry.stateKey === input.stateKey,
    );
    if (!intents.length) continue;
    const intent = intents[0]!;
    const settlement = history.findLast(
      (entry) =>
        entry.kind === "native_cleanup_maintenance" &&
        entry.sourceArchiveRequestId === intent.requestId,
    );
    if (
      intents.length !== 1 ||
      owner.phase !== "committed" ||
      intent.version !== 1 ||
      typeof intent.requestId !== "string" ||
      !intent.requestId.startsWith("native-cleanup:") ||
      typeof intent.sourceFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(intent.sourceFingerprint) ||
      settlement?.phase !== "settled" ||
      settlement.sourceFingerprint !== intent.sourceFingerprint
    )
      throw new NativeSessionCleanupQuarantinedError();
  }
}
export async function assertCleanupActivationCommitted(
  db: Db,
  root: string,
  execution: NativeExecutionInput,
): Promise<void> {
  const path = resolve(root, CLEANUP_ACTIVATION_FILE);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const marker = record(
    JSON.parse(
      readBoundedNativeFile(
        path,
        4096,
        "native_cleanup_maintenance_unproven",
      ).toString("utf8"),
    ),
  );
  if (
    marker.schema !== "paperclip.native_cleanup_activation.v1" ||
    marker.companyId !== execution.binding.companyId ||
    marker.issueId !== execution.binding.issueId ||
    typeof marker.runId !== "string" ||
    typeof marker.requestId !== "string"
  ) {
    throw new NativeSessionCleanupQuarantinedError();
  }
  const coordinator = await db
    .select()
    .from(nativeRunFinalizations)
    .where(
      and(
        eq(nativeRunFinalizations.runId, marker.runId),
        eq(nativeRunFinalizations.companyId, execution.binding.companyId),
        eq(nativeRunFinalizations.issueId, execution.binding.issueId),
      ),
    )
    .limit(1)
    .then((rows) => rows[0]);
  const receipt = coordinator?.recoveryHistory.findLast(
    (entry) =>
      entry.kind === "native_cleanup_maintenance" &&
      entry.requestId === marker.requestId,
  );
  const snapshot = cleanupStateSnapshot(root);
  if (
    marker.settledProviderHomeFingerprint !== undefined ||
    receipt?.settledProviderHomeFingerprint !== undefined
  ) {
    if (
      typeof marker.settledProviderHomeFingerprint !== "string" ||
      !/^[0-9a-f]{64}$/.test(marker.settledProviderHomeFingerprint) ||
      receipt?.settledProviderHomeFingerprint !==
        marker.settledProviderHomeFingerprint ||
      cleanupProviderHomeSnapshot(resolve(root, "codex-home"), true)
        .fingerprint !== marker.settledProviderHomeFingerprint
    )
      throw new NativeSessionCleanupQuarantinedError();
  }
  if (
    coordinator?.phase !== "committed" ||
    receipt?.phase !== "settled" ||
    receipt.sourceFingerprint !== marker.sourceFingerprint ||
    receipt.settledFingerprint !== marker.settledFingerprint ||
    snapshot.fingerprint !== marker.settledFingerprint ||
    snapshot.runner.runId !== marker.runId ||
    snapshot.runner.lifecycle !== "suspended" ||
    snapshot.provider.lifecycle !== "prepared" ||
    !Array.isArray(snapshot.control.committedEvents)
  )
    throw new NativeSessionCleanupQuarantinedError();
  const owners = snapshot.control.committedEvents
    .map((entry) => record(record(record(entry).envelope).payload))
    .filter((event) =>
      ["session.started", "session.resumed"].includes(String(event.eventType)),
    )
    .map((event) => record(event.payload).processId);
  if (!owners.length || !owners.every(cleanupProcessAbsent))
    throw new NativeSessionCleanupQuarantinedError();
  // A committed receipt survived a crash after rename. Normal admission now
  // applies its existing exact old-owner/session fences; no process is started here.
  rmSync(path);
}
