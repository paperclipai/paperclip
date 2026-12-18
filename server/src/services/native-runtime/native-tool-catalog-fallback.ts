import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { NativeProviderStateIncompatibleError, rejectedInitialCatalogCommand } from "../../vendor/paperclip-runner/index.js";
import { nativeBootstrapExecutionMatches, type NativeBootstrapAdmission } from "./native-bootstrap-retry.js";
import { isUnusedNativeSessionBootstrap, nativeSessionProviderEvidence } from "./native-session-resume.js";

type Startup = NativeBootstrapAdmission & {
  normalizedSessionId: string;
  runnerInstanceId: string;
  claim: { leaseOwner: string; controllerBootId: string; controllerGeneration: number; attempt: number };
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
  const marker = { schema, commandId, runId: binding.runId };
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
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.nativeIssueId, binding.issueId), eq(heartbeatRuns.agentId, binding.agentId),
    )).for("update");
    if (!run || !nativeBootstrapExecutionMatches(run.runnerProfileJson?.nativeExecutionInput, startup)) return false;
    const progressed = (await nativeSessionProviderEvidence(tx, [binding.runId])).has(binding.runId);
    if (phase === "deferred" ? !isUnusedNativeSessionBootstrap(run, progressed)
      : progressed || run.runnerProfileJson?.sessionCheckpoint != null) return false;
    const profile = sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb)`;
    const patch = JSON.stringify({ nativeToolCatalogFallback: { ...marker, phase } });
    const [updated] = await tx.update(heartbeatRuns).set({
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
        : sql`${profile}->'nativeToolCatalogFallback' = ${JSON.stringify({ ...marker, phase: "retiring" })}::jsonb`,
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
  const required = new Set(input.reserved.map(tool => tool.name));
  if (!required.has("paperclip_search_assigned_tools") || !required.has("paperclip_call_assigned_tool")) throw error;
  const commandId = rejectedInitialCatalogCommand(error, { runnerInstanceId, normalizedSessionId, runId: execution.binding.runId }, input);
  if (!commandId || signal.aborted || !await transition(db, input, commandId, "retiring")) throw error;
  if (signal.aborted || await input.retireRejectedBootstrap(commandId) !== "retired") throw error;
  if (signal.aborted || !await transition(db, input, commandId, "deferred")) throw error;
  signal.throwIfAborted();
  return input.launchFresh(execution, input.reserved);
}
