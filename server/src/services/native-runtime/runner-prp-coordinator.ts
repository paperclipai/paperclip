import { resolve } from "node:path";

import { and, eq } from "drizzle-orm";

import type { Db } from "@paperclipai/db";
import {
  agents,
  completionContracts,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  DurablePrpControlPlane,
  type PaperclipSemanticToolDefinition,
  type PrpStructuredRunResult,
  type PrpTerminalState,
} from "../../vendor/paperclip-runner/index.js";

import { registerRunnerPrpAuthority } from "../../realtime/runner-prp-ws.js";
import { NativeRunCoordinatorStore } from "./native-run-coordinator-store.js";
import {
  flushNativeQuestionResponses,
  projectNativeRuntimeRequest,
  registerNativeQuestionCommandTarget,
} from "./native-question-bridge.js";
import { publishNativePermissionRequested } from "./native-permission-plugin-event.js";
import { PaperclipRunnerSemanticAuthority } from "./runner-semantic-authority.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/;
const RUNNER_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface PrepareRunnerPrpSessionInput {
  readonly companyId: string;
  readonly issueId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly runnerInstanceId: string;
  readonly environmentLeaseId: string;
  readonly normalizedSessionId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly runnerVersion: string;
  readonly runnerDigest: string;
  readonly bootstrapTtlMs?: number;
  readonly connectionLeaseTtlMs?: number;
}

export interface PreparedRunnerPrpSession {
  readonly connectUrl: string;
  /** One-use secret. Pass it only through the runner's protected bootstrap channel. */
  readonly bootstrapTicket: string;
  readonly semanticTools: readonly PaperclipSemanticToolDefinition[];
  queueCommand(
    type: string,
    payload?: Record<string, unknown>,
    commandId?: string,
  ): { readonly commandId: string; readonly controllerSeq: number };
  completeRun(input: {
    readonly result: PrpStructuredRunResult;
    readonly terminal: PrpTerminalState;
    readonly turnId?: string;
    readonly callerResultId?: string;
    readonly callerDedupeKey?: string;
  }): Promise<{
    readonly disposition: "committed" | "duplicate";
    readonly resultId: string;
  }>;
  waitForTerminal(timeoutMs?: number): Promise<{
    readonly result: PrpStructuredRunResult;
    readonly terminal: PrpTerminalState;
    readonly turnId?: string;
    readonly providerSessionId?: string;
  }>;
  waitForCommand(commandId: string, timeoutMs?: number): Promise<Record<string, unknown> | null>;
  waitForGoalEvent(requestId: string, timeoutMs?: number): Promise<void>;
  release(): Promise<void>;
}

function clampDuration(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error("runner_prp_credential_ttl_invalid");
  }
  return value;
}

function validateInput(input: PrepareRunnerPrpSessionInput): void {
  for (const id of [
    input.companyId,
    input.issueId,
    input.runId,
    input.agentId,
    input.runnerInstanceId,
    input.normalizedSessionId,
  ]) {
    if (!UUID_PATTERN.test(id)) throw new Error("runner_prp_binding_invalid");
  }
  for (const id of [input.environmentLeaseId, input.turnId, input.itemId]) {
    if (!STABLE_ID_PATTERN.test(id))
      throw new Error("runner_prp_binding_invalid");
  }
  if (
    !STABLE_ID_PATTERN.test(input.runnerVersion) ||
    !RUNNER_DIGEST_PATTERN.test(input.runnerDigest)
  ) {
    throw new Error("runner_prp_runner_identity_invalid");
  }
}

function completionCriterionIds(value: unknown): string[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const criteria = (value as Record<string, unknown>).criteria;
  if (!Array.isArray(criteria)) return null;
  const ids = criteria.map((criterion) => {
    if (
      typeof criterion !== "object" ||
      criterion === null ||
      Array.isArray(criterion)
    )
      return null;
    const id = (criterion as Record<string, unknown>).id;
    return typeof id === "string" && id.length > 0 ? id : null;
  });
  if (ids.some((id) => id === null)) return null;
  const typedIds = ids as string[];
  return new Set(typedIds).size === typedIds.length ? typedIds : null;
}

/**
 * Creates the hidden, run-bound PRP authority. This module does not select a
 * runtime or start runnerd. The flagged adapter owns those actions later.
 */
export function runnerPrpCoordinator(
  db: Db,
  options: {
    readonly stateRoot: string;
  },
) {
  const stateRoot = resolve(options.stateRoot);

  return {
    prepare: async (
      input: PrepareRunnerPrpSessionInput,
    ): Promise<PreparedRunnerPrpSession> => {
      validateInput(input);
      const bootstrapTtlMs = clampDuration(
        input.bootstrapTtlMs,
        30_000,
        1_000,
        60_000,
      );
      const connectionLeaseTtlMs = clampDuration(
        input.connectionLeaseTtlMs,
        60 * 60 * 1_000,
        60_000,
        24 * 60 * 60 * 1_000,
      );

      const [binding] = await db
        .select({
          run: heartbeatRuns,
          issue: issues,
          agent: agents,
          completionContract: completionContracts,
        })
        .from(heartbeatRuns)
        .innerJoin(
          issues,
          and(
            eq(issues.id, heartbeatRuns.nativeIssueId),
            eq(issues.companyId, heartbeatRuns.companyId),
          ),
        )
        .innerJoin(
          agents,
          and(
            eq(agents.id, heartbeatRuns.agentId),
            eq(agents.companyId, heartbeatRuns.companyId),
          ),
        )
        .innerJoin(
          completionContracts,
          and(
            eq(completionContracts.id, heartbeatRuns.completionContractId),
            eq(completionContracts.companyId, heartbeatRuns.companyId),
            eq(completionContracts.issueId, heartbeatRuns.nativeIssueId),
          ),
        )
        .where(
          and(
            eq(heartbeatRuns.id, input.runId),
            eq(heartbeatRuns.companyId, input.companyId),
            eq(heartbeatRuns.agentId, input.agentId),
            eq(heartbeatRuns.nativeIssueId, input.issueId),
            eq(heartbeatRuns.runnerInstanceId, input.runnerInstanceId),
            eq(heartbeatRuns.nativeSessionId, input.normalizedSessionId),
            eq(heartbeatRuns.runtimeMode, "native"),
          ),
        )
        .limit(1);
      if (
        !binding ||
        !["queued", "running"].includes(binding.run.status) ||
        binding.run.driverKind !== "codex" ||
        !binding.run.completionContractId ||
        !binding.run.completionContractSha256 ||
        binding.completionContract.canonicalSha256 !==
          binding.run.completionContractSha256 ||
        binding.issue.assigneeAgentId !== input.agentId ||
        binding.issue.executionRunId !== input.runId ||
        ["paused", "terminated", "pending_approval", "error"].includes(
          binding.agent.status,
        )
      ) {
        throw new Error("runner_prp_run_not_authorized");
      }
      const criterionIds = completionCriterionIds(
        binding.completionContract.contractJson,
      );
      if (!criterionIds) throw new Error("runner_prp_run_not_authorized");

      const semanticAuthority = new PaperclipRunnerSemanticAuthority(db, {
        companyId: input.companyId,
        issueId: input.issueId,
        runId: input.runId,
        agentId: input.agentId,
      });
      const semanticTools = await semanticAuthority.listAlwaysAvailableTools();
      const storeBinding = {
        companyId: input.companyId,
        issueId: input.issueId,
        runId: input.runId,
        agentId: input.agentId,
        normalizedSessionId: input.normalizedSessionId,
        runnerSourceInstanceId: input.runnerInstanceId,
        completionContractId: binding.run.completionContractId,
        completionContractSha256: binding.run.completionContractSha256,
        completionContractRevision: String(binding.completionContract.revision),
        completionContractCriterionIds: criterionIds,
      } as const;
      const nativeStore = new NativeRunCoordinatorStore(db, storeBinding);
      type StoredCompletedRun = NonNullable<Awaited<ReturnType<typeof nativeStore.readCompletedRun>>>;
      type CompletedRun = StoredCompletedRun & { readonly providerSessionId?: string };
      const withProviderSession = async (stored: StoredCompletedRun): Promise<CompletedRun> => {
        const providerSessionId = await nativeStore.readProviderSessionId();
        return {
          ...stored,
          ...(providerSessionId ? { providerSessionId } : {}),
        };
      };
      let completedRun: CompletedRun | null = null;
      const observedGoalRequests = new Map<string, string | null>();
      const goalEventWaiters = new Map<
        string,
        Set<{ resolve: () => void; reject: (error: Error) => void }>
      >();
      let resolveTerminal!: (value: CompletedRun) => void;
      const terminalEvent = new Promise<CompletedRun>(
        (resolveTerminalPromise) => {
          resolveTerminal = resolveTerminalPromise;
        },
      );
      const authority = new DurablePrpControlPlane({
        stateDirectory: resolve(stateRoot, input.runId),
        identity: {
          runnerInstanceId: input.runnerInstanceId,
          environmentLeaseId: input.environmentLeaseId,
          runId: input.runId,
          normalizedSessionId: input.normalizedSessionId,
          turnId: input.turnId,
          itemId: input.itemId,
        },
        expectedRunnerVersion: input.runnerVersion,
        expectedRunnerDigest: input.runnerDigest,
        connectionLeaseTtlMs,
        onCommittedEvent: async (event) => {
          const appended = await nativeStore.appendEvent(event);
          if (event.eventType === "runtime_request.created") {
            await projectNativeRuntimeRequest({ db, binding: storeBinding, event });
            if (appended.disposition === "committed") {
              publishNativePermissionRequested({ binding: storeBinding, event });
            }
          }
          await nativeStore.reconcileTerminalEvent(event);
          if (event.eventType === "run.terminal") {
            const stored = await nativeStore.readCompletedRun();
            if (!stored) throw new Error("native_terminal_result_missing");
            completedRun = await withProviderSession(stored);
            resolveTerminal(completedRun);
          }
        },
        onSemanticToolInput: async (call) => {
          const result = await semanticAuthority.dispatch({
            callId: call.callId,
            operationId: call.operationId,
            correlation: call.correlation,
            input: call.input,
          });
          return { result, isError: !result.ok };
        },
      });

      let registration: Awaited<ReturnType<typeof registerRunnerPrpAuthority>>;
      try {
        registration = await registerRunnerPrpAuthority({
          companyId: input.companyId,
          issueId: input.issueId,
          agentId: input.agentId,
          runId: input.runId,
          authority,
        });
      } catch (error) {
        authority.disconnectActiveRunner();
        throw error;
      }
      let releaseQuestionTarget = () => {};
      try {
        releaseQuestionTarget = registerNativeQuestionCommandTarget({
          binding: storeBinding,
          queueCommand: (type, payload = {}, commandId) => {
            const command = authority.queueCommand(type, payload, commandId, true);
            return { commandId: command.commandId, controllerSeq: command.controllerSeq };
          },
        });
        await flushNativeQuestionResponses(db, input.runId);
      } catch (error) {
        releaseQuestionTarget();
        authority.disconnectActiveRunner();
        await registration.release();
        throw error;
      }
      let bootstrapTicket: string;
      try {
        bootstrapTicket = authority.issueBootstrapTicket(bootstrapTtlMs);
      } catch (error) {
        releaseQuestionTarget();
        authority.disconnectActiveRunner();
        await registration.release();
        throw error;
      }
      let released = false;
      return {
        connectUrl: registration.connectUrl,
        bootstrapTicket,
        semanticTools,
        queueCommand: (type, payload = {}, commandId) => {
          if (released) throw new Error("runner_prp_session_released");
          const command = authority.queueCommand(
            type,
            payload,
            commandId,
            true,
          );
          return {
            commandId: command.commandId,
            controllerSeq: command.controllerSeq,
          };
        },
        completeRun: (completeInput) => {
          if (released) throw new Error("runner_prp_session_released");
          return nativeStore.completeRun(completeInput);
        },
        waitForTerminal: async (timeoutMs = 60 * 60 * 1_000) => {
          if (released) throw new Error("runner_prp_session_released");
          if (
            !Number.isInteger(timeoutMs) ||
            timeoutMs < 1_000 ||
            timeoutMs > 24 * 60 * 60 * 1_000
          ) {
            throw new Error("runner_prp_terminal_timeout_invalid");
          }
          if (completedRun) return completedRun;
          const stored = await nativeStore.readCompletedRun();
          if (stored) {
            completedRun = await withProviderSession(stored);
            return completedRun;
          }
          let timer: NodeJS.Timeout | null = null;
          try {
            return await Promise.race([
              terminalEvent,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(new Error("runner_prp_terminal_timeout")),
                  timeoutMs,
                );
                timer.unref();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        waitForCommand: async (commandId, timeoutMs = 30_000) => {
          if (released) throw new Error("runner_prp_session_released");
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const outcome = authority.commandOutcome(commandId);
            if (!outcome) throw new Error(`runner_prp_command_missing:${commandId}`);
            if (outcome.status === "completed") return outcome.result;
            if (outcome.status === "failed" || outcome.status === "rejected") {
              const message = outcome.result && typeof outcome.result.message === "string"
                ? outcome.result.message
                : `runner_prp_command_${outcome.status}:${commandId}`;
              throw new Error(message);
            }
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 10);
              timer.unref();
            });
          }
          throw new Error(`runner_prp_command_timeout:${commandId}`);
        },
        waitForGoalEvent: async (requestId, timeoutMs = 30_000) => {
          if (released) throw new Error("runner_prp_session_released");
          if (observedGoalRequests.has(requestId)) {
            const error = observedGoalRequests.get(requestId);
            if (error) throw new Error(error);
            return;
          }
          let timer: NodeJS.Timeout | null = null;
          let resolveGoalEvent!: () => void;
          let rejectGoalEvent!: (error: Error) => void;
          const goalEvent = new Promise<void>((resolve, reject) => {
            resolveGoalEvent = resolve;
            rejectGoalEvent = reject;
          });
          const waiter = { resolve: resolveGoalEvent, reject: rejectGoalEvent };
          const waiters = goalEventWaiters.get(requestId) ?? new Set<typeof waiter>();
          waiters.add(waiter);
          goalEventWaiters.set(requestId, waiters);
          try {
            await Promise.race([
              goalEvent,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("runner_prp_goal_event_timeout")), timeoutMs);
                timer.unref();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
            waiters.delete(waiter);
            if (waiters.size === 0) goalEventWaiters.delete(requestId);
          }
        },
        release: async () => {
          if (released) return;
          released = true;
          releaseQuestionTarget();
          authority.disconnectActiveRunner();
          await registration.release();
        },
      };
    },
  };
}
