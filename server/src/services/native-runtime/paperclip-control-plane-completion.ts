import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  toolInvocations,
} from "@paperclipai/db";
import { notifyNativeResultCommit } from "../native-result-commit-notifications.js";
import { notifyNativeWorkspaceFinalization } from "../native-workspace-finalization-notifications.js";
import {
  applyNativeAcceptedOutcome,
  deriveNativeAcceptedOutcome,
  NATIVE_ACCEPTED_OUTCOME_KEY,
} from "./native-accepted-outcome.js";
import { readPersistedNativeFailureEvidence } from "./native-provider-failure-evidence.js";
import { assertNoRetiredCaseHandoffResult } from "./native-session-resume.js";
import {
  lockNativeRunnerCheckpointOwner,
  validateNativeRunnerCheckpointOwner,
  type NativeRunnerCheckpointOwner,
} from "./native-runner-checkpoint.js";
import { NATIVE_PROVIDER_DURABLE_EVENT_TYPES } from "./native-retired-backup-source.js";
import { applyDeferredFoundryMcpCompletion } from "./foundry-mcp-completion.js";
import { nativeSha256 } from "./canonical.js";
import type {
  CompleteControlPlaneRunInput,
  NativeRunResult,
  PrpTerminalState,
  ReplayControlPlaneEventsInput,
} from "../../vendor/paperclip-runner/index.js";
import {
  normalizePrpResultSignals,
  validatePrpEvent,
  validatePrpStructuredRunResult,
} from "../../vendor/paperclip-runner/index.js";
import type { PaperclipControlPlaneBinding } from "./paperclip-control-plane-port.js";

function isCompleteInput(
  value: NativeRunResult | CompleteControlPlaneRunInput,
): value is CompleteControlPlaneRunInput {
  return "result" in value && "terminal" in value;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function assertTerminal(value: unknown): asserts value is PrpTerminalState {
  const terminal = value as Partial<PrpTerminalState> | null;
  if (
    terminal?.schema !== "paperclip.prp.terminal.v1" ||
    !["completed", "failed", "interrupted", "cancelled"].includes(String(terminal.turnTerminalState)) ||
    !["succeeded", "failed", "cancelled"].includes(String(terminal.runTerminalState)) ||
    !["done", "blocked", "needs_review", "yielded"].includes(String(terminal.reportedWorkDisposition))
  ) {
    throw new Error("native_terminal_schema_invalid");
  }
}

export async function replayPersistedPrpEvents(
  db: Db,
  binding: PaperclipControlPlaneBinding,
  input: ReplayControlPlaneEventsInput,
) {
  const rows = await db
    .select({ payload: heartbeatRunEvents.payload, sourceSeq: heartbeatRunEvents.sourceSeq })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.runId, binding.runId),
        eq(heartbeatRunEvents.sourceInstanceId, input.sourceInstanceId),
        gt(heartbeatRunEvents.sourceSeq, input.afterSourceSeq),
      ),
    )
    .orderBy(asc(heartbeatRunEvents.sourceSeq))
    .limit(Math.max(1, Math.min(input.limit, 1_000)));
  const events = rows.flatMap((row) => {
    const candidate = row.payload?.prpEvent;
    const parsed = validatePrpEvent(candidate);
    return parsed.ok ? [parsed.event] : [];
  });
  let cursor = input.afterSourceSeq;
  for (const event of events) {
    if (event.sourceSeq === cursor + 1) cursor += 1;
    else if (event.sourceSeq > cursor + 1) break;
  }
  return { events, highestContiguousSourceSeq: cursor };
}

export async function provesNoRunProviderWorkInDb(
  db: Db,
  binding: Pick<PaperclipControlPlaneBinding, "companyId" | "runId">,
  signal: AbortSignal,
): Promise<boolean> {
  const { companyId, runId } = binding;
  const providerEvents = sql.join(
    [...NATIVE_PROVIDER_DURABLE_EVENT_TYPES].map((value) => sql`${value}`),
    sql`, `,
  );
  const result = await db.execute(sql`select
    exists (select 1 from ${heartbeatRunEvents} event where event.company_id = ${companyId} and event.run_id = ${runId}
      and (event.source_event_id is not null or event.source_instance_id is not null
        or event.event_type in (${providerEvents})
        or event.event_type ~ '^(turn|item|tool|semantic_tool|run[.]result)[.]')) as "providerEvent",
    exists (select 1 from ${toolInvocations} invocation where invocation.company_id = ${companyId}
      and invocation.run_id = ${runId}) as "toolInvocation",
    exists (select 1 from ${nativeRunResults} result where result.company_id = ${companyId}
      and result.run_id = ${runId}) as "acceptedResult",
    exists (select 1 from ${nativeRunFinalizations} coordinator where coordinator.run_id = ${runId}
      and coordinator.result_id is not null) as "finalizedResult"`);
  signal.throwIfAborted();
  const rows = (
    Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
  ) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return false;
  return (
    row.providerEvent === false &&
    row.toolInvocation === false &&
    row.acceptedResult === false &&
    row.finalizedResult === false
  );
}

export async function persistCompletedNativeRunResult(input: {
  db: Db;
  binding: PaperclipControlPlaneBinding;
  value: NativeRunResult | CompleteControlPlaneRunInput;
  nativeRecovery?: { owner: NativeRunnerCheckpointOwner };
  assertActive: () => void;
  matchesPersistedBinding: (run: typeof heartbeatRuns.$inferSelect) => boolean;
}): Promise<boolean> {
  const { db, binding, value, nativeRecovery, assertActive, matchesPersistedBinding } = input;
  if (!isCompleteInput(value)) throw new Error("native_structured_result_required");
  assertNoRetiredCaseHandoffResult(value.result);
  const normalizationDiagnostics = normalizePrpResultSignals(value.result);
  const validated = validatePrpStructuredRunResult(value.result);
  if (!validated.ok) {
    throw new Error(`native_result_schema_invalid:${validated.issues[0]?.message ?? "unknown"}`);
  }
  assertTerminal(value.terminal);
  if (validated.result.reportedWorkDisposition !== value.terminal.reportedWorkDisposition) {
    throw new Error("native_result_terminal_disposition_mismatch");
  }

  return db.transaction(async (tx) => {
    const owner = nativeRecovery ? await lockNativeRunnerCheckpointOwner(tx, nativeRecovery.owner) : null;
    await tx
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId)))
      .for("key share");
    const run = await tx
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, binding.runId))
      .for("update")
      .limit(1)
      .then((rows) => rows[0] ?? null);
    assertActive();
    if (!run || !matchesPersistedBinding(run)) {
      throw new Error("native_result_binding_mismatch");
    }
    if (nativeRecovery && owner) {
      const [clock] = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
      await validateNativeRunnerCheckpointOwner(tx, nativeRecovery.owner, { ...owner, now: clock.now }, false);
    }

    const deferredCompletion = applyDeferredFoundryMcpCompletion(run.resultJson, {
      result: validated.result,
      terminal: value.terminal,
    });
    let committedResult = validated.result;
    let committedTerminal = value.terminal;
    if (deferredCompletion.changed) {
      const revalidated = validatePrpStructuredRunResult(deferredCompletion.result);
      if (!revalidated.ok) {
        throw new Error(`native_result_schema_invalid:${revalidated.issues[0]?.message ?? "unknown"}`);
      }
      assertTerminal(deferredCompletion.terminal);
      if (revalidated.result.reportedWorkDisposition !== deferredCompletion.terminal.reportedWorkDisposition) {
        throw new Error("native_result_terminal_disposition_mismatch");
      }
      committedResult = revalidated.result;
      committedTerminal = deferredCompletion.terminal;
    }
    const canonical = {
      binding,
      result: committedResult,
      terminal: committedTerminal,
      turnId: value.turnId ?? null,
    };
    const canonicalSha256 = nativeSha256(canonical);
    const serverFingerprint = nativeSha256({
      runId: binding.runId,
      completionContractSha256: binding.completionContractSha256,
      canonicalSha256,
    });

    const callerConditions = [eq(nativeRunResults.serverFingerprint, serverFingerprint)];
    if (value.callerResultId) callerConditions.push(eq(nativeRunResults.callerResultId, value.callerResultId));
    if (value.callerDedupeKey) callerConditions.push(eq(nativeRunResults.callerDedupeKey, value.callerDedupeKey));
    const existing = await tx
      .select()
      .from(nativeRunResults)
      .where(and(eq(nativeRunResults.runId, binding.runId), or(...callerConditions)))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) {
      assertActive();
      if (existing.canonicalSha256 !== canonicalSha256) throw new Error("structured_result_replay_conflict");
      return false;
    }
    if (owner?.resultId) throw new Error("structured_result_replay_conflict");
    const acceptedOutcome =
      committedTerminal.runTerminalState === "failed" &&
      committedTerminal.reportedWorkDisposition === "done"
        ? deriveNativeAcceptedOutcome({
            terminal: committedTerminal,
            ...(await readPersistedNativeFailureEvidence(
              tx as unknown as Db,
              run,
              value.turnId ?? null,
              committedTerminal,
            )),
          })
        : null;
    const effectiveTerminal = applyNativeAcceptedOutcome(acceptedOutcome, committedTerminal);
    const resultJson = {
      result: committedResult,
      terminal: committedTerminal,
      ...(acceptedOutcome ? { [NATIVE_ACCEPTED_OUTCOME_KEY]: acceptedOutcome } : {}),
      normalizationDiagnostics: {
        ignoredAttentionRequests: normalizationDiagnostics.ignoredAttentionRequests,
      },
    } as unknown as Record<string, unknown>;
    await notifyNativeResultCommit(tx, binding);
    await notifyNativeWorkspaceFinalization(tx, binding);
    const inserted = await tx
      .insert(nativeRunResults)
      .values({
        companyId: binding.companyId,
        issueId: binding.issueId,
        runId: binding.runId,
        turnId: value.turnId ?? null,
        completionContractId: binding.completionContractId,
        callerResultId: value.callerResultId ?? null,
        callerDedupeKey: value.callerDedupeKey ?? null,
        serverFingerprint,
        schemaStatus: "accepted",
        resultJson,
        canonicalSha256,
      })
      .returning()
      .then((rows) => rows[0]);
    if (!inserted) throw new Error("native_result_not_persisted");
    await tx
      .insert(nativeRunFinalizations)
      .values({
        runId: binding.runId,
        companyId: binding.companyId,
        issueId: binding.issueId,
        phase: "workspace_finalizing",
        resultId: inserted.id,
      })
      .onConflictDoUpdate({
        target: nativeRunFinalizations.runId,
        set: {
          phase: "workspace_finalizing",
          resultId: inserted.id,
          recoveryState: null,
          recoveryRequestId: null,
          failureCode: null,
          failureDetail: null,
          nextAttemptAt: null,
          updatedAt: new Date(),
        },
      });
    await tx
      .update(heartbeatRuns)
      .set({
        nativePhase: "workspace_finalizing",
        nativePhaseUpdatedAt: new Date(),
        resultJson: {
          ...record(run.resultJson),
          nativeTerminal: committedTerminal,
          prpTurnTerminalState: effectiveTerminal.turnTerminalState,
          prpRunTerminalState: effectiveTerminal.runTerminalState,
          prpReportedWorkDisposition: committedTerminal.reportedWorkDisposition,
        },
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, binding.runId));
    assertActive();
    return true;
  });
}
