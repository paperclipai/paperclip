import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
  PluginLogger,
} from "@paperclipai/plugin-sdk";
import {
  canonicalizeAzureFoundrySecretRefBindings,
  describeComputeTopology,
  isHostVerifiedConnectionCredentialHint,
  parseAzureFoundryDriverConfig,
  validateAzureFoundryDriverConfig,
  type AzureFoundryDriverConfig,
} from "./config.js";
import { performFoundrySyncIn, performFoundrySyncOut } from "./file-sync.js";
import {
  buildFoundrySessionId,
  createFoundryClient,
  FoundryInvocationError,
  type FoundryClient,
} from "./foundry-client.js";

const DEFAULT_HOME_DIR = "/home/session";
const DEFAULT_WORKSPACES_DIR = `${DEFAULT_HOME_DIR}/workspaces`;
const MAX_INLINE_SNAPSHOT_STOP_WAIT_MS = 60_000;
const MAX_DEFERRED_SNAPSHOT_STOP_WAIT_MS = 30 * 60_000;

let pluginLogger: PluginLogger | null = null;

/**
 * Scopes in-memory session tracking by `(projectEndpoint, hostedAgentName, sessionId)`
 * so deterministic `pc-agent-<agentId>` IDs across distinct Foundry projects or Hosted
 * Agents never collide or cancel each other's deferred stops.
 */
export function buildSessionTrackingKey(
  config: Pick<AzureFoundryDriverConfig, "projectEndpoint" | "hostedAgentName">,
  sessionId: string,
): string {
  return `${config.projectEndpoint.replace(/\/+$/, "").toLowerCase()}|${config.hostedAgentName}|${sessionId}`;
}

/**
 * Tracks deferred post-snapshot `:stop` tasks keyed by `(projectEndpoint, hostedAgentName, sessionId)`.
 *
 * For a `sandbox_provider` plugin (`driver: "sandbox"`), throwing from
 * `onEnvironmentReleaseLease` causes Paperclip Core's `retryPendingSandboxTeardown`
 * to call `environmentDestroyLease` (permanently deleting the `/home/session` volume!)
 * rather than retrying `environmentReleaseLease`. When a large `$HOME` Blob backup is
 * still uploading past the inline release wait window, we defer `:stop` to a tracked
 * background waiter and await any in-flight `stopSession` call before re-acquiring or
 * resuming that session.
 */
const pendingSnapshotStops = new Map<
  string,
  {
    abort: AbortController;
    promise: Promise<void>;
  }
>();

/**
 * Tracks sessions that already initiated or observed an in-flight pre-stop snapshot
 * during `onEnvironmentStopLease` since their last acquire/resume/exec/syncIn mutation,
 * so repeated `stopLease` retries reuse the newly `"completed"` backup instead of
 * re-archiving an idle `$HOME`.
 */
const stopSnapshotTriggeredSessions = new Set<string>();

async function cancelPendingSnapshotStop(trackingKey: string): Promise<void> {
  const existing = pendingSnapshotStops.get(trackingKey);
  if (!existing) return;
  pendingSnapshotStops.delete(trackingKey);
  existing.abort.abort();
  await existing.promise.catch(() => undefined);
}

async function markSessionMutatedOrActive(trackingKey: string): Promise<void> {
  stopSnapshotTriggeredSessions.delete(trackingKey);
  await cancelPendingSnapshotStop(trackingKey);
}

function scheduleDeferredStopAfterSnapshot(
  trackingKey: string,
  sessionId: string,
  client: FoundryClient,
  maxBackgroundWaitMs = MAX_DEFERRED_SNAPSHOT_STOP_WAIT_MS,
): void {
  if (pendingSnapshotStops.has(trackingKey)) {
    return;
  }
  const abort = new AbortController();
  const promise = (async () => {
    try {
      const waitRes = await client.waitForSnapshotBeforeStop(
        sessionId,
        maxBackgroundWaitMs,
        abort.signal,
      );
      if (abort.signal.aborted) return;
      if (waitRes.failed) {
        pluginLogger?.warn(
          `Azure Foundry background Blob snapshot failed for session ${sessionId}; proceeding to stop session compute.`,
        );
      }
      if (waitRes.completed || waitRes.failed) {
        if (abort.signal.aborted) return;
        await client.stopSession(sessionId);
        stopSnapshotTriggeredSessions.delete(trackingKey);
      } else if (waitRes.timedOut) {
        pluginLogger?.warn(
          `Azure Foundry deferred snapshot wait timed out after ${maxBackgroundWaitMs}ms for session ${sessionId}; leaving session intact to protect active backup.`,
        );
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        pluginLogger?.warn(
          `Azure Foundry deferred stop after snapshot failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      const current = pendingSnapshotStops.get(trackingKey);
      if (current?.abort === abort) {
        pendingSnapshotStops.delete(trackingKey);
      }
    }
  })();
  pendingSnapshotStops.set(trackingKey, { abort, promise });
}

/**
 * Used ONLY by `onEnvironmentStopLease` (stop-only retries where no new turn ran):
 * avoids queuing duplicate snapshots when one is already `queued`/`running` or has
 * already `"completed"` for the current stop attempt.
 */
async function ensureStopSnapshotStarted(
  client: FoundryClient,
  trackingKey: string,
  sessionId: string,
): Promise<void> {
  const allowCompletedReuse = stopSnapshotTriggeredSessions.has(trackingKey);
  const statusResp = await client.getSnapshotStatus(sessionId);
  const state = statusResp.result?.state;
  if (state === "queued" || state === "running") {
    stopSnapshotTriggeredSessions.add(trackingKey);
    return;
  }
  if (allowCompletedReuse && state === "completed") {
    return;
  }
  await client.triggerAsyncSnapshot(sessionId);
  stopSnapshotTriggeredSessions.add(trackingKey);
}

export async function flushPendingSnapshotStopsForTest(): Promise<void> {
  const active = [...pendingSnapshotStops.values()].map((entry) => entry.promise);
  await Promise.allSettled(active);
}

export function getPendingSnapshotStopCountForTest(): number {
  return pendingSnapshotStops.size;
}

function clientFor(rawConfig: Record<string, unknown>) {
  const config = parseAzureFoundryDriverConfig(rawConfig);
  return {
    config,
    client: createFoundryClient({ config }),
  };
}

function readLeaseHomeDir(lease: { metadata?: Record<string, unknown> } | undefined): string {
  const home = lease?.metadata?.homeDir;
  return typeof home === "string" && home.startsWith("/") ? home : DEFAULT_HOME_DIR;
}

function readLeaseRemoteCwd(lease: { metadata?: Record<string, unknown> } | undefined): string | null {
  const remoteCwd = lease?.metadata?.remoteCwd;
  return typeof remoteCwd === "string" && remoteCwd.trim().length > 0 ? remoteCwd.trim() : null;
}

function resolveRequestedCwd(requestedCwd: string | undefined, homeDir: string): string {
  const trimmed = requestedCwd?.trim();
  if (trimmed && trimmed.startsWith("/")) {
    return trimmed;
  }
  return `${homeDir}/workspaces/default`;
}

function isLostSessionError(error: unknown): boolean {
  return error instanceof FoundryInvocationError && (error.status === 404 || error.status === 410);
}

const plugin = definePlugin({
  async setup(ctx) {
    pluginLogger = ctx.logger;
    ctx.logger.info("Microsoft Foundry (Azure) sandbox provider plugin ready");
  },

  async onShutdown() {
    stopSnapshotTriggeredSessions.clear();
    const entries = [...pendingSnapshotStops.values()];
    pendingSnapshotStops.clear();
    for (const entry of entries) {
      entry.abort.abort();
    }
    await Promise.allSettled(entries.map((entry) => entry.promise));
  },

  async onIdleDrain() {
    return pendingSnapshotStops.size === 0 ? "none" : "present";
  },

  async onHealth() {
    return {
      status: "ok",
      message: "Microsoft Foundry (Azure) sandbox provider plugin healthy",
    };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const canonicalized = canonicalizeAzureFoundrySecretRefBindings(params.config);
    if (canonicalized.errors.length > 0) {
      return { ok: false, errors: canonicalized.errors };
    }
    const config = parseAzureFoundryDriverConfig(canonicalized.config);
    const errors = validateAzureFoundryDriverConfig(config, {
      allowConnectionBoundCredentials: isHostVerifiedConnectionCredentialHint(params.config),
    });
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    const normalizedConfig = Object.fromEntries(
      Object.entries(config).filter(([, value]) => value !== undefined),
    );
    return {
      ok: true,
      normalizedConfig,
    };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const config = parseAzureFoundryDriverConfig(params.config);
    const errors = validateAzureFoundryDriverConfig(config);
    if (errors.length > 0) {
      return {
        ok: false,
        summary: errors[0] ?? "Invalid Azure Foundry configuration.",
        diagnostics: errors.map((message) => ({ severity: "error", message })),
      };
    }

    const topology = describeComputeTopology(config);
    const client = createFoundryClient({ config });
    const probeSessionId = `pc-probe-${params.environmentId.slice(0, 12) || "check"}`;
    const startedAt = Date.now();

    try {
      const resp = await client.describe(probeSessionId, Math.min(config.timeoutMs, 30_000));
      const latencyMs = Date.now() - startedAt;
      const runtimeBackend = resp.result?.computeBackend ?? topology.kind;
      const effectiveBadge =
        runtimeBackend === "byo_aks_kata_vm"
          ? "Running on your AKS cluster (KataVmIsolation)"
          : "Serverless Foundry Managed MicroVMs";

      return {
        ok: true,
        summary: `Connected to Azure Foundry Hosted Agent "${config.hostedAgentName}" (${effectiveBadge}) in ${latencyMs}ms.`,
        diagnostics: [
          {
            severity: "info",
            message: `Mode: ${config.mode === "computer" ? "Azure Foundry Computer (persistent 100 GiB $HOME per agent)" : "Azure Foundry Sandbox (isolated microVM per run)"}`,
          },
          {
            severity: "info",
            message: `Compute topology: ${effectiveBadge}`,
          },
        ],
        metadata: {
          provider: "azure-foundry",
          mode: config.mode,
          connectionId: config.connectionId ?? null,
          hostedAgentName: config.hostedAgentName,
          computeBackend: runtimeBackend,
          topologyBadge: effectiveBadge,
          latencyMs,
          homeDir: resp.result?.homeDir ?? DEFAULT_HOME_DIR,
          binaries: resp.result?.binaries ?? {},
          byoAks: resp.result?.byoAks ?? null,
          blobSnapshotEnabled: config.blobSnapshotEnabled,
          reuseLease: config.reuseLease,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        summary: `Azure Foundry Hosted Agent probe failed: ${message}`,
        diagnostics: [{ severity: "error", message }],
        metadata: {
          provider: "azure-foundry",
          mode: config.mode,
          hostedAgentName: config.hostedAgentName,
          topologyBadge: topology.badge,
          error: message,
        },
      };
    } finally {
      await client.stopSession(probeSessionId).catch(() => undefined);
    }
  },

  async onEnvironmentAcquireLease(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const { config, client } = clientFor(params.config);
    const topology = describeComputeTopology(config);
    const sessionId = buildFoundrySessionId({
      mode: config.mode,
      agentId: params.agentId,
      issueId: params.issueId,
      runId: params.runId,
      environmentId: params.environmentId,
    });
    const trackingKey = buildSessionTrackingKey(config, sessionId);

    // Abort any deferred post-snapshot stop AND await any in-flight `stopSession`
    // before waking/describing this session so an older stop never races a new turn.
    await markSessionMutatedOrActive(trackingKey);

    // Hydrate >30d evicted Blob snapshots during acquire `describe` before workloads run.
    // Give cold-boot Blob restores the full configured `config.timeoutMs` budget.
    const describeTimeoutMs =
      config.blobSnapshotEnabled && config.blobContainerUrl
        ? config.timeoutMs
        : Math.min(config.timeoutMs, 60_000);
    const described = await client.describe(sessionId, describeTimeoutMs, {
      includeRestoreHint: true,
    });
    const homeDir = described.result?.homeDir || DEFAULT_HOME_DIR;
    const remoteCwd = resolveRequestedCwd(params.requestedCwd, homeDir);

    return {
      providerLeaseId: sessionId,
      expiresAt: params.requestedExpiresAt ?? null,
      metadata: {
        provider: "azure-foundry",
        mode: config.mode,
        connectionId: config.connectionId ?? null,
        sessionId,
        hostedAgentName: config.hostedAgentName,
        homeDir,
        remoteCwd,
        reuseLease: config.reuseLease,
        computeBackend: described.result?.computeBackend ?? topology.kind,
        topologyBadge: topology.badge,
        aksResourceId: config.aksResourceId ?? null,
        blobSnapshotEnabled: config.blobSnapshotEnabled,
      },
    };
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const { config, client } = clientFor(params.config);
    const sessionId = params.providerLeaseId;
    const trackingKey = buildSessionTrackingKey(config, sessionId);
    await markSessionMutatedOrActive(trackingKey);

    try {
      const describeTimeoutMs =
        config.blobSnapshotEnabled && config.blobContainerUrl
          ? config.timeoutMs
          : Math.min(config.timeoutMs, 60_000);
      const described = await client.describe(sessionId, describeTimeoutMs, {
        includeRestoreHint: true,
      });
      const homeDir = described.result?.homeDir || readLeaseHomeDir({ metadata: params.leaseMetadata });
      const remoteCwd =
        params.requestedCwd?.trim() ||
        readLeaseRemoteCwd({ metadata: params.leaseMetadata }) ||
        `${homeDir}/workspaces/default`;

      return {
        providerLeaseId: sessionId,
        metadata: {
          ...(params.leaseMetadata ?? {}),
          provider: "azure-foundry",
          mode: config.mode,
          connectionId: config.connectionId ?? null,
          sessionId,
          homeDir,
          remoteCwd,
          reuseLease: config.reuseLease,
          resumedAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      if (isLostSessionError(error)) {
        return {
          providerLeaseId: null,
          metadata: {
            provider: "azure-foundry",
            expired: true,
          },
        };
      }
      throw error;
    }
  },

  async onEnvironmentInspectLease(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation> {
    const { config, client } = clientFor(params.config);
    try {
      const obs = await client.getSession(params.providerLeaseId, {
        timeoutMs: Math.min(config.timeoutMs, 15_000),
      });
      return {
        providerLeaseId: params.providerLeaseId,
        state: obs.state,
      };
    } catch (error) {
      if (isLostSessionError(error)) {
        return {
          providerLeaseId: params.providerLeaseId,
          state: "destroyed",
        };
      }
      return {
        providerLeaseId: params.providerLeaseId,
        state: "unknown",
      };
    }
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const { config, client } = clientFor(params.config);
    const sessionId = params.providerLeaseId;
    const trackingKey = buildSessionTrackingKey(config, sessionId);
    const shouldStop =
      params.cancelActiveWork === true ||
      params.resourceDisposition === "stop_and_retain" ||
      !config.reuseLease ||
      config.mode === "sandbox" ||
      config.stopSessionOnTurnEnd;

    let stopRetainTimedOut = false;

    if (config.blobSnapshotEnabled && config.blobContainerUrl && !params.cancelActiveWork) {
      try {
        // Always trigger a snapshot on turn release so mutations made during a
        // subsequent turn while an earlier upload is still in flight are coalesced
        // by Go's `Snapshotter.TriggerAsync` (`pendingReq`) and never lost!
        await client.triggerAsyncSnapshot(sessionId);
        if (shouldStop) {
          stopSnapshotTriggeredSessions.add(trackingKey);
          const inlineWaitMs = Math.min(config.timeoutMs, MAX_INLINE_SNAPSHOT_STOP_WAIT_MS);
          const waitRes = await client.waitForSnapshotBeforeStop(sessionId, inlineWaitMs);
          if (waitRes.failed) {
            pluginLogger?.warn(
              `Azure Foundry Blob snapshot failed for session ${sessionId} on release; proceeding to stop session.`,
            );
          } else if (waitRes.timedOut) {
            if (params.resourceDisposition === "stop_and_retain") {
              stopRetainTimedOut = true;
              throw new Error(
                `Timed out waiting for in-flight Azure Blob snapshot before stopping retained session ${sessionId}.`,
              );
            }
            scheduleDeferredStopAfterSnapshot(trackingKey, sessionId, client);
            return;
          }
        }
      } catch (error) {
        if (stopRetainTimedOut) {
          throw error;
        }
        pluginLogger?.warn(
          `Azure Foundry async snapshot trigger failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (shouldStop) {
      await cancelPendingSnapshotStop(trackingKey);
      await client.stopSession(sessionId);
      stopSnapshotTriggeredSessions.delete(trackingKey);
      return {
        providerLeaseId: sessionId,
        state: "stopped",
      };
    }
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    const sessionId = params.providerLeaseId ?? "";
    if (sessionId) {
      const { config, client } = clientFor(params.config);
      const trackingKey = buildSessionTrackingKey(config, sessionId);
      if (config.blobSnapshotEnabled && config.blobContainerUrl && !params.cancelActiveWork) {
        let snapshotTimedOut = false;
        try {
          await ensureStopSnapshotStarted(client, trackingKey, sessionId);
          const waitRes = await client.waitForSnapshotBeforeStop(sessionId, config.timeoutMs);
          if (waitRes.failed) {
            pluginLogger?.warn(
              `Azure Foundry pre-stop Blob snapshot failed for session ${sessionId}; proceeding to stop session.`,
            );
          } else if (waitRes.timedOut) {
            snapshotTimedOut = true;
            throw new Error(
              `Timed out waiting for in-flight Azure Blob snapshot before stopping session ${sessionId}; deferring stop for retry.`,
            );
          }
        } catch (error) {
          if (snapshotTimedOut) {
            throw error;
          }
          pluginLogger?.warn(
            `Azure Foundry pre-stop snapshot skipped for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      await cancelPendingSnapshotStop(trackingKey);
      await client.stopSession(sessionId);
      stopSnapshotTriggeredSessions.delete(trackingKey);
    }
    return {
      providerLeaseId: sessionId,
      state: "stopped",
    };
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<void> {
    if (!params.providerLeaseId) return;
    const { config, client } = clientFor(params.config);
    await markSessionMutatedOrActive(buildSessionTrackingKey(config, params.providerLeaseId));
    await client.deleteSession(params.providerLeaseId);
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const { config, client } = clientFor(params.config);
    const homeDir = readLeaseHomeDir(params.lease);
    const remoteCwd =
      readLeaseRemoteCwd(params.lease) ??
      params.workspace.remotePath ??
      `${homeDir}/workspaces/${params.issueId ?? "default"}`;

    if (params.lease.providerLeaseId) {
      await markSessionMutatedOrActive(buildSessionTrackingKey(config, params.lease.providerLeaseId));
      const execResp = await client.exec(
        params.lease.providerLeaseId,
        {
          command: "mkdir",
          args: ["-p", remoteCwd],
          cwd: homeDir,
          timeoutMs: Math.min(config.timeoutMs, 30_000),
        },
        Math.min(config.timeoutMs, 30_000),
      );
      if (execResp.result?.timedOut || (execResp.result?.exitCode ?? 1) !== 0) {
        throw new Error(
          `Failed to prepare Azure Foundry workspace at ${remoteCwd}: ${execResp.result?.stderr ?? "mkdir failed"}`,
        );
      }
    }

    return {
      cwd: remoteCwd,
      metadata: {
        provider: "azure-foundry",
        homeDir,
        remoteCwd,
      },
    };
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    const sessionId = params.lease.providerLeaseId;
    if (!sessionId) {
      return {
        exitCode: 1,
        timedOut: false,
        signal: null,
        stdout: "",
        stderr: "No Azure Foundry session ID available for execution.\n",
      };
    }
    const { config, client } = clientFor(params.config);
    await markSessionMutatedOrActive(buildSessionTrackingKey(config, sessionId));
    const timeoutMs = params.commandTimeoutMs ?? params.timeoutMs ?? config.timeoutMs;
    const cwd = params.cwd || readLeaseRemoteCwd(params.lease) || DEFAULT_WORKSPACES_DIR;

    try {
      const resp = await client.exec(
        sessionId,
        {
          command: params.command,
          args: params.args,
          cwd,
          env: params.env,
          stdin: params.stdin,
          timeoutMs,
        },
        timeoutMs,
      );
      const res = resp.result;
      return {
        exitCode: res?.exitCode ?? null,
        signal: res?.signal ?? null,
        timedOut: res?.timedOut ?? false,
        stdout: res?.stdout ?? "",
        stderr: res?.stderr ?? "",
        metadata: {
          provider: "azure-foundry",
          sessionId,
          durationMs: res?.durationMs ?? 0,
          hydration: resp.hydration ?? null,
        },
      };
    } catch (error) {
      if (isLostSessionError(error)) {
        return {
          exitCode: 1,
          timedOut: false,
          signal: null,
          stdout: "",
          stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        };
      }
      throw error;
    }
  },

  async onEnvironmentSyncIn(
    params: PluginEnvironmentSyncInParams,
  ): Promise<PluginEnvironmentSyncResult> {
    const sessionId = params.lease.providerLeaseId;
    if (!sessionId) {
      throw new Error("Azure Foundry syncIn requires an active provider lease ID.");
    }
    const { config, client } = clientFor(params.config);
    await markSessionMutatedOrActive(buildSessionTrackingKey(config, sessionId));
    const sandboxRoot = readLeaseHomeDir(params.lease);
    return await performFoundrySyncIn({
      client,
      sessionId,
      sandboxRoot,
      operations: params.operations,
      timeoutMs: Math.max(config.timeoutMs, params.minimumTimeoutMs ?? 0),
    });
  },

  async onEnvironmentSyncOut(
    params: PluginEnvironmentSyncOutParams,
  ): Promise<PluginEnvironmentSyncResult> {
    const sessionId = params.lease.providerLeaseId;
    if (!sessionId) {
      throw new Error("Azure Foundry syncOut requires an active provider lease ID.");
    }
    const { config, client } = clientFor(params.config);
    const sandboxRoot = readLeaseHomeDir(params.lease);
    return await performFoundrySyncOut({
      client,
      sessionId,
      sandboxRoot,
      operations: params.operations,
      timeoutMs: Math.max(config.timeoutMs, params.minimumTimeoutMs ?? 0),
    });
  },
});

export default plugin;
