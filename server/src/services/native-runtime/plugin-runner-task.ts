import { measureRunPhase } from "../execution-preparation-timing.js";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { environmentTaskOperationSchema, environmentTaskResultSchema, parseEnvironmentTaskResult, type PluginEnvironmentTaskOperation, type PluginEnvironmentTaskResult, type PluginEnvironmentTaskCredential } from "@paperclipai/plugin-sdk";
import type { RunnerIngressEndpoint } from "@paperclipai/adapter-utils/runner-connectivity";
import { RUNNER_PRP_PROTOCOL_MIN, RUNNER_PRP_PROTOCOL_MAX, runnerLaunchPreparationDigest, runnerLaunchRunDigest, type RunnerProcessHandle, type RunnerProcessLaunchSpec,
  type DurablePrpControlPlane, type RunnerExecutionDriver, type RunnerReleaseResumeOutcome, type RunnerLaunchPreparer, type DurableRecoveryIdentity, type PrpEvent,
} from "../../vendor/paperclip-runner/index.js";
import { connectRunnerPrpIngress } from "../../realtime/runner-prp-outbound.js";
import type { NativeExecutionContext } from "./native-execution-context.js";

const RELAUNCH_TICKET_TTL_MS = 60_000;

export async function verifyPluginRunnerTaskReattachment(
  task: (operation: unknown) => Promise<unknown>, identity: unknown,
): Promise<void> {
  const operation = environmentTaskOperationSchema.parse({ kind: "read_state", identity });
  if (operation.kind !== "read_state") throw new Error("Plugin Runner recovery identity unavailable");
  const status = environmentTaskResultSchema.parse(await task({ kind: "status" }));
  if (status.kind !== "status" || status.executionStopped || status.phase !== "running") {
    throw new Error("Plugin Runner is not running");
  }
  const result = environmentTaskResultSchema.parse(await task(operation));
  if (result.kind !== "state" || result.state.schema !== "paperclip.runner.durable.state.v1"
    || Object.entries(operation.identity).some(([key, value]) => result.state[key] !== value)) {
    throw new Error("Plugin Runner adoption identity mismatch");
  }
}

/** Adapts a lease-bound task provider to the existing native process owner.
 * No provider pid is treated as a local pid. Only executionStopped settles it.
 */
export function createPluginRunnerTaskOwner(input: {
  executionContext?: NativeExecutionContext;
  taskId: string;
  task: (operation: unknown, options?: { expectedTaskId?: string }) => Promise<unknown>;
  projectIds: readonly string[];
  harness: string;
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
}) {
  const taskId = input.taskId;
  if (!taskId) throw new Error("Plugin Runner physical task unavailable");
  const pollMs = input.pollMs ?? 500;
  let registrationGeneration = 0;
  let registeredAuthority: DurablePrpControlPlane | null = null;
  let relaunchProgress: "none" | "sent" | "refused" = "none";
  let activeOutbound: ReturnType<typeof connectRunnerPrpIngress> | null = null;
  let preparedLaunchId: string | undefined;
  const relaunchedTask = !input.adoptIdentity && input.resumeIdentityVersion === 1 ? input.relaunch?.source : undefined;
  let preparedIdentity: DurableRecoveryIdentity | undefined = input.adoptIdentity ?? relaunchedTask;
  let launched = !!(input.adoptIdentity ?? relaunchedTask);
  let launchIdentity = input.adoptIdentity ?? relaunchedTask;
  let launchedLifecycleMode: "per_turn" | "warm" | undefined;
  let stopRequested = false;
  let stopSent = false;
  let stopInFlight: Promise<void> | null = null;
  let released = false;
  let submitted = launched;
  let detached = false;
  let adoptionVerified = false;
  let markReady!: () => void;
  let failReady!: (error: unknown) => void;
  let confirmStopped: (code: number, error?: Error) => void = () => {};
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
  const call = async (operation: PluginEnvironmentTaskOperation) => {
    const phase = ({ prepare: "execution.plugin_prepare", check_project_auth: "execution.plugin_project_auth",
      submit: "execution.plugin_submit", connection: "execution.plugin_connection" } as const)[operation.kind as "prepare" | "check_project_auth" | "submit" | "connection"];
    return parseEnvironmentTaskResult(operation, taskId, await (phase
      ? measureRunPhase(phase, () => input.task(operation, { expectedTaskId: taskId })) : input.task(operation, { expectedTaskId: taskId })));
  };
  let removeStartupAbort = () => {};
  const bindStartupAbort = () => {
    removeStartupAbort();
    const context = input.executionContext;
    if (!context) return;
    const abort = () => {
      if (input.executionContext !== context || !context.active) return;
      stopRequested = true;
      void call({ kind: "stop" }).catch(rejectFailure);
    };
    context.signal.addEventListener("abort", abort, { once: true });
    removeStartupAbort = () => context.signal.removeEventListener("abort", abort);
    if (context.signal.aborted) abort();
  };
  bindStartupAbort();
  const checkProjectAuth = async (configurationId:string) => {
    if (input.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner managed project authentication validation unavailable");
    const provider = input.harness === "codex" ? "openai" : input.harness === "claude" ? "anthropic" : input.harness;
    const validation = await call({kind:"check_project_auth",configurationId,provider,projectIds:[...input.projectIds]});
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
    const result = await call(environmentTaskOperationSchema.parse({ kind: "prepare", requirements,
      ...(preparationDigest ? { preparationDigest, runDigest: runnerLaunchRunDigest(preparationDigest, requirements) } : {}),
      ...(input.githubBroker ? { githubBroker: input.githubBroker } : {}),
      projectIds: [...input.projectIds], ...(recovery ? { recovery } : {}),
      ...(input.resumeFrom && (!authorityRunId || !launchIdentity || launchIdentity.runId === authorityRunId)
        ? { resumeFrom: input.resumeFrom } : {}),
      ...(input.accountIdentity ? { accountIdentity: input.accountIdentity } : {}),
      ...(launched && preparedIdentity && requirements.identity.runId !== preparedIdentity.runId
        ? { priorIdentity: preparedIdentity } : {}),
    }));
    if (released || stopRequested) throw new Error("Plugin Runner preparation cancelled");
    if (result.kind !== "prepared") throw new Error("Plugin Runner preparation unavailable");
    if (input.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner managed project authentication validation unavailable");
    if (!result.projectAuthChecked && (launched || !result.projectAuthCheckAtSubmit)) await checkProjectAuth(result.launch.configurationId);
    preparedLaunchId = result.launch.configurationId;
    preparedIdentity = requirements.identity;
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
      confirmStopped(state.exitCode ?? (state.phase === "completed" ? 0 : 1));
    }
    return state;
  };
  const readStatus = async (deadline = Date.now() + 15_000) => {
    for (;;) {
      if (stoppedState) return stoppedState;
      try {
        const state = await call({ kind: "status" });
        if (state.kind === "status") return recordStatusState(state);
      } catch { /* A failed read is not proof that execution stopped. */ }
      if (Date.now() >= deadline) throw new Error("Plugin Runner status unavailable; reconcile the saved task");
      await delay(pollMs);
    }
  };
  const stopAndConfirm = () => {
    if (stopSent && stoppedState?.executionStopped === true) return Promise.resolve();
    stopInFlight ??= (async () => {
      if (!stopSent) {
        await call({ kind: "stop" });
        stopSent = true;
      }
      const deadline = Date.now() + 15_000;
      do {
        const state = await readStatus(deadline);
        if (state.executionStopped === true) return;
        await delay(pollMs);
      } while (Date.now() < deadline);
      throw new Error("Plugin Runner termination is unconfirmed; retain the lease for cleanup");
    })().finally(() => {
      stopInFlight = null;
    });
    return stopInFlight;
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
    launchedLifecycleMode = native.lifecyclePolicy?.mode;
    configuredEnvironmentDelivered = "configuredEnvironment" in operation;
    const child: RunnerProcessHandle["child"] = { exitCode: null, signalCode: null,
      kill: () => { stopRequested = true; if (!stoppedState && !detached) void stopAndConfirm().catch(rejectFailure); return true; } };
    const completion = new Promise<Awaited<RunnerProcessHandle["completion"]>>(resolve => {
      confirmStopped = (code, error) => {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        failReady(error ?? new Error("Plugin Runner stopped before connection"));
        resolve({ code, signal: null, stdout: "", stderr: error?.message ?? "" });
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
    launchedLifecycleMode = native.lifecyclePolicy?.mode;
    launched = true;
    configuredEnvironmentDelivered = "configuredEnvironment" in operation;
    const child: RunnerProcessHandle["child"] = { exitCode: null, signalCode: null,
      kill: () => {
        stopRequested = true;
        if (submitted && !stoppedState && !detached) void stopAndConfirm().catch(rejectFailure);
        return true;
      } };
    const completion = new Promise<Awaited<RunnerProcessHandle["completion"]>>(resolve => {
      confirmStopped = (code, error) => {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        failReady(error ?? new Error("Plugin Runner stopped before connection"));
        resolve({ code, signal: null, stdout: "", stderr: error?.message ?? "" });
      };
    });
    void (async () => {
      if (released || stopRequested) {
        failReady(new Error("Plugin Runner startup cancelled"));
        confirmStopped(1);
        return;
      }
      environmentTaskOperationSchema.parse(operation);
      // Persist/mark dispatch before crossing the provider boundary. A lost reply
      // must reconcile this attempt and must never launch another task.
      await input.onDispatched?.();
      if (released || stopRequested) {
        failReady(new Error("Plugin Runner startup cancelled"));
        confirmStopped(1);
        return;
      }
      submitted = true;
      const result = await call(operation).catch(async () => {
        // Submission can have succeeded remotely. Inspect the same saved task.
        await readStatus();
      });
      if (result?.kind === "admission_rejected") {
        submitted = false;
        removeStartupAbort();
        const error = new Error(`runner_task_admission_rejected: ${result.reason}`);
        rejectFailure(error);
        confirmStopped(1, error);
        return;
      }
      while (child.exitCode === null) {
        if (detached) return;
        if (stopRequested) { await stopAndConfirm(); return; }
        const state = await readStatus();
        if (state.phase === "running" && !stopRequested) {
          markReady();
          // PRP owns live failure detection; active and warm idle tasks must not keep polling Launcher.
          return;
        }
        if (state.executionStopped === true) return;
        await delay(pollMs);
      }
    })().catch(error => {
      if (stoppedState) return;
      failReady(error);
      rejectFailure(new Error("Plugin Runner operation failed; reconcile the saved task"));
      if (!submitted) confirmStopped(1);
    });
    return { child, completion, restart: null };
  };
  const registration = async (authority: DurablePrpControlPlane, runId: string, signal?: AbortSignal, expectedIdentity?: DurableRecoveryIdentity) => {
    const desired = expectedIdentity ? structuredClone(expectedIdentity) : undefined;
    const generation = ++registrationGeneration;
    registeredAuthority = authority;
    let registrationReleased = false;
    let outbound: ReturnType<typeof connectRunnerPrpIngress> | null = null;
    let activation: Promise<void> | null = null;
    let quiesceExitProbe: Promise<void> | null = null;
    const endpoint = async (): Promise<RunnerIngressEndpoint> => {
      const result = await call({ kind: "connection" });
      if (result.kind !== "connection") throw new Error("Plugin Runner connection unavailable");
      return { ...result.endpoint, refresh: endpoint, close: async () => {} };
    };
    return {
      connection: { mode: "external" as const },
      startupFailureCode: "runner_ingress_unavailable" as const,
      activate: () => {
        activation = (async () => {
          if (input.adoptIdentity) {
            if (!desired || runId === input.adoptIdentity.runId) {
              if (desired && Object.entries(input.adoptIdentity).some(([key, value]) => desired[key as keyof DurableRecoveryIdentity] !== value)) {
                throw new Error("Plugin Runner adoption identity mismatch");
              }
              await verifyPluginRunnerTaskReattachment(input.task, input.adoptIdentity);
            } else if (!preparedIdentity || Object.entries(preparedIdentity).some(([key, value]) => desired[key as keyof DurableRecoveryIdentity] !== value)
              || ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"].some(key => desired[key as keyof DurableRecoveryIdentity] !== input.adoptIdentity![key as keyof DurableRecoveryIdentity])) {
              throw new Error("Plugin Runner adoption identity mismatch");
            }
          } else await running;
          if (registrationReleased || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
          const ingress = await endpoint();
          if (registrationReleased || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
          await activeOutbound?.close();
          if (registrationReleased || signal?.aborted) throw new Error("Plugin Runner startup cancelled");
          let reconnectStatusCheckInFlight = false;
          outbound = connectRunnerPrpIngress({
            authority,
            endpoint: ingress,
            onStateChange: state => {
              if (state !== "reconnecting" || reconnectStatusCheckInFlight || stoppedState || stopRequested || released || registrationReleased || detached || generation !== registrationGeneration) return;
              reconnectStatusCheckInFlight = true;
              void call({ kind: "status" })
                .then(result => {
                  if (result.kind === "status" && !released && !registrationReleased && !detached && generation === registrationGeneration) {
                    recordStatusState(result);
                  }
                })
                .catch(() => { /* Transient Launcher status failure is not proof of Runner termination; let PRP reconnect continue. */ })
                .finally(() => { reconnectStatusCheckInFlight = false; });
            },
          });
          activeOutbound = outbound;
          void outbound.failure?.catch(rejectFailure);
          await outbound.ready;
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
        outbound?.quiesce();
        if (launchedLifecycleMode !== "per_turn" || !submitted || stoppedState || stopRequested || released || registrationReleased || detached) return;
        quiesceExitProbe ??= (async () => {
          const deadline = Date.now() + 15_000;
          while (!stoppedState && !stopRequested && !released && !registrationReleased && !detached && generation === registrationGeneration && Date.now() < deadline) {
            try {
              const result = await call({ kind: "status" });
              if (result.kind === "status" && recordStatusState(result).executionStopped === true) return;
            } catch {
              // Close checkpoint will stop and reconcile if status is temporarily unreachable.
            }
            if (stoppedState || stopRequested || released || registrationReleased || detached || Date.now() >= deadline) return;
            await delay(pollMs);
          }
        })().finally(() => { quiesceExitProbe = null; });
      },
      release: async (reason?: "detach") => {
        registrationReleased = true;
        if (generation === registrationGeneration) released = true;
        if (reason === "detach") { released = true; detached = true; }
        // Closing WSS does not retire the provider process or release its lease.
        await outbound?.close();
      },
    };
  };
  const adoptedRunner: NonNullable<RunnerExecutionDriver["adoptExistingRunner"]> = {
    // Provider ownership is attested by Launcher, never by a controller-local PID.
    pid: null, processGroupId: null, startedAt: null,
    isAlive: async () => {
      if (!adoptionVerified) { if ((await readStatus()).executionStopped === true) return false; adoptionVerified = true; }
      // Authenticated PRP detects disconnects; this cache never asserts termination.
      return stoppedState === undefined;
    },
    signal: async () => { stopRequested = true; await stopAndConfirm(); return true; },
  };
  const driver: RunnerExecutionDriver = {
    get releaseResume() {
      if (input.releaseResumeVersion !== 1 || input.warmTaskVersion !== 1 || !input.accountIdentity) return undefined;
      return {
        releasedSource: input.releasedSource,
        releasedSourceRunner: input.releasedSourceRunner,
        release: async (identity: DurableRecoveryIdentity) => {
          requireReleaseResume();
          const outbound = activeOutbound;
          outbound?.quiesce();
          await release(identity);
          await outbound?.close();
          if (activeOutbound === outbound) activeOutbound = null;
        },
        resume: async (identity: DurableRecoveryIdentity, ticket: string) => {
          return await resume(identity, ticket);
        },
      };
    },
    get authorityRunId() { return input.authorityRunId ?? input.executionContext?.execution.binding.runId; },
    get relaunchReleasedRunner() { return launched && input.resumeIdentityVersion === 1 ? input.relaunch?.source : undefined; },
    prepareLaunch, authorizeRunnerAdoption, readRunnerState, runnerProcessLauncher: launcher,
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
  const requireReleaseResume = () => {
    if (released || stopRequested || detached) throw new Error("Plugin Runner lifecycle operation cancelled");
    if (input.releaseResumeVersion !== 1 || input.warmTaskVersion !== 1 || !input.accountIdentity) {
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
  const retireSupersededTask = async () => {
    if (!submitted || detached) return false;
    if (!completed) {
      stopRequested = true;
      if (stoppedState?.executionStopped !== true) await stopAndConfirm();
      if (input.accountIdentity && input.onCredentials) {
        const snapshot = await call({ kind: "credentials", accountIdentity: input.accountIdentity });
        if (snapshot.kind !== "credentials") throw new Error("Plugin Runner credential snapshot unavailable");
        if (snapshot.credential !== null) await input.onCredentials(snapshot.credential);
      }
      await call({ kind: "complete" });
      completed = true;
    }
    return stoppedState?.executionStopped === true && completed && !detached;
  };
  return { launcher, registration, driver, readWorkspaceFile, release, resume, retireSupersededTask,
    // A warm transport outlives its first lease and invocation's private home.
    credentialsUpdated: async (event: PrpEvent) => { await input.onCredentialsUpdated?.(event); },
    // This is a lease-bound Launcher receipt, not a terminal phase or a sent
    // stop request. Completion also proves credential/writeback obligations ran.
    isRetired: () => stoppedState?.executionStopped === true && completed && !detached,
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
      bindStartupAbort();
    },
  };

}
