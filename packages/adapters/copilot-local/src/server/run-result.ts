import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import type { CopilotBilling } from "./env.js";
import {
  describeCopilotFailure,
  detectCopilotAuthRequired,
  isCopilotModelNotFoundError,
  isCopilotTransientNetworkError,
  type ParsedCopilotJsonl,
} from "./parse.js";
import { copilotSessionParams, type CopilotSessionScope } from "./session.js";
import { copilotAiCredits, copilotUsageSince, inferCopilotProvider, type CopilotUsageReport } from "./usage.js";

export interface CopilotProcessOutcome {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  errorCode?: string | null;
}

export interface CopilotRunResultInput {
  proc: CopilotProcessOutcome;
  parsed: ParsedCopilotJsonl;
  usage: CopilotUsageReport | null;
  usageBefore: CopilotUsageReport | null;
  resumedSessionId: string | null;
  afterStaleResume: boolean;
  configuredModel: string;
  billing: CopilotBilling;
  timeoutSec: number;
  session: CopilotSessionScope;
}

function exitedCleanly(proc: CopilotProcessOutcome): boolean {
  return !proc.timedOut && proc.exitCode === 0;
}

function accountingFields(input: CopilotRunResultInput, runUsage: CopilotUsageReport | null): Pick<
  AdapterExecutionResult,
  | "usage"
  | "usageBasis"
  | "usageComplete"
  | "costStatus"
  | "costUsd"
  | "billingType"
  | "biller"
  | "provider"
  | "model"
> {
  const model = input.parsed.model ?? (input.configuredModel.trim() || null);
  return {
    ...(runUsage ? { usage: runUsage.usage } : {}),
    usageBasis: "per_run",
    usageComplete: runUsage !== null || exitedCleanly(input.proc),
    costStatus: "unpriced",
    costUsd: null,
    billingType: input.billing.billingType,
    biller: input.billing.biller,
    provider: inferCopilotProvider(model),
    model,
  };
}

function classifyFailure(input: CopilotRunResultInput): string | null {
  const { stdout, stderr } = input.proc;
  if (detectCopilotAuthRequired({ stdout, stderr }).requiresAuth) return "copilot_auth_required";
  if (isCopilotModelNotFoundError(stdout, stderr)) return "model_not_found";
  if (isCopilotTransientNetworkError(stdout, stderr)) return "copilot_network_unavailable";
  return null;
}

export function buildCopilotRunResult(input: CopilotRunResultInput): AdapterExecutionResult {
  const { proc, parsed } = input;
  const sessionId = parsed.sessionId ?? input.resumedSessionId;
  const resumedSameSession = input.resumedSessionId !== null && sessionId === input.resumedSessionId;
  const usageBefore = resumedSameSession ? input.usageBefore : null;
  const runUsage = input.usage ? copilotUsageSince(input.usage, usageBefore) : null;
  const usageTotals = input.usage ?? usageBefore;
  const accounting = accountingFields(input, runUsage);

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${input.timeoutSec}s`,
      errorCode: classifyFailure(input),
      ...accounting,
      ...(resumedSameSession && input.usage
        ? {
            sessionId,
            sessionParams: copilotSessionParams(sessionId, input.session, input.usage),
            sessionDisplayId: sessionId,
          }
        : {}),
      clearSession: input.afterStaleResume,
    };
  }

  const failed = !exitedCleanly(proc);
  const failureMessage =
    describeCopilotFailure({ errorMessage: parsed.errorMessage, stderr: proc.stderr }) ??
    (proc.signal
      ? `Copilot was terminated by signal ${proc.signal}`
      : `Copilot exited with code ${proc.exitCode ?? -1}`);

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: false,
    errorMessage: failed ? failureMessage : null,
    errorCode: proc.errorCode ? proc.errorCode : failed ? classifyFailure(input) : null,
    ...accounting,
    sessionId,
    sessionParams: sessionId ? copilotSessionParams(sessionId, input.session, usageTotals) : null,
    sessionDisplayId: sessionId,
    resultJson: {
      toolCalls: parsed.toolCalls,
      toolResults: parsed.toolResults,
      premiumRequests: runUsage?.premiumRequestCost ?? null,
      aiCredits: runUsage ? copilotAiCredits(runUsage) : null,
      ...(failed ? { stderr: proc.stderr } : {}),
    },
    summary: parsed.summary,
    clearSession: input.afterStaleResume && !sessionId,
  };
}
