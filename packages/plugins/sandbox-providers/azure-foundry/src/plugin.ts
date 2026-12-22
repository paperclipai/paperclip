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
  PluginEnvironmentTaskParams,
  PluginEnvironmentTaskResult,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
  PluginLogger,
} from "@paperclipai/plugin-sdk";
import {
  describeComputeTopology,
  parseAzureFoundryDriverConfig,
  validateAzureFoundryDriverConfig,
} from "./config.js";
import { performFoundrySyncIn, performFoundrySyncOut } from "./file-sync.js";
import {
  buildFoundrySessionId,
  createFoundryClient,
  FoundryInvocationError,
} from "./foundry-client.js";

const DEFAULT_HOME_DIR = "/home/session";
const DEFAULT_WORKSPACES_DIR = `${DEFAULT_HOME_DIR}/workspaces`;

let pluginLogger: PluginLogger | null = null;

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

  async onHealth() {
    return {
      status: "ok",
      message: "Microsoft Foundry (Azure) sandbox provider plugin healthy",
    };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseAzureFoundryDriverConfig(params.config);
    const errors = validateAzureFoundryDriverConfig(config);
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return {
      ok: true,
      normalizedConfig: { ...config },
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
            message: `Mode: ${config.mode === "computer" ? "Azure Foundry Computer (persistent 100 GiB $HOME per agent)" : "Azure Foundry Sandbox (isolated microVM per task)"}`,
          },
          {
            severity: "info",
            message: `Compute topology: ${effectiveBadge}`,
          },
        ],
        metadata: {
          provider: "azure-foundry",
          mode: config.mode,
          hostedAgentName: config.hostedAgentName,
          computeBackend: runtimeBackend,
          topologyBadge: effectiveBadge,
          latencyMs,
          homeDir: resp.result?.homeDir ?? DEFAULT_HOME_DIR,
          binaries: resp.result?.binaries ?? {},
          byoAks: resp.result?.byoAks ?? null,
          blobSnapshotEnabled: config.blobSnapshotEnabled,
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

    // Warm ping/describe over :8088 /invocations?agent_session_id=<sessionId>.
    // Never calls Foundry preview :exec so Serverless & BYO-AKS behave identically.
    const described = await client.describe(sessionId, Math.min(config.timeoutMs, 60_000));
    const homeDir = described.result?.homeDir || DEFAULT_HOME_DIR;
    const remoteCwd = resolveRequestedCwd(params.requestedCwd, homeDir);

    return {
      providerLeaseId: sessionId,
      expiresAt: params.requestedExpiresAt ?? null,
      metadata: {
        provider: "azure-foundry",
        mode: config.mode,
        sessionId,
        hostedAgentName: config.hostedAgentName,
        homeDir,
        remoteCwd,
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
    try {
      const described = await client.describe(sessionId, Math.min(config.timeoutMs, 60_000));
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
          sessionId,
          homeDir,
          remoteCwd,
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
      await client.ping(params.providerLeaseId, Math.min(config.timeoutMs, 15_000));
      return {
        providerLeaseId: params.providerLeaseId,
        state: "active",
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
  ): Promise<void> {
    if (!params.providerLeaseId) return;
    const { config, client } = clientFor(params.config);
    const sessionId = params.providerLeaseId;
    const shouldStop =
      params.resourceDisposition === "stop_and_retain" ||
      config.mode === "sandbox" ||
      config.stopSessionOnTurnEnd;

    // 1. Trigger 100% asynchronous out-of-band $HOME -> Azure Blob snapshot
    // (returns in <2ms before tar/zstd starts; 0ms turn latency penalty!).
    if (config.blobSnapshotEnabled && config.blobContainerUrl) {
      try {
        await client.triggerAsyncSnapshot(sessionId);
        // If we are about to immediately power off the microVM via :stop, let
        // the background Blob PUT finish first so hypervisor stop doesn't cut it off.
        if (shouldStop) {
          await client.waitForSnapshotBeforeStop(sessionId);
        }
      } catch (error) {
        pluginLogger?.warn(
          `Azure Foundry async snapshot trigger failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // 2. For Sandbox burst mode (or explicit stopSessionOnTurnEnd / stop_and_retain),
    // call Foundry's explicit :stop session endpoint to stop compute billing immediately
    // while retaining the persistent $HOME volume.
    if (shouldStop) {
      await client.stopSession(sessionId);
    }
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    const sessionId = params.providerLeaseId ?? "";
    if (sessionId) {
      const { config, client } = clientFor(params.config);
      if (config.blobSnapshotEnabled && config.blobContainerUrl) {
        await client.triggerAsyncSnapshot(sessionId).catch(() => undefined);
        await client.waitForSnapshotBeforeStop(sessionId).catch(() => undefined);
      }
      await client.stopSession(sessionId);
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
    const { client } = clientFor(params.config);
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

  async onEnvironmentTask(
    params: PluginEnvironmentTaskParams,
  ): Promise<PluginEnvironmentTaskResult> {
    const sessionId = params.lease.providerLeaseId;
    if (!sessionId) {
      throw new Error("Azure Foundry environmentTask requires an active provider lease ID.");
    }
    const { config, client } = clientFor(params.config);
    const op = params.operation;
    const remoteCwd = readLeaseRemoteCwd(params.lease) ?? DEFAULT_WORKSPACES_DIR;

    const payload: Record<string, unknown> = {
      taskId: params.taskId,
      kind: op.kind,
      cwd: remoteCwd,
    };

    if (op.kind === "prepare") {
      payload.harness = op.requirements.provider;
      payload.requirements = op.requirements;
    } else if (op.kind === "submit") {
      payload.harness = op.runner.harness;
      payload.bootstrapTicket = op.bootstrapTicket;
      if (op.configuredEnvironment) {
        payload.configuredEnvironment = op.configuredEnvironment;
      }
      if (op.launch) {
        payload.lifecycleMode = op.launch.lifecyclePolicy.mode;
        payload.idleTimeoutMs = op.launch.lifecyclePolicy.idleTimeoutMs ?? undefined;
        payload.runnerVersion = op.launch.runnerVersion;
        payload.runnerDigest = op.launch.runnerDigest;
      }
    } else if (op.kind === "resume") {
      payload.bootstrapTicket = op.bootstrapTicket;
      if (op.configuredEnvironment) {
        payload.configuredEnvironment = op.configuredEnvironment;
      }
    }

    const resp = await client.invoke<PluginEnvironmentTaskResult>(
      sessionId,
      {
        op: "runner_task",
        payload,
      },
      { timeoutMs: config.timeoutMs, includeRestoreHint: true },
    );

    if (!resp.result) {
      throw new Error(`Azure Foundry runner_task "${op.kind}" returned empty result.`);
    }

    // On task release, trigger async out-of-band Blob snapshot (0ms hot path).
    if (op.kind === "release" && config.blobSnapshotEnabled && config.blobContainerUrl) {
      void client.triggerAsyncSnapshot(sessionId).catch(() => undefined);
    }

    return resp.result;
  },
});

export default plugin;
