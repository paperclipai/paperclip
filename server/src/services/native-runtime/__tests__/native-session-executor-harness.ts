import {
  activityLog,
  budgetReservations,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import type {
  NativeExecutionInput,
  NativeExecutionInputV1,
  PrpEvent,
} from "@paperclipai/paperclip-runner";
import type * as completionFeedback from "../native-completion-feedback.js";

export type BackendFactoryOptions = {
  runnerInstanceId?: string;
  acpxRuntimeDirectory?: string;
  workingDirectoryAuthority?: "local_filesystem" | "remote_runner" | "runner_prepared_launch";
  codexTransportFactory?: (recoveryContext?: {
    persistedSession?: {
      driverSessionId: string;
      providerSessionId?: string | null;
      activeTurnId?: string | null;
    };
  }) => unknown;
  dynamicToolHandler?: (call: unknown) => Promise<unknown>;
  acpxDynamicToolHandler?: (call: unknown) => Promise<unknown>;
  dynamicTools?: unknown[];
  completionFeedback?: (result: Parameters<typeof completionFeedback.nativeCompletionFeedback>[2]) => Promise<string>;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
};

export type RunnerTransportOptions = {
  deferRemoteSkills?: boolean;
  inheritControllerNetworkSettings?: boolean;
  authorityRunId?: string;
  onAccountingEvent?: (event: PrpEvent) => Promise<void>;
  onCredentialsUpdated?: (event: PrpEvent) => Promise<void>;
  onRecoveryAccountingEvent?: (
    event: PrpEvent,
    identity: import("../../../vendor/paperclip-runner/index.js").DurableRecoveryIdentity,
  ) => Promise<void>;
  environment?: NodeJS.ProcessEnv;
  acpxRuntimeDirectory?: string;
  adoptExistingRunner?: { pid: number; isAlive: () => Promise<boolean> | boolean };
  stateDirectory?: string;
  runnerBinary?: string;
  prpIdentity?: {
    runnerInstanceId: string;
    environmentLeaseId: string;
    runId: string;
  };
  provider?: "cursor_cloud" | "codex" | "opencode" | "acpx";
  cursorCloud?: Extract<NativeExecutionInput["provider"], { kind: "cursor_cloud" }>["cursorCloud"];
  lifecyclePolicy?: NativeExecutionInput["session"]["lifecyclePolicy"];
  opencodePermissionMode?: "allow" | "ask" | "deny";
  acpxAgent?: "claude" | "codex";
  acpxPermissionMode?: "approve-all" | "approve-paperclip" | "approve-reads" | "deny-all";
  resumeActiveTurnId?: string | null;
  resumeProviderSession?: {
    driverSessionId: string;
    providerSessionId?: string | null;
    activeTurnId?: string | null;
  };
  archiveExternalRunnerState?: (input: {
    archiveKey: string;
    priorIdentity: {
      runnerInstanceId: string;
      environmentLeaseId: string;
      runId: string;
      normalizedSessionId: string;
      turnId: string;
      itemId: string;
    };
  }) => Promise<Record<string, unknown>>;
};

export const durableControlPlaneState = (identity: Record<string, unknown>) => ({
  schema: "paperclip.runner.durable.control-plane-state.v1",
  identity,
});

export const durableRunnerState = (identity: Record<string, unknown>, lifecycle: string) => ({
  schema: "paperclip.runner.durable.state.v1",
  ...identity,
  lifecycle,
});

export const execution = {
  schema: "paperclip.native-execution-input.v1",
  provider: { kind: "codex", model: null },
  binding: {
    companyId: "company",
    runId: "run-native-cancel",
    issueId: "issue",
    agentId: "agent",
    executionWorkspaceId: "workspace",
  },
  task: {
    identifier: "PAP-NATIVE",
    title: "Exercise the native session",
    description: null,
    prompt: "Complete the native session test task.",
    workMode: "standard",
  },
  workspace: {
    cwd: "/tmp/paperclip-native-session-test",
    repoUrl: null,
    repoRef: null,
    branchName: null,
  },
  session: {
    normalizedSessionId: "session-native-cancel",
    driverKind: "codex_app_server",
    protocolVersion: 1,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
  },
  completionContract: {
    id: "contract",
    sha256: "sha",
    schemaVersion: "paperclip.completion-contract.v1",
    contract: {
      revision: "1",
      objective: "Exercise the native session.",
      criteria: [{ id: "objective", requirement: "The session completes." }],
    },
  },
  interactionResponses: [],
  credentialBindings: [],
} as NativeExecutionInputV1;

export type LeaseCoordinator = {
  controllerBootId?: string;
  controllerPid?: number;
  controllerGeneration?: number;
  recoveryState?: string;
  recoveryHistory?: Array<Record<string, unknown>>;
  runId: string;
  companyId: string;
  issueId: string;
  phase: string;
  attempt: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  resultId: string | null;
};

export function leaseDb(
  boundExecution: NativeExecutionInput = execution,
  coordinatorOverrides: Partial<LeaseCoordinator> = {},
  runResultJson: Record<string, unknown> = {},
  updates: Array<{ table: unknown; values: Record<string, unknown> }> = [],
  runnerProfileJson: Record<string, unknown> = {},
  runStatus = "running",
  priorAccountingEvents: PrpEvent[] = [],
): Db {
  const coordinator: LeaseCoordinator = {
    runId: boundExecution.binding.runId,
    companyId: boundExecution.binding.companyId,
    issueId: boundExecution.binding.issueId,
    phase: "observed",
    attempt: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    resultId: null,
    ...coordinatorOverrides,
  };
  const update = (table: unknown) => ({
    set: (values: Record<string, unknown>) => {
      return {
        where: () => {
          updates.push({ table, values });
          const result = Promise.resolve([]) as unknown as Promise<unknown[]> & {
            returning: () => Promise<Array<{ runId: string }>>;
          };
          result.returning = () => Promise.resolve([{ runId: coordinator.runId, nextEventSeq: 2 }]);
          return result;
        },
      };
    },
  });
  const select = () => ({
    from: (table: unknown) => {
      const rows =
        table === nativeRunFinalizations
          ? [coordinator]
          : table === heartbeatRuns
            ? [
                {
                  id: boundExecution.binding.runId,
                  agentId: boundExecution.binding.agentId,
                  companyId: boundExecution.binding.companyId,
                  nativeIssueId: boundExecution.binding.issueId,
                  nativeSessionId:
                    boundExecution.session.normalizedSessionId ?? `session-${boundExecution.binding.runId}`,
                  runnerInstanceId: "runner",
                  completionContractId: boundExecution.completionContract.id,
                  completionContractSha256: boundExecution.completionContract.sha256,
                  resultJson: runResultJson,
                  runnerProfileJson,
                  runtimeMode: "native",
                  status: runStatus,
                },
              ]
            : table === issues
              ? [
                  {
                    id: boundExecution.binding.issueId,
                    companyId: boundExecution.binding.companyId,
                    assigneeAgentId: boundExecution.binding.agentId,
                    status: "in_progress",
                    executionRunId: boundExecution.binding.runId,
                    checkoutRunId: null,
                  },
                ]
              : table === budgetReservations
                ? [{ id: "original-held-reservation" }]
                : table === activityLog
                  ? [{ id: (runResultJson.nativeCancellation as Record<string, unknown> | undefined)?.intentAuditId }]
                  : table === heartbeatRunEvents
                    ? priorAccountingEvents.map((event, seq) => ({
                        seq,
                        eventType: event.eventType,
                        sourceSeq: event.sourceSeq,
                        payload: { prpEvent: event },
                      }))
                    : [];
      const query = {
        then: Promise.resolve(rows).then.bind(Promise.resolve(rows)),
        leftJoin: () => query,
        where: () => query,
        orderBy: () => query,
        for: () => query,
        limit: () => query,
      };
      return query;
    },
  });
  const insert = (table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      updates.push({ table, values });
      const query = {
        returning: async () => [values],
        onConflictDoUpdate: () => query,
        onConflictDoNothing: () => query,
        then: Promise.resolve([values]).then.bind(Promise.resolve([values])),
      };
      return query;
    },
  });
  const tx = {
    insert,
    execute: async () => [],
    select,
    update,
  };
  return {
    insert,
    select,
    transaction: async (operation: (transaction: Db) => Promise<unknown>) => operation(tx as unknown as Db),
    update,
  } as unknown as Db;
}
