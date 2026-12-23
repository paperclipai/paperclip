import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { NativeProviderStateIncompatibleError, rejectedInitialCatalogCommand } from "../../vendor/paperclip-runner/index.js";
import { nativeSha256 } from "./canonical.js";
import { runnerdStateHasNoTurnCommand, runnerdStateIsUnconnectedAuthority, type UnconnectedAuthorityIdentity } from "./native-bootstrap-proof.js";
import { nativeBootstrapExecutionMatches, type NativeBootstrapAdmission } from "./native-bootstrap-retry.js";
import { nativeSessionProviderEvidence } from "./native-session-resume.js";

type Startup = NativeBootstrapAdmission & {
  normalizedSessionId: string;
  runnerInstanceId: string;
  rejectedProcess?: { pid: number; processGroupId: number | null };
  claim: { leaseOwner: string; controllerBootId: string; controllerGeneration: number; attempt: number };
};
export type NativeToolCatalogStartup = {
  mode: "initial" | "deferred";
  claim: Startup["claim"];
};
type Tool = Readonly<Record<string, unknown>>;
const schema = "paperclip.native-tool-catalog-fallback.v1";

export function nativeToolCatalogFallbackMode(profile: Record<string, unknown> | null, runId: string) {
  if (!profile || !Object.hasOwn(profile, "nativeToolCatalogFallback")) return "initial";
  const state = profile.nativeToolCatalogFallback as Record<string, unknown> | undefined;
  if (state?.schema === schema && state.runId === runId && state.phase === "deferred"
      && typeof state.commandId === "string" && state.commandId.length > 0) return "deferred";
  throw new NativeProviderStateIncompatibleError("native_tool_catalog_fallback_unconfirmed");
}

async function transition(db: Db, startup: Startup, commandId: string, phase: "retiring" | "deferred") {
  const { execution: { binding, session }, claim } = startup;
  if (session.normalizedSessionId !== startup.normalizedSessionId) return false;
  return db.transaction(async tx => {
    const [owner] = await tx.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.runId, binding.runId), eq(nativeRunFinalizations.companyId, binding.companyId),
      eq(nativeRunFinalizations.issueId, binding.issueId), eq(nativeRunFinalizations.leaseOwner, claim.leaseOwner),
      eq(nativeRunFinalizations.attempt, claim.attempt), eq(nativeRunFinalizations.controllerGeneration, claim.controllerGeneration),
      eq(nativeRunFinalizations.controllerBootId, claim.controllerBootId), gt(nativeRunFinalizations.leaseExpiresAt, sql`clock_timestamp()`),
      eq(nativeRunFinalizations.phase, "observed"), isNull(nativeRunFinalizations.resultId),
    )).for("update");
    if (!owner) return false;
    const [run] = await tx.select({
      runnerProfileJson: heartbeatRuns.runnerProfileJson,
      processPid: heartbeatRuns.processPid,
      processGroupId: heartbeatRuns.processGroupId,
      processStartedAt: heartbeatRuns.processStartedAt,
      processHostHash: heartbeatRuns.processHostHash,
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.nativeIssueId, binding.issueId), eq(heartbeatRuns.agentId, binding.agentId),
    )).for("update");
    if (!run || !nativeBootstrapExecutionMatches(run.runnerProfileJson?.nativeExecutionInput, startup)) return false;
    if (run.runnerProfileJson?.sessionCheckpoint != null
      || (await nativeSessionProviderEvidence(tx, [binding.runId])).has(binding.runId)) return false;
    const { processPid, processGroupId, processStartedAt, processHostHash } = run;
    const hasProcess = processPid !== null || processGroupId !== null || processStartedAt !== null;
    if (hasProcess && (!startup.rejectedProcess || processPid !== startup.rejectedProcess.pid
      || processGroupId !== startup.rejectedProcess.processGroupId || !processStartedAt)) return false;
    const marker = { schema, commandId, runId: binding.runId };
    const retiring = { ...marker, phase: "retiring",
      ...(hasProcess ? { processPid, processGroupId, processStartedAt, processHostHash } : {}) };
    const profile = sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb)`;
    const patch = JSON.stringify({ nativeToolCatalogFallback: phase === "retiring" ? retiring : { ...marker, phase } });
    const [updated] = await tx.update(heartbeatRuns).set({
      ...(phase === "deferred" && hasProcess
        ? { processPid: null, processGroupId: null, processStartedAt: null, processHostHash: null } : {}),
      runnerProfileJson: sql`${profile} || ${patch}::jsonb`,
      updatedAt: new Date(),
    }).where(and(
      eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.nativeIssueId, binding.issueId), eq(heartbeatRuns.agentId, binding.agentId),
      eq(heartbeatRuns.nativeSessionId, startup.normalizedSessionId), eq(heartbeatRuns.runnerInstanceId, startup.runnerInstanceId),
      eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"), isNull(heartbeatRuns.finishedAt),
      sql`${heartbeatRuns.resultJson}->'startupCancellation' is null and ${heartbeatRuns.resultJson}->'nativeCancellation' is null`,
      sql`jsonb_typeof(${profile}) = 'object'`,
      phase === "retiring" ? sql`not (${profile} ? 'nativeToolCatalogFallback')`
        : sql`${profile}->'nativeToolCatalogFallback' = ${JSON.stringify(retiring)}::jsonb`,
    )).returning({ id: heartbeatRuns.id });
    return Boolean(updated);
  });
}

export async function retryRejectedToolCatalog<T>(
  db: Db,
  input: Startup & {
    error: unknown;
    reserved: readonly Tool[];
    direct: readonly Tool[];
    signal: AbortSignal;
    retireRejectedBootstrap(commandId: string): Promise<"retired" | "unproven">;
    launchFresh(execution: Startup["execution"], tools: readonly Tool[]): Promise<T>;
  },
): Promise<T> {
  const { execution, error, signal } = input;
  const { runnerInstanceId, normalizedSessionId } = input;
  if (input.rejectedProcess && (!(error instanceof Error) || !Object.hasOwn(error, "runnerCommandResult")
    || !("runnerExitConfirmed" in error) || error.runnerExitConfirmed !== true)) throw error;
  const required = new Set(input.reserved.map(tool => tool.name));
  if (!required.has("paperclip_search_assigned_tools") || !required.has("paperclip_call_assigned_tool")) throw error;
  const commandId = rejectedInitialCatalogCommand(error, { runnerInstanceId, normalizedSessionId, runId: execution.binding.runId }, input);
  if (!commandId || signal.aborted || !await transition(db, input, commandId, "retiring")) throw error;
  if (signal.aborted || await input.retireRejectedBootstrap(commandId) !== "retired") throw error;
  if (signal.aborted || !await transition(db, input, commandId, "deferred")) throw error;
  signal.throwIfAborted();
  return input.launchFresh(execution, input.reserved);
}

export async function openWithNativeToolCatalog<T>(db: Db, input: NativeBootstrapAdmission & {
  startup: NativeToolCatalogStartup;
  identity: UnconnectedAuthorityIdentity;
  signal?: AbortSignal;
  assignments?: { directToolNames?: readonly string[]; deferDirectTools?(): void };
  tools: readonly Tool[];
  open(): Promise<T>;
  readJournal(): Record<string, unknown>;
  spawnedProcess(): Startup["rejectedProcess"];
  archiveUnsent(): void;
  archiveSubmitted?(): Promise<void>;
  launchFresh(): Promise<T>;
}): Promise<T> {
  try {
    return await input.open();
  } catch (error) {
    const { startup, assignments, identity } = input;
    if (startup.mode !== "initial" || !assignments?.directToolNames?.length || !assignments.deferDirectTools) throw error;
    const defer = assignments.deferDirectTools.bind(assignments);
    const names = new Set(assignments.directToolNames);
    const direct = input.tools.filter(tool => names.has(String(tool.name)));
    const reserved = input.tools.filter(tool => !names.has(String(tool.name)));
    const submitted = error instanceof Error && Object.hasOwn(error, "runnerCommandResult");
    if (submitted && (!input.archiveSubmitted || !("runnerExitConfirmed" in error) || error.runnerExitConfirmed !== true)) throw error;
    return retryRejectedToolCatalog(db, {
      execution: input.execution, preparedExecutionAdmission: input.preparedExecutionAdmission,
      runnerInstanceId: identity.runnerInstanceId, normalizedSessionId: identity.normalizedSessionId,
      rejectedProcess: submitted ? input.spawnedProcess() : undefined,
      claim: startup.claim, signal: input.signal ?? new AbortController().signal, error, reserved, direct,
      retireRejectedBootstrap: async commandId => {
        const state = input.readJournal();
        if (submitted) {
          if (!runnerdStateHasNoTurnCommand(state) || state.ackedSourceSeq !== 0
            || !Array.isArray(state.committedEvents) || state.committedEvents.length !== 0
            || !Array.isArray(state.commands) || state.commands[0]?.commandId !== commandId
            || state.commands[0]?.status !== "failed"
            || state.commands.some(command => command.type === "run.attach"
              || command.type === "session.open" && command.status === "completed")
            || nativeSha256(state.identity) !== nativeSha256(identity)) return "unproven";
          await input.archiveSubmitted!();
        } else {
          if (!runnerdStateIsUnconnectedAuthority(state, identity)
            || !Array.isArray(state.commands) || state.commands.length) return "unproven";
          input.archiveUnsent();
        }
        return "retired";
      },
      launchFresh: () => {
        // Rebuild from the current authority. A replacement task can have different workspace tools.
        defer();
        return input.launchFresh();
      },
    });
  }
}
