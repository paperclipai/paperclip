import { measureRunPhase, recordRunWorktree } from "../execution-preparation-timing.js";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isNonRetryablePluginTaskError, readPluginTaskError } from "../plugin-task-error.js";
import { isRunnerRevisionMismatch } from "../runner-revision-mismatch.js";
import { environmentTaskOperationSchema, environmentTaskResultSchema, parseEnvironmentTaskResult, type PluginEnvironmentTaskOperation, type PluginEnvironmentTaskResult, type PluginEnvironmentTaskCredential } from "@paperclipai/plugin-sdk";
import type { RunnerIngressEndpoint } from "@paperclipai/adapter-utils/runner-connectivity";
import { RUNNER_PRP_PROTOCOL_MIN, RUNNER_PRP_PROTOCOL_MAX, acpxProfileSupportsHostParking, runnerHarnessSupportsHostParking, runnerLaunchPreparationDigest, runnerLaunchRunDigest, type AcpxHostParkingProfileInput, type RunnerProcessHandle, type RunnerProcessLaunchSpec,
  type DurablePrpControlPlane, type RunnerExecutionDriver, type RunnerReleaseResumeOutcome, type RunnerLaunchPreparer, type DurableRecoveryIdentity, type PrpEvent,
} from "../../vendor/paperclip-runner/index.js";
import { connectRunnerPrpIngress } from "../../realtime/runner-prp-outbound.js";
import { redactSensitiveText } from "../../redaction.js";
import type { NativeExecutionContext } from "./native-execution-context.js";
import {
  RemoteRunnerRecoveryError,
  SETTLED_EXIT_PROOF_READ_STATE_TIMEOUT_MS,
  attachRemoteRunnerRecoveryDiagnostic,
  diagnosticMatchesSettledRunnerExit,
  formatStoppedPluginTaskCompletionDiagnostic,
  formatStoppedPluginTaskStatus,
  readRemoteRunnerRecoveryError,
  readStoppedPluginTaskCompletionDiagnostic,
  readStoppedPluginTaskDiagnostics,
  runnerStateMatchesSettledExitPolicy,
  type SettledRemoteRunnerExitPolicy,
} from "./remote-runner-recovery-diagnostics.js";

import {
  pluginRunnerStateMatchesIdentity,
  recordSettledPluginRunnerTaskExitState,
} from "./predecessor-retirement.js";
import { createSameTaskRetirementTransport } from "./plugin-runner-task-retirement.js";

const RELAUNCH_TICKET_TTL_MS = 60_000;
const REATTACHMENT_RETRY_DELAYS_MS = [100, 300] as const;

async function retryReattachmentPluginTaskOperation<T>(
  operation: () => Promise<T>,
  deadlineMs: number,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (readRemoteRunnerRecoveryError(error)) throw error;
      const meta = readPluginTaskError(error);
      const backoffMs = REATTACHMENT_RETRY_DELAYS_MS[attempt];
      if (!meta || isNonRetryablePluginTaskError(meta) || backoffMs === undefined || Date.now() + backoffMs >= deadlineMs) {
        throw error;
      }
      await new Promise<void>(resolve => setTimeout(resolve, backoffMs));
      if (Date.now() >= deadlineMs) throw error;
    }
  }
}

async function createStoppedPluginRunnerTaskError(
  task: (operation: unknown) => Promise<unknown>,
  identity: unknown,
  status: Extract<PluginEnvironmentTaskResult, { kind: "status" }>,
  mapError?: (error: unknown) => unknown,
  settledExitPolicy?: SettledRemoteRunnerExitPolicy,
): Promise<unknown> {
  const operation = environmentTaskOperationSchema.parse({ kind: "read_state", identity });
  const readStateTimeoutMs = settledExitPolicy ? SETTLED_EXIT_PROOF_READ_STATE_TIMEOUT_MS : undefined;
  const readStateDeadline = readStateTimeoutMs !== undefined ? Date.now() + readStateTimeoutMs : 0;
  const { durableState, readStateRecord, exitedDiagnostics } =
    operation.kind === "read_state"
      ? await readStoppedPluginTaskDiagnostics({
          status,
          readState: readStateTimeoutMs !== undefined
            ? () => retryReattachmentPluginTaskOperation(() => task(operation), readStateDeadline)
            : () => task(operation),
          parseStateResult: (raw) => environmentTaskResultSchema.parse(raw),
          matchesIdentity: (state) => pluginRunnerStateMatchesIdentity(state, operation.identity),
          redact: redactSensitiveText,
          ...(readStateTimeoutMs !== undefined ? { timeoutMs: readStateTimeoutMs } : {}),
        })
      : { durableState: "not_retained" as const, readStateRecord: undefined, exitedDiagnostics: {} };
  const error = new RemoteRunnerRecoveryError({
    stage: "process_verification",
    reason: "process_not_running",
    ...exitedDiagnostics,
    runnerExitEvidence: formatStoppedPluginTaskStatus(status, durableState),
  });
  if (
    settledExitPolicy &&
    readStateRecord &&
    diagnosticMatchesSettledRunnerExit(error.remoteRunnerRecovery, settledExitPolicy) &&
    runnerStateMatchesSettledExitPolicy(readStateRecord, settledExitPolicy)
  ) {
    recordSettledPluginRunnerTaskExitState(error, readStateRecord);
  }
  return mapError ? mapError(error) : error;
}

export async function verifyPluginRunnerTaskReattachment(
  task: (operation: unknown) => Promise<unknown>,
  identity: unknown,
  settledExitPolicy?: SettledRemoteRunnerExitPolicy,
): Promise<void> {
  const operation = environmentTaskOperationSchema.parse({ kind: "read_state", identity });
  if (operation.kind !== "read_state") throw new Error("Plugin Runner recovery identity unavailable");
  let rawStatus: unknown;
  try {
    rawStatus = await retryReattachmentPluginTaskOperation(
      () => task({ kind: "status" }),
      Date.now() + DEFAULT_STATUS_READ_WINDOW_MS,
    );
  } catch (error) {
    if (readRemoteRunnerRecoveryError(error)) throw error;
    throw attachRemoteRunnerRecoveryDiagnostic(error, {
      stage: "process_verification",
      reason: "probe_transport_failed",
    });
  }
  const parsedStatus = environmentTaskResultSchema.safeParse(rawStatus);
  if (!parsedStatus.success || parsedStatus.data.kind !== "status") {
    throw new RemoteRunnerRecoveryError({ stage: "process_verification", reason: "probe_failed" });
  }
  const status = parsedStatus.data;
  if (status.executionStopped === true) {
    throw await createStoppedPluginRunnerTaskError(task, identity, status, undefined, settledExitPolicy);
  }
  if (status.phase !== "running") {
    throw new RemoteRunnerRecoveryError({ stage: "process_verification", reason: "probe_failed" });
  }
  let rawState: unknown;
  try {
    rawState = await task(operation);
  } catch (error) {
    if (readRemoteRunnerRecoveryError(error)) throw error;
    throw attachRemoteRunnerRecoveryDiagnostic(error, {
      stage: "runner_state",
      reason: "state_read_failed",
    });
  }
  const parsedState = environmentTaskResultSchema.safeParse(rawState);
  if (!parsedState.success || parsedState.data.kind !== "state") {
    throw new RemoteRunnerRecoveryError({
      stage: "runner_state",
      reason: "state_invalid",
    });
  }
  if (!pluginRunnerStateMatchesIdentity(parsedState.data.state, operation.identity)) {
    throw attachRemoteRunnerRecoveryDiagnostic(
      new Error("Plugin Runner adoption identity mismatch"),
      {
        stage: "process_verification",
        reason: "process_identity_changed",
      },
    );
  }
}

export function pluginRunnerHarnessSupportsReleaseResume(
  harness: string,
  acpxProfile?: AcpxHostParkingProfileInput | null,
): boolean {
  if (acpxProfile !== undefined) {
    return acpxProfileSupportsHostParking(harness, acpxProfile);
  }
  return runnerHarnessSupportsHostParking(harness);
}

/** Adapts a lease-bound task provider to the existing native process owner.
 * No provider pid is treated as a local pid. Only executionStopped settles it.
 */
const DEFAULT_STATUS_READ_WINDOW_MS = 45_000;
const DEFAULT_STATUS_POLL_BACKOFF_MS = [50, 100, 200, 350, 500] as const;
const DEFAULT_STARTUP_STATUS_POLL_BACKOFF_MS = [20, 40, 75, 100, 150, 200] as const;
const DEFAULT_PROJECT_AUTH_RETRY_BACKOFF_MS = [250, 1_000, 2_000, 4_000] as const;
export const PROJECT_AUTH_MAX_ATTEMPTS = 10;
export const projectAuthRetryBackoffMs = (attempt: number) =>
  DEFAULT_PROJECT_AUTH_RETRY_BACKOFF_MS[Math.min(attempt, DEFAULT_PROJECT_AUTH_RETRY_BACKOFF_MS.length - 1)]!;
const MAX_STOP_ATTEMPTS = 5, STOP_RETRY_WINDOW_MS = 2_000;
const PROJECT_AUTH_RETRY_WINDOW_MS = 45_000;

export function createPluginRunnerTaskOwner(input: {
  executionContext?: NativeExecutionContext;
  taskId: string;
  task: (operation: unknown, options?: { expectedTaskId?: string }) => Promise<unknown>;
  projectIds: readonly string[];
  harness: string;
  acpxProfile?: AcpxHostParkingProfileInput | null;
  projectAuthCheckVersion?: 1;
  resumeFrom?: string;
  priorIdentity?: DurableRecoveryIdentity;
  /** Current authenticated lease owner; the restored PRP identity may belong to its predecessor. */
  authorityRunId?: string;
  credentialIdentity?: string;
  accountIdentity?: string;
  credential?: PluginEnvironmentTaskCredential;
  onCredentials?: (credential: PluginEnvironmentTaskCredential) => Promise<void>;
  onCredentialsUpdated?: (event: PrpEvent) => Promise<void>;
  onSessionRetained?: (state: Record<string, unknown>) => Promise<void>;
  onDispatched?: () => Promise<void> | void;
  pollMs?: number;
  warmTaskVersion?: 1;
  releaseResumeVersion?: 1;
  resumeLaunchInputsVersion?: 1;
  resumeRelaunchedRunnerVersion?: 1;
  resumeIdentityVersion?: 1;
  relaunch?: { source: DurableRecoveryIdentity; runner: { version: string; digest: string } };
  releasedSourceRunner?: { version: string; digest: string };
  launchDigestVersion?: 1;
  releasedSource?: DurableRecoveryIdentity;
  sessionHandoff?: boolean;
  githubBroker?: { url: string; token: string };
  githubCredentialBrokerVersion?: 1;
  configuredEnvironmentVersion?: 1;
  configuredEnvironment?: Readonly<Record<string, string>>;
  adoptIdentity?: DurableRecoveryIdentity;
  settledExitPolicy?: SettledRemoteRunnerExitPolicy;
  mapReattachmentError?: (error: unknown) => unknown;
}) {
  const taskId = input.taskId;
  if (!taskId) throw new Error("Plugin Runner physical task unavailable");
  const explicitPollMs = input.pollMs;
  const pollDelayMs = (attempt: number) =>
    explicitPollMs ?? DEFAULT_STATUS_POLL_BACKOFF_MS[Math.min(attempt, DEFAULT_STATUS_POLL_BACKOFF_MS.length - 1)]!;
  const startupPollDelayMs = (attempt: number) =>
    explicitPollMs ?? DEFAULT_STARTUP_STATUS_POLL_BACKOFF_MS[Math.min(attempt, DEFAULT_STARTUP_STATUS_POLL_BACKOFF_MS.length - 1)]!;
  const projectAuthRetryDelayMs = (attempt: number) => explicitPollMs ?? projectAuthRetryBackoffMs(attempt);
  let registrationGeneration = 0;
  let registeredAuthority: DurablePrpControlPlane | null = null;
  let relaunchProgress: "none" | "sent" | "refused" = "none";
  let activeOutbound: ReturnType<typeof connectRunnerPrpIngress> | null = null;
  let activeOutboundAuthority: DurablePrpControlPlane | null = null;
  let activeOutboundCanRecord: (() => boolean) | null = null;
  let markActiveOutboundHandedOff: (() => void) | null = null;
  let preparedLaunchId: string | undefined;
  let lastPreparedHostInputsJson: string | null = null;
  const hostInputsFingerprint = () =>
    JSON.stringify({
      taskId,
      harness: input.harness,
      projectIds: [...input.projectIds],
      accountIdentity: input.accountIdentity ?? null,
      credentialIdentity: input.credentialIdentity ?? null,
      githubBroker: input.githubBroker ?? null,
      configuredEnvironment:
        input.configuredEnvironmentVersion === 1 ? (input.configuredEnvironment ?? null) : null,
    });
  const relaunchedTask = !input.adoptIdentity && input.resumeIdentityVersion === 1 ? input.relaunch?.source : undefined;
  let preparedIdentity: DurableRecoveryIdentity | undefined = input.adoptIdentity ?? relaunchedTask;
  let launched = !!(input.adoptIdentity ?? relaunchedTask);
  let launchIdentity = input.adoptIdentity ?? relaunchedTask;
  let stopRequested = false;
  let stopSent = false;
  let stopRequestInFlight: Promise<void> | null = null;
  let stopInFlight: Promise<void> | null = null;
  let released = false;
  let submitted = launched;
  let detached = false;
  let detachGeneration = 0;
  let retireInFlight: Promise<boolean> | null = null;
  let retiredBySupersededCleanup = false;
  let prpAuthenticated = false;
  let adoptionVerified = false;
  let reattachmentInFlight: Promise<void> | null = null;
  let reattachmentExited = false;
  let reattachmentFailed = false;
  let adoptedExitErrorPromise: Promise<Error | null> | null = null;
  let markReady!: () => void;
  let failReady!: (error: unknown) => void;
  let submitAcceptedSettled = launched;
  let markSubmitAccepted!: () => void;
  let failSubmitAccepted!: (error: unknown) => void;
  const submitAccepted = new Promise<void>((resolve, reject) => {
    markSubmitAccepted = () => {
      submitAcceptedSettled = true;
      resolve();
    };
    failSubmitAccepted = reject;
  });
  void submitAccepted.catch(() => undefined);
  if (launched) markSubmitAccepted();
  let confirmStopped: (code: number, error?: Error, diagnostic?: string) => void = () => {};
  let stoppedState: Extract<PluginEnvironmentTaskResult, { kind: "status" }> | undefined;
  let completed = false;
  let retiredBeforeClaim = false;
  let rejectFailure!: (error: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
  void failure.catch(() => undefined);
  const pendingLaunch = () => {
    const launch = new Promise<void>((resolve, reject) => { markReady = resolve; failReady = reject; });
    void launch.catch(() => undefined);
    return launch;
  };
  let running = pendingLaunch();
  if (input.adoptIdentity) markReady();
  const configuredEnvironmentFields = (launchesRunner: boolean) =>
    input.configuredEnvironmentVersion === 1 && launchesRunner ? { configuredEnvironment: { ...input.configuredEnvironment } } : {};
  let configuredEnvironmentDelivered: boolean | undefined = launched ? undefined : false;
  const retirementTransport = createSameTaskRetirementTransport(taskId);
  const call = async (operation: PluginEnvironmentTaskOperation) => {
    const phase = ({ prepare: "execution.plugin_prepare", check_project_auth: "execution.plugin_project_auth",
      submit: "execution.plugin_submit", connection: "execution.plugin_connection" } as const)[operation.kind as "prepare" | "check_project_auth" | "submit" | "connection"];
    const taskFn = retirementTransport.resolve(operation.kind, input.task);
    return parseEnvironmentTaskResult(operation, taskId, await (phase
      ? measureRunPhase(phase, () => taskFn(operation, { expectedTaskId: taskId })) : taskFn(operation, { expectedTaskId: taskId })));
  };
  const sendStopOnce = (allowDetached = false): Promise<void> => {
    if (stopSent) return Promise.resolve();
    if (stopRequestInFlight) return stopRequestInFlight;
    const generation = detachGeneration;
    const isCancelledByDetach = () => (!allowDetached && detached) || detachGeneration !== generation;
    let request!: Promise<void>;
    request = (async () => {
      const deadline = Date.now() + STOP_RETRY_WINDOW_MS;
      for (let attempt = 0; ; attempt++) {
        if (isCancelledByDetach()) throw new Error("Plugin Runner termination cancelled");
        try {
          await call({ kind: "stop" });
          if (isCancelledByDetach()) throw new Error("Plugin Runner termination cancelled");
          stopSent = true;
          return;
        } catch (error) {
          if (isCancelledByDetach()) throw new Error("Plugin Runner termination cancelled");
          const pluginTaskError = readPluginTaskError(error), backoffMs = pollDelayMs(attempt);
          if (!pluginTaskError || isNonRetryablePluginTaskError(pluginTaskError) || attempt + 1 >= MAX_STOP_ATTEMPTS || Date.now() + backoffMs > deadline) {
            throw error;
          }
          await delay(backoffMs);
          if (isCancelledByDetach()) throw new Error("Plugin Runner termination cancelled");
          if (Date.now() >= deadline) throw error;
        }
      }
    })().finally(() => {
      if (stopRequestInFlight === request) stopRequestInFlight = null;
    });
    stopRequestInFlight = request;
    return request;
  };
  let removeStartupAbort = () => {};
  const bindStartupAbort = () => {
    removeStartupAbort();
    const context = input.executionContext;
    if (!context) return;
    const abort = () => {
      if (input.executionContext !== context || !context.active) return;
      stopRequested = true;
      void sendStopOnce().catch(rejectFailure);
    };
    context.signal.addEventListener("abort", abort, { once: true });
    removeStartupAbort = () => context.signal.removeEventListener("abort", abort);
    if (context.signal.aborted) abort();
  };
  bindStartupAbort();
  const checkProjectAuth = async (configurationId:string) => {
    if (input.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner managed project authentication validation unavailable");
    const provider = input.harness === "codex" ? "openai" : input.harness === "claude" ? "anthropic" : input.harness;
    const retryDeadline = Date.now() + PROJECT_AUTH_RETRY_WINDOW_MS;
    const currentDeadline = () =>
      input.executionContext ? Math.min(retryDeadline, input.executionContext.deadlineAtMs) : retryDeadline;
    let validation!: PluginEnvironmentTaskResult;
    for (let attempt = 0; ; attempt++) {
      try {
        validation = await call({kind:"check_project_auth",configurationId,provider,projectIds:[...input.projectIds]});
        break;
      } catch (error) {
        if (released || stopRequested || input.executionContext?.signal.aborted) throw new Error("Plugin Runner preparation cancelled");
        const pluginTaskError = readPluginTaskError(error), backoffMs = projectAuthRetryDelayMs(attempt);
        if (!pluginTaskError || pluginTaskError.retryable !== true || isNonRetryablePluginTaskError(pluginTaskError) || attempt + 1 >= PROJECT_AUTH_MAX_ATTEMPTS || Date.now() + backoffMs >= currentDeadline()) {
          throw error;
        }
        await delay(backoffMs, undefined, input.executionContext ? { signal: input.executionContext.signal } : undefined).catch(() => {});
        if (released || stopRequested || input.executionContext?.signal.aborted) throw new Error("Plugin Runner preparation cancelled");
        if (Date.now() >= currentDeadline()) throw error;
      }
    }
    if (released || stopRequested) throw new Error("Plugin Runner preparation cancelled");
    if (validation.kind !== "project_auth" || !validation.allowed || validation.configurationId !== configurationId
      || validation.provider !== provider) throw new Error("Plugin Runner project authentication conflicts with the selected managed account");
  };
  const authorizeRunnerAdoption = async (configurationId: string, identity: DurableRecoveryIdentity) => {
    if (released || stopRequested) throw new Error("Plugin Runner preparation cancelled");
    if (!input.adoptIdentity || Object.entries(input.adoptIdentity).some(([key, value]) => identity[key as keyof DurableRecoveryIdentity] !== value)) {
      throw new Error("Plugin Runner adoption identity mismatch");
    }
    await checkProjectAuth(configurationId);
    preparedLaunchId = configurationId;
  };
  const prepareLaunch: RunnerLaunchPreparer = async (requirements, recovery) => {
    if (released || stopRequested) throw new Error("Plugin Runner preparation cancelled");
    // Reconnecting the previous authority must not prepare it through the new run's lease.
    if (recovery && input.adoptIdentity && Object.entries(input.adoptIdentity).every(([key,value]) => requirements.identity[key as keyof DurableRecoveryIdentity] === value)) {
      await authorizeRunnerAdoption(recovery.configurationId, requirements.identity);
      return recovery;
    }
    const authorityRunId = input.authorityRunId ?? input.executionContext?.execution.binding.runId;
    if (authorityRunId && requirements.identity.runId !== authorityRunId) {
      throw new Error("Plugin Runner source reconciliation unavailable");
    }
    if (input.githubBroker && input.githubCredentialBrokerVersion !== 1) {
      throw new Error("Update the environment plugin to support the GitHub credential broker v1");
    }
    const preparationDigest = input.launchDigestVersion === 1 ? runnerLaunchPreparationDigest(requirements) : undefined;
    let result: PluginEnvironmentTaskResult;
    try {
      result = await call(environmentTaskOperationSchema.parse({ kind: "prepare", requirements,
        ...(preparationDigest ? { preparationDigest, runDigest: runnerLaunchRunDigest(preparationDigest, requirements) } : {}),
        ...(input.githubBroker ? { githubBroker: input.githubBroker } : {}),
        projectIds: [...input.projectIds], ...(recovery ? { recovery } : {}),
        ...(input.resumeFrom && (!authorityRunId || !launchIdentity || launchIdentity.runId === authorityRunId)
          ? { resumeFrom: input.resumeFrom } : {}),
        ...(input.accountIdentity ? { accountIdentity: input.accountIdentity } : {}),
        ...(launched && preparedIdentity && requirements.identity.runId !== preparedIdentity.runId
          ? { priorIdentity: preparedIdentity } : {}),
      }));
    } catch (error) {
      if (released || stopRequested) throw new Error("Plugin Runner preparation cancelled");
      throw error;
    }
    if (released || stopRequested) throw new Error("Plugin Runner preparation cancelled");
    if (result.kind !== "prepared") throw new Error("Plugin Runner preparation unavailable");
    if (input.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner managed project authentication validation unavailable");
    if (!result.projectAuthChecked && (launched || !result.projectAuthCheckAtSubmit)) await checkProjectAuth(result.launch.configurationId);
    preparedLaunchId = result.launch.configurationId;
    preparedIdentity = requirements.identity;
    lastPreparedHostInputsJson = hostInputsFingerprint();
    return result.launch;
  };
  const readRunnerState = async () => {
    const identity = submitted ? preparedIdentity : input.priorIdentity ?? preparedIdentity;
    if (!identity) throw new Error("Plugin Runner state identity unavailable");
    const result = await call({ kind: "read_state", identity,
      ...(!submitted && input.resumeFrom ? { resumeFrom: input.resumeFrom } : {}),
    });
    if (result.kind !== "state") throw new Error("Plugin Runner state unavailable");
    return result.state;
  };
  const recordStatusState = (state: Extract<PluginEnvironmentTaskResult, { kind: "status" }>) => {
    if (state.executionStopped === true && !stoppedState) {
      stoppedState = state;
      const code = state.exitCode ?? (state.phase === "completed" ? 0 : 1);
      const identity = submitted ? preparedIdentity : input.priorIdentity ?? preparedIdentity;
      if (submitted && !stopRequested && !released && identity && (state.phase !== "completed" || code !== 0)) {
        return readStoppedPluginTaskCompletionDiagnostic({
          status: state,
          readState: () => call({ kind: "read_state", identity, ...(!submitted && input.resumeFrom ? { resumeFrom: input.resumeFrom } : {}) }),
          parseStateResult: (raw: unknown) => environmentTaskResultSchema.safeParse(raw).data ?? null,
          matchesIdentity: (durableState: Record<string, unknown>) => pluginRunnerStateMatchesIdentity(durableState, { ...identity }),
          redact: redactSensitiveText,
        }).then((diagnostic) => {
          confirmStopped(code, undefined, diagnostic);
          return state;
        });
      }
      confirmStopped(code, undefined, formatStoppedPluginTaskCompletionDiagnostic({ status: state, exitedDiagnostics: {}, durableState: "not_retained", redact: redactSensitiveText }));
    }
    return state;
  };
  const probeStatusOnce = async (
    shouldRecord = () => true,
    onError?: (error: unknown) => void,
  ) => {
    if (stoppedState) return stoppedState;
    try {
      const state = await call({ kind: "status" });
      if (state.kind === "status" && shouldRecord()) return recordStatusState(state);
    } catch (error) {
      onError?.(error);
      /* A failed read is not proof that execution stopped. */
    }
    return stoppedState;
  };
  const readStatus = async (deadline = Date.now() + DEFAULT_STATUS_READ_WINDOW_MS, stopEarly?: () => boolean) => {
    let attempt = 0;
    let lastError: unknown;
    for (;;) {
      if (stopEarly?.()) return undefined;
      lastError = undefined;
      const state = await probeStatusOnce(undefined, error => {
        lastError = error;
      });
      if (state) return state;
      if (stopEarly?.()) return undefined;
      const pluginTaskError = lastError !== undefined ? readPluginTaskError(lastError) : null;
      if ((pluginTaskError && isNonRetryablePluginTaskError(pluginTaskError)) || Date.now() >= deadline) {
        throw new Error(
          "Plugin Runner status unavailable; reconcile the saved task",
          lastError !== undefined ? { cause: lastError } : undefined,
        );
      }
      await delay(pollDelayMs(attempt++));
    }
  };
  const pollUntilStopped = async (deadline: number, shouldContinue = () => true) => {
    let observedStatus = Boolean(stoppedState);
    let lastError: unknown;
    let attempt = 0;
    while (!stoppedState && shouldContinue()) {
      const state = await probeStatusOnce(shouldContinue, error => {
        lastError = error;
      });
      if (state) {
        observedStatus = true;
        lastError = undefined;
      }
      if (state?.executionStopped === true) return { stopped: true, observedStatus, lastError };
      if (!shouldContinue() || Date.now() >= deadline) break;
      await delay(pollDelayMs(attempt++));
    }
    return { stopped: Boolean(stoppedState), observedStatus, lastError };
  };
  const stopAndConfirm = (allowDetached = false) => {
    if (stopSent && stoppedState?.executionStopped === true) return Promise.resolve();
    if (stopInFlight) return stopInFlight;
    const generation = detachGeneration;
    const isCancelledByDetach = () => (!allowDetached && detached) || detachGeneration !== generation;
    let inflight!: Promise<void>;
    inflight = (async () => {
      await sendStopOnce(allowDetached);
      if (isCancelledByDetach()) throw new Error("Plugin Runner termination cancelled");
      const { stopped, observedStatus, lastError } = await pollUntilStopped(
        Date.now() + 15_000,
        () => !isCancelledByDetach(),
      );
      if (isCancelledByDetach()) throw new Error("Plugin Runner termination cancelled");
      if (stopped) return;
      throw new Error(
        observedStatus
          ? "Plugin Runner termination is unconfirmed; retain the lease for cleanup"
          : "Plugin Runner status unavailable; reconcile the saved task",
        lastError !== undefined ? { cause: lastError } : undefined,
      );
    })().finally(() => {
      if (stopInFlight === inflight) stopInFlight = null;
    });
    stopInFlight = inflight;
    return inflight;
  };
  const relaunchStopped = (spec: RunnerProcessLaunchSpec, relaunch: NonNullable<typeof input.relaunch>): RunnerProcessHandle => {
    const native = spec.nativeRunner;
    const source = relaunch.source;
    const authority = registeredAuthority;
    if (!native || native.lifecyclePolicy?.mode !== "warm" || !authority || !preparedIdentity
      || Object.entries(preparedIdentity).some(([key, value]) => native.identity[key as keyof DurableRecoveryIdentity] !== value)
      || (["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"] as const).some(key => native.identity[key] !== source[key])
      || native.identity.runId === source.runId) {
      throw new Error("Plugin Runner relaunch identity mismatch");
    }
    requireReleaseResume();
    relaunchProgress = "none";
    running = pendingLaunch();
    const operation = environmentTaskOperationSchema.parse({ kind: "resume", identity: source, bootstrapTicket: native.ticket,
      ...resumeLaunchFields(),
      runner: { runId: native.identity.runId, turnId: native.identity.turnId, itemId: native.identity.itemId } });
    launchIdentity = native.identity;
    configuredEnvironmentDelivered = "configuredEnvironment" in operation;
    const child: RunnerProcessHandle["child"] = { exitCode: null, signalCode: null,
      kill: () => { stopRequested = true; if (!stoppedState && !detached) void stopAndConfirm().catch(rejectFailure); return true; } };
    const completion = new Promise<Awaited<RunnerProcessHandle["completion"]>>(resolve => {
      confirmStopped = (code, error, diagnostic) => {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        failReady(error ?? new Error("Plugin Runner stopped before connection"));
        resolve({ code, signal: null, stdout: "", stderr: error?.message ?? diagnostic ?? "" });
      };
    });
    const deadline = Date.now() + RELAUNCH_TICKET_TTL_MS;
    void (async () => {
      await input.onDispatched?.();
      for (;;) {
        if (released || stopRequested || detached) throw new Error("Plugin Runner startup cancelled");
        let result: PluginEnvironmentTaskResult;
        try {
          relaunchProgress = "sent";
          result = await call(operation);
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await delay(250);
          continue;
        }
        if (result.kind !== "resume") throw new Error("Plugin Runner resume result unavailable");
        if (result.outcome === "unavailable") {
          relaunchProgress = "refused";
          const state = await call({ kind: "status" }).catch(() => undefined);
          retiredBeforeClaim = state?.kind === "status" && state.executionStopped === true && state.sessionStateAvailable === true;
          throw new Error("native_runner_reuse_unavailable");
        }
        if (!result.runner) throw new Error("native_runner_released_state_unsettled");
        authority.acceptRelaunchedRunner(native.ticket, result.runner, relaunch.runner);
        markReady();
        return;
      }
    })().catch(error => {
      failReady(error);
      rejectFailure(error);
    });
    return { child, completion, restart: null };
  };
  const launcher = (spec: RunnerProcessLaunchSpec): RunnerProcessHandle => {
    if (launched && input.relaunch && input.resumeIdentityVersion === 1) return relaunchStopped(spec, input.relaunch);
    if (launched || released) throw new Error("Plugin Runner replacement requires a new task lease");
    const native = spec.nativeRunner;
    if (!preparedLaunchId) throw new Error("Plugin Runner launch requires preparation");
    if (!native || (native.lifecyclePolicy?.mode !== "per_turn" && !(native.lifecyclePolicy?.mode === "warm" && input.accountIdentity && input.warmTaskVersion === 1))
      || !preparedIdentity || Object.entries(preparedIdentity).some(([key, value]) => native.identity[key as keyof DurableRecoveryIdentity] !== value)) {
      throw new Error("Plugin Runner requires a structured per-turn native launch");
    }
    const operation = environmentTaskOperationSchema.parse({
      kind: "submit", preparedLaunchId, projectIds: [...input.projectIds], bootstrapTicket: native.ticket,
      ...(input.resumeFrom ? { resumeFrom: input.resumeFrom } : {}),
      ...(input.credentialIdentity ? { credentialIdentity: input.credentialIdentity } : {}),
      ...(input.accountIdentity ? { accountIdentity: input.accountIdentity } : {}),
      ...(input.credential ? { credential: input.credential } : {}),
      ...configuredEnvironmentFields(true),
      runner: { protocolMin: RUNNER_PRP_PROTOCOL_MIN, protocolMax: RUNNER_PRP_PROTOCOL_MAX,
        harness: input.harness,
        runnerId: native.identity.runnerInstanceId, leaseId: native.identity.environmentLeaseId,
        runId: native.identity.runId, sessionId: native.identity.normalizedSessionId,
        turnId: native.identity.turnId, itemId: native.identity.itemId },
      launch: { runnerVersion: native.runnerVersion, runnerDigest: native.runnerDigest,
        maxOutboxBytes: native.maxOutboxBytes, p0ReserveBytes: native.p0ReserveBytes,
        maxRuntimeMs: native.maxRuntimeMs, maxLifetimeMs: native.maxLifetimeMs,
        reconnectGraceMs: native.reconnectGraceMs, lifecyclePolicy: native.lifecyclePolicy,
      },
    });
    launchIdentity = native.identity;
    launched = true;
    configuredEnvironmentDelivered = "configuredEnvironment" in operation;
    const child: RunnerProcessHandle["child"] = { exitCode: null, signalCode: null,
      kill: () => {
        stopRequested = true;
        if (submitted && !stoppedState && !detached) void stopAndConfirm().catch(rejectFailure);
        return true;
      } };
    const completion = new Promise<Awaited<RunnerProcessHandle["completion"]>>(resolve => {
      confirmStopped = (code, error, diagnostic) => {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        failReady(error ?? new Error("Plugin Runner stopped before connection"));
        resolve({ code, signal: null, stdout: "", stderr: error?.message ?? diagnostic ?? "" });
      };
    });
    void (async () => {
      if (released || stopRequested) {
        const cancelError = new Error("Plugin Runner startup cancelled");
        failSubmitAccepted(cancelError);
        failReady(cancelError);
        confirmStopped(1);
        return;
      }
      environmentTaskOperationSchema.parse(operation);
      // Persist/mark dispatch before crossing the provider boundary. A lost reply
      // must reconcile this attempt and must never launch another task.
      await input.onDispatched?.();
      if (released || stopRequested) {
        const cancelError = new Error("Plugin Runner startup cancelled");
        failSubmitAccepted(cancelError);
        failReady(cancelError);
        confirmStopped(1);
        return;
      }
      submitted = true;
      const result = await call(operation).catch(async submitError => {
        if (isRunnerRevisionMismatch(submitError)) throw submitError;
        // Submission can have succeeded remotely. Inspect the same saved task.
        try {
          await readStatus();
        } catch (statusError) {
          if (readPluginTaskError(statusError)?.cause === "resource_not_found") {
            throw submitError;
          }
          if (statusError instanceof Error && statusError.cause === undefined) {
            throw new Error(statusError.message, { cause: submitError });
          }
          throw statusError;
        }
      });
      if (result?.kind === "admission_rejected") {
        submitted = false;
        removeStartupAbort();
        const error = new Error(`runner_task_admission_rejected: ${result.reason}`);
        failSubmitAccepted(error);
        rejectFailure(error);
        confirmStopped(1, error);
        return;
      }
      // A provider can accept before entry into the workspace. Wait for
      // running status or authenticated ingress, even on the overlap path.
      const stateAtSubmit = result?.kind === "accepted" && result.worktreeState;
      if (stateAtSubmit) {
        void running.then(() => recordRunWorktree(native.identity.runId, stateAtSubmit), () => {});
      }
      markSubmitAccepted();
      let pollAttempt = 0;
      while (child.exitCode === null) {
        if (detached || prpAuthenticated) return;
        if (stopRequested) { await stopAndConfirm(); return; }
        const state = await readStatus(undefined, () => detached || prpAuthenticated);
        if (!state || prpAuthenticated) return;
        if (state.phase === "running" && !stopRequested) {
          markReady();
          // PRP owns live failure detection; active and warm idle tasks must not keep polling Launcher.
          return;
        }
        if (state.executionStopped === true) return;
        const waitMs = startupPollDelayMs(pollAttempt++);
        await delay(waitMs);
      }
    })().catch(error => {
      failSubmitAccepted(error);
      if (stoppedState || prpAuthenticated) return;
      failReady(error);
      const baseMessage = "Plugin Runner operation failed; reconcile the saved task";
      const causeMessage = error instanceof Error ? error.message.trim() : typeof error === "string" ? error.trim() : "";
      const failureMessage = !causeMessage || causeMessage === baseMessage
        ? baseMessage
        : causeMessage.startsWith(`${baseMessage}:`)
          ? causeMessage
          : `${baseMessage}: ${causeMessage}`;
      rejectFailure(new Error(failureMessage, { cause: error }));
      if (!submitted) confirmStopped(1);
    });
    return { child, completion, restart: null };
  };
  const registration = async (authority: DurablePrpControlPlane, runId: string, signal?: AbortSignal, expectedIdentity?: DurableRecoveryIdentity) => {
    const desired = expectedIdentity ? structuredClone(expectedIdentity) : undefined;
    const generation = ++registrationGeneration;
    registeredAuthority = authority;
    let registrationReleased = false;
    let outboundHandedOff = false;
    let outbound: ReturnType<typeof connectRunnerPrpIngress> | null = null;
    let activation: Promise<void> | null = null;
    let prefetchedEndpoint: Promise<RunnerIngressEndpoint> | null = null;
    let quiesceExitProbe: Promise<void> | null = null;
    const canRecord = () => !released && !registrationReleased && !detached && generation === registrationGeneration;
    const canReuseLiveActiveOutbound = () =>
      launched &&
      !released &&
      !registrationReleased &&
      !stopRequested &&
      !detached &&
      !stoppedState &&
      !input.adoptIdentity &&
      !relaunchedTask &&
      !input.relaunch &&
      activeOutbound !== null &&
      activeOutboundAuthority === authority &&
      typeof authority.supportsInPlaceWarmRotation === "function" &&
      authority.supportsInPlaceWarmRotation();
    const endpoint = async (): Promise<RunnerIngressEndpoint> => {
      let raw: unknown;
      try {
        raw = await measureRunPhase("execution.plugin_connection", () =>
          input.task({ kind: "connection" }, { expectedTaskId: taskId }),
        );
      } catch (error) {
        if (input.adoptIdentity && !readRemoteRunnerRecoveryError(error)) {
          throw attachRemoteRunnerRecoveryDiagnostic(error, {
            stage: "process_verification",
            reason: "probe_transport_failed",
          });
        }
        throw error;
      }
      let result: PluginEnvironmentTaskResult;
      try {
        result = parseEnvironmentTaskResult({ kind: "connection" }, taskId, raw);
      } catch (error) {
        if (input.adoptIdentity && !readRemoteRunnerRecoveryError(error)) {
          throw attachRemoteRunnerRecoveryDiagnostic(error, {
            stage: "process_verification",
            reason: "probe_failed",
          });
        }
        throw error;
      }
      if (result.kind !== "connection") {
        const error = new Error("Plugin Runner connection unavailable");
        if (input.adoptIdentity) {
          throw attachRemoteRunnerRecoveryDiagnostic(error, {
            stage: "process_verification",
            reason: "probe_failed",
          });
        }
        throw error;
      }
      return { ...result.endpoint, refresh: endpoint, close: async () => {} };
    };
    return {
      connection: { mode: "external" as const },
      startupFailureCode: "runner_ingress_unavailable" as const,
      prefetchEndpoint: () => {
        if (registrationReleased || signal?.aborted || prefetchedEndpoint || canReuseLiveActiveOutbound()) return;
        // On a fresh launch, wait until submit is accepted before prefetching the
        // ingress endpoint so connection never races ahead of submit and fails prematurely,
        // while still overlapping with status polling before running settles.
        prefetchedEndpoint = submitAcceptedSettled
          ? endpoint()
          : submitAccepted.then(() => {
              if (registrationReleased || signal?.aborted) {
                throw new Error("Plugin Runner startup cancelled");
              }
              return endpoint();
            });
        void prefetchedEndpoint.catch(() => undefined);
      },
      activate: () => {
        activation = (async () => {
          const pendingEndpoint = prefetchedEndpoint;
          prefetchedEndpoint = null;
          if (pendingEndpoint === null && canReuseLiveActiveOutbound()) {
            markActiveOutboundHandedOff?.();
            outbound = activeOutbound;
            activeOutboundCanRecord = canRecord;
            markActiveOutboundHandedOff = () => {
              outboundHandedOff = true;
            };
            return;
          }
          const canOverlapStartup = Boolean(pendingEndpoint) && !input.adoptIdentity && !relaunchedTask && !input.relaunch;
          const assertActive = () => {
            if (released || registrationReleased || stopRequested || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
          };
          let ingress: RunnerIngressEndpoint;
          if (input.adoptIdentity) {
            const verify = (async () => {
              if (!desired || runId === input.adoptIdentity!.runId) {
                if (desired && Object.entries(input.adoptIdentity!).some(([key, value]) => desired[key as keyof DurableRecoveryIdentity] !== value)) {
                  if (generation === registrationGeneration) reattachmentFailed = true;
                  throw attachRemoteRunnerRecoveryDiagnostic(
                    new Error("Plugin Runner adoption identity mismatch"),
                    { stage: "process_verification", reason: "process_identity_changed" },
                  );
                }
                try {
                  await verifyPluginRunnerTaskReattachment(input.task, input.adoptIdentity, input.settledExitPolicy);
                } catch (error) {
                  const mapped = input.mapReattachmentError ? input.mapReattachmentError(error) : error;
                  if (generation === registrationGeneration) {
                    if (readRemoteRunnerRecoveryError(mapped)?.reason === "process_not_running") {
                      reattachmentExited = true;
                      adoptedExitErrorPromise = Promise.resolve(mapped instanceof Error ? mapped : new Error(String(mapped)));
                    } else {
                      reattachmentFailed = true;
                    }
                  }
                  throw mapped;
                }
              } else if (!preparedIdentity || Object.entries(preparedIdentity).some(([key, value]) => desired[key as keyof DurableRecoveryIdentity] !== value)
                || ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"].some(key => desired[key as keyof DurableRecoveryIdentity] !== input.adoptIdentity![key as keyof DurableRecoveryIdentity])) {
                if (generation === registrationGeneration) reattachmentFailed = true;
                throw attachRemoteRunnerRecoveryDiagnostic(
                  new Error("Plugin Runner adoption identity mismatch"),
                  { stage: "process_verification", reason: "process_identity_changed" },
                );
              }
            })();
            reattachmentInFlight = verify;
            try { await verify; } finally { if (reattachmentInFlight === verify) reattachmentInFlight = null; }
            if (registrationReleased || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
            ingress = await (pendingEndpoint ? pendingEndpoint.catch(() => endpoint()) : endpoint());
          } else if (canOverlapStartup) {
            // Overlap ingress dial with status polling once submit is accepted; fall back to `running` if early `connection` fails.
            await submitAccepted;
            if (stoppedState) await running;
            assertActive();
            ingress = await pendingEndpoint!.catch(async () => {
              assertActive();
              await running;
              assertActive();
              return endpoint();
            });
            if (stoppedState) await running;
          } else {
            await running;
            if (registrationReleased || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
            ingress = await (pendingEndpoint ? pendingEndpoint.catch(() => endpoint()) : endpoint());
          }
          if (registrationReleased || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
          const previousClose = activeOutbound ? activeOutbound.close() : null;
          let authenticatedOnce = false;
          let reconnectStatusCheckInFlight = false;
          activeOutboundCanRecord = canRecord;
          const currentOutboundCanRecord = () =>
            activeOutbound === outbound && activeOutboundCanRecord ? activeOutboundCanRecord() : canRecord();
          outbound = connectRunnerPrpIngress({
            authority,
            endpoint: ingress,
            onStateChange: state => {
              if (state === "authenticated") {
                authenticatedOnce = true;
                if (canOverlapStartup && canRecord()) { prpAuthenticated = true; markReady(); }
                return;
              }
              const isReconnectAttempt = state === "reconnecting" || (state === "connecting" && authenticatedOnce);
              if (!isReconnectAttempt || reconnectStatusCheckInFlight || stoppedState || stopRequested || !currentOutboundCanRecord()) return;
              reconnectStatusCheckInFlight = true;
              void probeStatusOnce(currentOutboundCanRecord).finally(() => { reconnectStatusCheckInFlight = false; });
            },
          });
          activeOutbound = outbound;
          activeOutboundAuthority = authority;
          activeOutboundCanRecord = canRecord;
          markActiveOutboundHandedOff = () => {
            outboundHandedOff = true;
          };
          void outbound.failure?.catch(rejectFailure);
          const readyPromise = canOverlapStartup
            ? new Promise<void>((resolve, reject) => {
                let settled = false;
                const finish = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
                void outbound!.ready.then(() => finish(resolve), err => finish(() => reject(err)));
                void running.then(() => undefined, err => finish(() => { void outbound?.close().catch(() => undefined); reject(err); }));
              })
            : outbound.ready;
          const [readyResult, closeResult] = await Promise.allSettled([readyPromise, previousClose ?? Promise.resolve()]);
          if (readyResult.status === "rejected") throw readyResult.reason;
          if (closeResult.status === "rejected") throw closeResult.reason;
          if (canOverlapStartup && canRecord()) { prpAuthenticated = true; markReady(); }
        })();
        void activation.catch(() => undefined);
      },
      ready: async () => { await activation; },
      failure,
      checkpoint: async (settlement: "settled" | "unsettled") => {
        if (submitted) { stopRequested = true; await stopAndConfirm(); }
        if (submitted && input.accountIdentity && input.onCredentials) {
          const snapshot = await call({ kind: "credentials", accountIdentity: input.accountIdentity });
          if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
          if (snapshot.credential !== null) await input.onCredentials(snapshot.credential);
        }
        if (settlement === "settled" && stoppedState?.sessionStateAvailable === true && input.onSessionRetained) {
          const state = await readRunnerState();
          if (state.schema !== "paperclip.runner.durable.state.v1" || state.lifecycle !== "suspended"
            || !preparedIdentity || Object.entries(preparedIdentity).some(([key, value]) => state[key] !== value)) {
            throw new Error("Plugin Runner suspended state identity mismatch");
          }
          await input.onSessionRetained(state);
        }
        if (submitted) {
          await call({ kind: "complete" });
          completed = true;
        }
      },
      // The Runner is about to exit (its close suspend completed), as on release.
      quiesce: () => {
        outbound?.quiesce?.();
        const canProbe = () => submitted && !stopRequested && !released && !registrationReleased && !detached && generation === registrationGeneration;
        if (stoppedState || !canProbe()) return;
        quiesceExitProbe ??= pollUntilStopped(Date.now() + 15_000, canProbe).then(() => undefined).finally(() => {
          quiesceExitProbe = null;
        });
      },
      release: async (reason?: "detach") => {
        registrationReleased = true;
        prefetchedEndpoint = null;
        if (generation === registrationGeneration) released = true;
        if (reason === "detach") {
          released = true;
          detached = true;
          retiredBySupersededCleanup = false;
          detachGeneration += 1;
          stopRequestInFlight = null;
          stopInFlight = null;
          retireInFlight = null;
        }
        // Closing WSS does not retire the provider process or release its lease.
        if (!outboundHandedOff) {
          if (activeOutbound === outbound) {
            activeOutbound = null;
            activeOutboundAuthority = null;
            activeOutboundCanRecord = null;
            markActiveOutboundHandedOff = null;
          }
          await outbound?.close();
        }
      },
    };
  };
  const captureAdoptedExitError = (
    status: Extract<PluginEnvironmentTaskResult, { kind: "status" }>,
  ): Promise<Error | null> => {
    adoptedExitErrorPromise ??= createStoppedPluginRunnerTaskError(
      input.task,
      input.adoptIdentity!,
      status,
      input.mapReattachmentError,
      input.settledExitPolicy,
    ).then(
      error => (error instanceof Error ? error : new Error(String(error))),
      () => null,
    );
    return adoptedExitErrorPromise;
  };
  const adoptedRunner: NonNullable<RunnerExecutionDriver["adoptExistingRunner"]> = {
    // Provider ownership is attested by Launcher, never by a controller-local PID.
    pid: null, processGroupId: null, startedAt: null,
    isAlive: async () => {
      if (reattachmentInFlight) await reattachmentInFlight.catch(() => undefined);
      if (reattachmentExited) return false;
      if (reattachmentFailed) return true;
      if (!adoptionVerified) {
        const status = await readStatus();
        if (status?.executionStopped === true) {
          if (input.adoptIdentity) await captureAdoptedExitError(status);
          return false;
        }
        adoptionVerified = true;
      }
      // Authenticated PRP detects disconnects; this cache never asserts termination.
      if (stoppedState !== undefined) {
        if (input.adoptIdentity) await captureAdoptedExitError(stoppedState);
        return false;
      }
      return true;
    },
    readExitError: async () => {
      if (adoptedExitErrorPromise) return adoptedExitErrorPromise;
      if (stoppedState !== undefined && input.adoptIdentity) {
        return captureAdoptedExitError(stoppedState);
      }
      return null;
    },
    signal: async () => { stopRequested = true; await stopAndConfirm(); return true; },
  };
  const supportsReleaseResume = () =>
    input.releaseResumeVersion === 1 &&
    input.warmTaskVersion === 1 &&
    Boolean(input.accountIdentity) &&
    pluginRunnerHarnessSupportsReleaseResume(input.harness, input.acpxProfile);
  const driver: RunnerExecutionDriver = {
    get releaseResume() {
      if (!supportsReleaseResume()) return undefined;
      return {
        releasedSource: input.releasedSource,
        releasedSourceRunner: input.releasedSourceRunner,
        release: async (identity: DurableRecoveryIdentity) => {
          requireReleaseResume();
          const outbound = activeOutbound;
          outbound?.quiesce?.();
          await release(identity);
          await outbound?.close();
          if (activeOutbound === outbound) {
            activeOutbound = null;
            activeOutboundAuthority = null;
            markActiveOutboundHandedOff = null;
          }
        },
        resume: async (identity: DurableRecoveryIdentity, ticket: string) => {
          return await resume(identity, ticket);
        },
      };
    },
    get authorityRunId() { return input.authorityRunId ?? input.executionContext?.execution.binding.runId; },
    get relaunchReleasedRunner() { return launched && input.resumeIdentityVersion === 1 ? input.relaunch?.source : undefined; },
    prepareLaunch, authorizeRunnerAdoption, readRunnerState, runnerProcessLauncher: launcher,
    canOverlapWarmHostPrepareWithAttach: (authority) =>
      launched &&
      !released &&
      !stopRequested &&
      !detached &&
      !stoppedState &&
      !input.adoptIdentity &&
      !relaunchedTask &&
      !input.relaunch &&
      !input.sessionHandoff &&
      input.harness !== "copilot" &&
      activeOutbound !== null &&
      activeOutboundAuthority === authority &&
      typeof authority.supportsInPlaceWarmRotation === "function" &&
      authority.supportsInPlaceWarmRotation() &&
      lastPreparedHostInputsJson !== null &&
      lastPreparedHostInputsJson === hostInputsFingerprint(),
    // The provider resolves the authorized retained task before each state operation.
    prepareExternalRunnerState: async () => {},
    archiveExternalRunnerState: async archive => {
      if (!input.resumeFrom) throw new Error("Plugin Runner archive requires a retained task");
      const result = await call({ kind: "archive_state", ...archive, resumeFrom: input.resumeFrom });
      if (result.kind !== "state") throw new Error("Plugin Runner archived state unavailable");
      return result.state;
    },
    controlPlaneRegistration: (authority, identity, signal) => registration(authority, identity?.runId ?? "", signal, identity),
    get adoptExistingRunner() { return input.adoptIdentity ? adoptedRunner : undefined; },
  };
  const readWorkspaceFile = async (path: string, maxBytes: number): Promise<Buffer> => {
    if (!submitted || !preparedIdentity || released || stopRequested) throw new Error("Plugin Runner file access unavailable");
    const result = await call(environmentTaskOperationSchema.parse({ kind: "read_file", identity: preparedIdentity,
      projectIds: [...input.projectIds], path, maxBytes }));
    if (released || stopRequested || result.kind !== "file" || result.byteSize > maxBytes) throw new Error("Plugin Runner file access unavailable");
    const bytes = Buffer.from(result.base64, "base64");
    if (bytes.length !== result.byteSize || bytes.toString("base64") !== result.base64 ||
        createHash("sha256").update(bytes).digest("hex") !== result.sha256) throw new Error("Plugin Runner file integrity check failed");
    return bytes;
  };
  /**
   * Create one verified file through the plugin's task-scoped workspace channel. The
   * outcome is returned as reported; callers map conflicts and unknown outcomes.
   */
  // One write per path at a time from this owner: a verify must not overtake a create
  // still in flight here. The provider contract fences writes that outlive their call.
  const pathWrites = new Map<string, Promise<unknown>>();
  const writeWorkspaceFile = async (file: { path: string; bytes: Buffer; byteSize: number; sha256: string; mode: "create" | "verify" }) => {
    if (!submitted || !preparedIdentity || released || stopRequested) throw new Error("Plugin Runner file access unavailable");
    if (file.bytes.length !== file.byteSize || createHash("sha256").update(file.bytes).digest("hex") !== file.sha256) {
      throw new Error("Plugin Runner file integrity check failed");
    }
    const previous = pathWrites.get(file.path);
    const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => sendWorkspaceFile(file));
    pathWrites.set(file.path, current);
    try { return await current; } finally { if (pathWrites.get(file.path) === current) pathWrites.delete(file.path); }
  };
  const sendWorkspaceFile = async (file: { path: string; bytes: Buffer; byteSize: number; sha256: string; mode: "create" | "verify" }) => {
    if (!submitted || !preparedIdentity || released || stopRequested) throw new Error("Plugin Runner file access unavailable");
    const result = await call(environmentTaskOperationSchema.parse({ kind: "write_file", identity: preparedIdentity,
      projectIds: [...input.projectIds], path: file.path, mode: file.mode, base64: file.bytes.toString("base64"),
      byteSize: file.byteSize, sha256: file.sha256 }));
    if (released || stopRequested || result.kind !== "file_write") throw new Error("Plugin Runner file access unavailable");
    if ((result.outcome === "created" || result.outcome === "identical")
      && (result.byteSize !== file.byteSize || result.sha256 !== file.sha256)) throw new Error("Plugin Runner file integrity check failed");
    if (file.mode === "verify" && result.outcome === "created") throw new Error("Plugin Runner file integrity check failed");
    return result.outcome;
  };
  const requireReleaseResume = () => {
    if (released || stopRequested || detached) throw new Error("Plugin Runner lifecycle operation cancelled");
    if (!supportsReleaseResume()) {
      throw new Error("Plugin Runner release/resume unavailable");
    }
  };
  const resumeLaunchFields = () => {
    const handoffCredential = input.sessionHandoff && input.credential?.type === "claude-env"
      ? { accountIdentity: input.accountIdentity, environment: input.credential.environment }
      : undefined;
    const launchInputs = input.resumeLaunchInputsVersion === 1;
    return {
      ...(handoffCredential ? { handoffCredential } : {}),
      ...(launchInputs && input.credential ? { credential: input.credential } : {}),
      ...configuredEnvironmentFields(!!input.sessionHandoff || launchInputs),
      ...(input.resumeRelaunchedRunnerVersion === 1 ? { relaunchedRunnerVersion: 1 as const } : {}),
    };
  };
  // The caller owns settlement, connection quieting and exact-ticket retries.
  const release = async (identity: DurableRecoveryIdentity): Promise<void> => {
    requireReleaseResume();
    await call(environmentTaskOperationSchema.parse({ kind: "release", identity }));
    requireReleaseResume();
  };
  const resume = async (identity: DurableRecoveryIdentity, bootstrapTicket: string): Promise<RunnerReleaseResumeOutcome> => {
    requireReleaseResume();
    const result = await call(environmentTaskOperationSchema.parse({ kind: "resume", identity, bootstrapTicket, ...resumeLaunchFields() }));
    requireReleaseResume();
    if (result.kind !== "resume") throw new Error("Plugin Runner resume result unavailable");
    if (result.outcome === "resumed" && input.sessionHandoff) configuredEnvironmentDelivered = input.configuredEnvironmentVersion === 1;
    if (result.outcome === "unavailable") {
      const state = await call({ kind: "status" }).catch(() => undefined);
      retiredBeforeClaim = state?.kind === "status" && state.executionStopped === true && state.sessionStateAvailable === true;
    }
    if (result.outcome === "resumed" && result.runner && input.resumeRelaunchedRunnerVersion === 1) {
      return { outcome: "resumed", runner: result.runner };
    }
    return result.outcome;
  };
  // A successor that discards this owner's session must not inherit its
  // failed close. Repeat the unsettled checkpoint's task obligations: confirmed
  // stop (sent once), credential handoff, then completion. Never reads state.
  const isTaskRetired = () =>
    stoppedState?.executionStopped === true && completed && (!detached || retiredBySupersededCleanup);
  const retireSupersededTask = (): Promise<boolean> => {
    if (!submitted) return Promise.resolve(false);
    if (stoppedState?.executionStopped === true && completed) {
      retiredBySupersededCleanup = true;
      return Promise.resolve(true);
    }
    if (retireInFlight) return retireInFlight;
    const generation = detachGeneration;
    const isCancelledByFreshDetach = () => detachGeneration !== generation;
    let inflight!: Promise<boolean>;
    inflight = (async () => {
      released = true;
      stopRequested = true;
      if (!completed) {
        if (stoppedState?.executionStopped !== true) await stopAndConfirm(true);
        if (isCancelledByFreshDetach()) throw new Error("Plugin Runner termination cancelled");
        if (!completed) {
          if (input.accountIdentity && input.onCredentials) {
            const snapshot = await call({ kind: "credentials", accountIdentity: input.accountIdentity });
            if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
            if (snapshot.credential !== null) await input.onCredentials(snapshot.credential);
          }
          if (isCancelledByFreshDetach()) throw new Error("Plugin Runner termination cancelled");
          if (!completed) {
            await call({ kind: "complete" });
            completed = true;
          }
        }
      }
      if (isCancelledByFreshDetach()) return false;
      const retired = stoppedState?.executionStopped === true && completed;
      if (retired) retiredBySupersededCleanup = true;
      return retired;
    })().finally(() => {
      if (retireInFlight === inflight) retireInFlight = null;
    });
    retireInFlight = inflight;
    return inflight;
  };
  return { launcher, registration, driver, readWorkspaceFile, writeWorkspaceFile, release, resume, retireSupersededTask,
    withSameTaskRetirementTransport: retirementTransport.runWith,
    // A warm transport outlives its first lease and invocation's private home.
    credentialsUpdated: async (event: PrpEvent) => { await input.onCredentialsUpdated?.(event); },
    // This is a lease-bound Launcher receipt, not a terminal phase or a sent
    // stop request. Completion also proves credential/writeback obligations ran.
    isRetired: isTaskRetired,
    retiredBeforeClaim: () => retiredBeforeClaim,
    relaunchMayHaveStarted: () => relaunchProgress === "sent",
    configuredEnvironmentDelivered: () => configuredEnvironmentDelivered,
    rebind(next: typeof input) {
      if (!launched || stopRequested || stoppedState || detached || next.taskId !== taskId || next.harness !== input.harness ||
          input.accountIdentity !== next.accountIdentity || input.credentialIdentity !== next.credentialIdentity ||
          JSON.stringify(input.projectIds) !== JSON.stringify(next.projectIds)) throw new Error("Plugin warm task cannot be rebound");
      input = next;
      released = false;
      relaunchProgress = "none";
      adoptionVerified = false;
      reattachmentInFlight = null;
      reattachmentExited = false;
      reattachmentFailed = false;
      adoptedExitErrorPromise = null;
      bindStartupAbort();
    },
  };

}
