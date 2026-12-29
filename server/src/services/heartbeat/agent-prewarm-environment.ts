import type { Db } from "@paperclipai/db";
import type { PluginEnvironmentConfig } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { environmentService } from "../environments.js";
import {
  acquireStandbyPluginEnvironmentLease,
  describePluginEnvironmentTaskForPrewarm,
  probePluginEnvironmentDriver,
  resumePluginEnvironmentLease,
} from "../plugin-environment-driver.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { abandonedWorkspaceFilesParked } from "../remote-workspace-abandoned-files-hold.js";
import { resolveRunnerEnvironmentForRun } from "../runner-environment-lifecycle.js";
import {
  defaultPluginTaskDescribeCache,
  type PluginTaskDescribeCache,
} from "../native-runtime/plugin-task-describe-cache.js";
import {
  defaultPrewarmStandbyLeaseRegistry,
  isPrewarmStandbyLeasesEnabled,
  resolvePrewarmStandbyLeaseTtlMs,
  type PrewarmStandbyLeaseRegistry,
} from "../native-runtime/prewarm-standby-lease-registry.js";

export interface PrewarmPluginEnvironmentInput {
  db: Db;
  workerManager: PluginWorkerManager;
  environmentsSvc: ReturnType<typeof environmentService>;
  selectedEnvironmentForConfig: Parameters<typeof resolveRunnerEnvironmentForRun>[0] & { id: string; config: unknown };
  agent: {
    id: string;
    companyId: string;
    adapterType: string;
    adapterConfig: unknown;
    runtimeConfig: unknown;
  };
  userId: string;
  source: string;
  projectId: string | null;
  issueId?: string | null;
  timeoutMs: number;
  signal: AbortSignal;
  standbyLeaseRegistry?: PrewarmStandbyLeaseRegistry;
  pluginTaskDescribeCache?: PluginTaskDescribeCache;
  acquireStandbyPluginEnvironmentLease?: typeof acquireStandbyPluginEnvironmentLease;
  resumePluginEnvironmentLease?: typeof resumePluginEnvironmentLease;
  probePluginEnvironmentDriver?: typeof probePluginEnvironmentDriver;
  describePluginEnvironmentTaskForPrewarm?: typeof describePluginEnvironmentTaskForPrewarm;
}

export async function prewarmPluginEnvironment(input: PrewarmPluginEnvironmentInput): Promise<void> {
  if (input.signal.aborted) return;
  const { db, workerManager, environmentsSvc, selectedEnvironmentForConfig, agent, timeoutMs } = input;
  const envId = selectedEnvironmentForConfig.id;
  const envConfig = selectedEnvironmentForConfig.config as unknown as PluginEnvironmentConfig;
  const targetIssueId = input.issueId?.trim().toLowerCase() || null;
  const candidateLeases = targetIssueId
    ? await environmentsSvc.listLeases(envId, {
        companyId: agent.companyId,
        leasePolicy: "reuse_by_environment",
        agentId: agent.id,
        excludeKeptAfterReplacement: true,
      })
    : [];
  const reusableLease =
    (targetIssueId
      ? candidateLeases.find(
          (lease) =>
            lease.issueId?.toLowerCase() === targetIssueId &&
            lease.status === "retained" &&
            lease.leasePolicy === "reuse_by_environment" &&
            lease.metadata?.agentId === agent.id &&
            Boolean(lease.providerLeaseId) &&
            !abandonedWorkspaceFilesParked(lease),
        )
      : null) ?? null;

  if (input.signal.aborted) return;
  const standbyRegistry = input.standbyLeaseRegistry ?? defaultPrewarmStandbyLeaseRegistry;
  const sourceAdapterConfig = parseObject(agent.adapterConfig);
  const runtimeConfig = parseObject(agent.runtimeConfig);
  const preconfiguredHome =
    agent.adapterType === "paperclip_runner" && sourceAdapterConfig.homeMode === "preconfigured";
  const hasManagedAiBinding = !preconfiguredHome && Boolean(runtimeConfig.aiConnection);
  const resolvedEnvForStandby = resolveRunnerEnvironmentForRun(
    selectedEnvironmentForConfig,
    agent.adapterType,
    sourceAdapterConfig,
    undefined,
    hasManagedAiBinding ? "prewarm-managed" : undefined,
    { reusableLeaseSupported: true },
  );
  const standbyEnvConfig = resolvedEnvForStandby.config as unknown as PluginEnvironmentConfig;

  const acquireStandby = async () => {
    if (
      input.signal.aborted ||
      agent.adapterType !== "paperclip_runner" ||
      !isPrewarmStandbyLeasesEnabled()
    ) {
      return null;
    }
    const acquireFn = input.acquireStandbyPluginEnvironmentLease ?? acquireStandbyPluginEnvironmentLease;
    const result = await acquireFn({
      db,
      workerManager,
      companyId: agent.companyId,
      userId: input.userId,
      agentId: agent.id,
      environmentId: envId,
      config: standbyEnvConfig,
      source: input.source,
      ttlMs: resolvePrewarmStandbyLeaseTtlMs(),
      timeoutMs,
      signal: input.signal,
      standbyRegistry,
    }).catch(() => null);
    if (!input.signal.aborted && result?.status === "acquired" && result.providerLease.providerLeaseId) {
      const describeTask =
        input.describePluginEnvironmentTaskForPrewarm ?? describePluginEnvironmentTaskForPrewarm;
      await describeTask({
        db,
        workerManager,
        companyId: agent.companyId,
        agentId: agent.id,
        environmentId: envId,
        projectId: input.projectId,
        config: standbyEnvConfig,
        providerLeaseId: result.providerLease.providerLeaseId,
        leaseMetadata: parseObject(result.providerLease.metadata),
        timeoutMs,
        describeCache: input.pluginTaskDescribeCache ?? defaultPluginTaskDescribeCache,
      }).catch(() => undefined);
    }
    return result;
  };

  if (reusableLease?.providerLeaseId) {
    const useRealDriver = !input.resumePluginEnvironmentLease;
    const resumeLease = input.resumePluginEnvironmentLease ?? resumePluginEnvironmentLease;
    let resolveWorkerSettled: (() => void) | undefined;
    const workerSettled = useRealDriver
      ? new Promise<void>((resolve) => {
          resolveWorkerSettled = resolve;
        })
      : Promise.resolve();
    const resumeSettled = await Promise.allSettled([
      resumeLease({
        db,
        workerManager,
        companyId: agent.companyId,
        environmentId: envId,
        config: envConfig,
        providerLeaseId: reusableLease.providerLeaseId,
        leaseMetadata: parseObject(reusableLease.metadata),
        timeoutMs,
        onWorkerSettled: resolveWorkerSettled,
      }),
      workerSettled,
    ]);
    const resumedLease = resumeSettled[0]?.status === "fulfilled" ? resumeSettled[0].value : null;
    const activeProviderLeaseId = resumedLease?.providerLeaseId ?? reusableLease.providerLeaseId;
    const activeLeaseMetadata = parseObject(resumedLease?.metadata ?? reusableLease.metadata);
    if (!input.signal.aborted && activeProviderLeaseId) {
      const useRealDescribe = !input.describePluginEnvironmentTaskForPrewarm;
      const describeTask =
        input.describePluginEnvironmentTaskForPrewarm ?? describePluginEnvironmentTaskForPrewarm;
      let resolveDescribeSettled: (() => void) | undefined;
      const describeSettled = useRealDescribe
        ? new Promise<void>((resolve) => {
            resolveDescribeSettled = resolve;
          })
        : Promise.resolve();
      await Promise.allSettled([
        describeTask({
          db,
          workerManager,
          companyId: agent.companyId,
          agentId: agent.id,
          environmentId: envId,
          projectId: input.projectId,
          config: envConfig,
          providerLeaseId: activeProviderLeaseId,
          leaseMetadata: activeLeaseMetadata,
          timeoutMs,
          onWorkerSettled: resolveDescribeSettled,
          describeCache: input.pluginTaskDescribeCache ?? defaultPluginTaskDescribeCache,
        }),
        describeSettled,
      ]);
    }
    return;
  }

  const acquiredStandby = await acquireStandby().catch(() => null);
  if (!acquiredStandby && !input.signal.aborted) {
    const useRealDriver = !input.probePluginEnvironmentDriver;
    const probeDriver = input.probePluginEnvironmentDriver ?? probePluginEnvironmentDriver;
    let resolveWorkerSettled: (() => void) | undefined;
    const workerSettled = useRealDriver
      ? new Promise<void>((resolve) => {
          resolveWorkerSettled = resolve;
        })
      : Promise.resolve();
    await Promise.allSettled([
      probeDriver({
        db,
        workerManager,
        companyId: agent.companyId,
        environmentId: envId,
        config: envConfig,
        timeoutMs,
        onWorkerSettled: resolveWorkerSettled,
      }),
      workerSettled,
    ]);
  }
}
