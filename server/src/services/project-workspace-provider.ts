import { and, eq, exists, notInArray, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { pluginCompanySettings, plugins, projectWorkspaces, type Db } from "@paperclipai/db";
import { freshWorkspaceSchema } from "@paperclipai/plugin-sdk";
import type { Environment, PaperclipPluginManifestV1, ProjectExecutionWorkspacePolicy, ProjectWorkspaceProviderConfiguration } from "@paperclipai/shared";
import { parseObject } from "../adapters/utils.js";
import { parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { workspaceWorkerRefusal } from "./workspace-provider-failure.js";
import { conflict, type HttpError } from "../errors.js";

export function isWorkspaceProvider(manifest: PaperclipPluginManifestV1) {
  return Boolean(manifest.workspaceProvider && manifest.capabilities.includes("workspaces.manage") &&
    manifest.resourceLifecycle?.includes("project"));
}

type ProviderDb = Pick<Db, "select">;
export type WorkspaceWorkers = Pick<PluginWorkerManager, "call" | "getWorker">;

export async function requireWorkspaceProviderWorker(
  db: ProviderDb,
  workers: WorkspaceWorkers | undefined,
  companyId: string,
  pluginId: string,
  /** Before a call, a ready provider whose worker is not running is a retryable refusal: no request is sent. */
  beforeCall = false,
) {
  const [row] = await db
    .select({ plugin: plugins, enabled: pluginCompanySettings.enabled })
    .from(plugins)
    .leftJoin(
      pluginCompanySettings,
      and(
        eq(pluginCompanySettings.pluginId, plugins.id),
        eq(pluginCompanySettings.companyId, companyId),
      ),
    )
    .where(eq(plugins.id, pluginId));
  const plugin = row?.plugin;
  const enabled = row?.enabled;
  const worker = workers?.getWorker(pluginId);
  const refusal = beforeCall && workers && plugin?.status === "ready" && enabled !== false &&
    isWorkspaceProvider(plugin.manifestJson) ? workspaceWorkerRefusal(pluginId, worker) : null;
  if (refusal) throw refusal;
  if (
    !workers ||
    !plugin ||
    plugin.status !== "ready" ||
    enabled === false ||
    !isWorkspaceProvider(plugin.manifestJson) ||
    !worker?.supportedMethods?.includes("workspaceOperation")
  ) {
    throw conflict("The workspace storage plugin is unavailable");
  }
  return plugin;
}

export async function listProjectWorkspaceProviders(db: ProviderDb, companyId: string) {
  const rows = await db.select({ plugin: plugins, enabled: pluginCompanySettings.enabled })
    .from(plugins)
    .leftJoin(pluginCompanySettings, and(eq(pluginCompanySettings.pluginId, plugins.id),
      eq(pluginCompanySettings.companyId, companyId)))
    .where(notInArray(plugins.status, ["disabled", "uninstalled"]));
  return rows.filter(row => row.enabled !== false && isWorkspaceProvider(row.plugin.manifestJson))
    .map(row => row.plugin);
}

type Provider = Awaited<ReturnType<typeof listProjectWorkspaceProviders>>[number];

export function resolveProjectWorkspaceProvider(
  rawPolicy: unknown,
  providers: Provider[],
  hasGitSource: boolean,
): ProjectWorkspaceProviderConfiguration {
  const policy = parseProjectExecutionWorkspacePolicy(rawPolicy);
  const explicit = policy?.storageProviderPluginId !== undefined;
  const pluginId = policy?.storageProviderPluginId ?? null;
  const selected = pluginId ? providers.find(plugin => plugin.id === pluginId) : undefined;
  let error: string | null = null;
  const declaration = selected?.manifestJson.workspaceProvider;
  const supplied = hasGitSource ? declaration?.defaultForProjects : undefined;
  const effectivePolicy = pluginId ? parseProjectExecutionWorkspacePolicy({
    enabled: true,
    ...(supplied ? { defaultMode: supplied.mode } : {}),
    ...policy,
    storageProviderPluginId: pluginId,
    ...(supplied ? { workspaceStrategy: { type: supplied.strategy, ...policy?.workspaceStrategy } } : {}),
  }) : policy;
  if (pluginId && !selected) error = "The workspace storage plugin is unavailable";
  if (declaration && effectivePolicy && hasGitSource && (
    effectivePolicy.enabled === false ||
    (effectivePolicy.defaultMode && !declaration.modes.includes(effectivePolicy.defaultMode as "isolated_workspace")) ||
    (effectivePolicy.workspaceStrategy?.type && !declaration.strategies.includes(effectivePolicy.workspaceStrategy.type as "git_worktree"))
  )) {
    error = "The storage plugin does not support the explicit project workspace settings. Change the workspace mode or strategy, or select another storage provider in project configuration.";
  }
  return {
    source: explicit ? "project" : "core",
    pluginId,
    displayName: selected?.manifestJson.displayName ?? (pluginId ? "Unavailable provider" : "Core / local"),
    requiresGitAuthorization: Boolean(selected?.manifestJson.capabilities.includes("projects.git-credentials")),
    providers: providers.map(plugin => ({ id: plugin.id, displayName: plugin.manifestJson.displayName,
      isDefault: Boolean(plugin.manifestJson.workspaceProvider?.defaultForProjects) })),
    effectivePolicy,
    error,
  };
}

export function sourcelessProjectWorkspacePolicy(rawPolicy: unknown): ProjectExecutionWorkspacePolicy | null {
  const policy = parseProjectExecutionWorkspacePolicy(rawPolicy);
  if (policy?.storageProviderPluginId === undefined) return policy;
  const { storageProviderPluginId: _storage, ...settings } = policy;
  return Object.keys(settings).some(key => key !== "enabled") ? settings : null;
}

export async function effectiveProjectWorkspacePolicy(db: ProviderDb, companyId: string, rawPolicy: unknown, hasGitSource: boolean) {
  const configuration = resolveProjectWorkspaceProvider(rawPolicy, await listProjectWorkspaceProviders(db, companyId), hasGitSource);
  if (configuration.error) throw conflict(configuration.error);
  return configuration.effectivePolicy;
}

export function projectStorageForEnvironment(
  environment: Pick<Environment, "driver" | "config">,
  providers: Array<Pick<Provider, "id" | "pluginKey" | "manifestJson">>,
): { pluginId: string | null } | null {
  if (["local", "ssh", "sandbox"].includes(environment.driver)) {
    return environment.driver === "sandbox" && environment.config.provider === "fake" ? null : { pluginId: null };
  }
  if (environment.driver !== "plugin") return null;
  const plugin = providers.find(value => value.pluginKey === environment.config.pluginKey);
  const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === environment.config.driverKey
    && value.kind !== "sandbox_provider" && value.supportsTasks === true);
  return plugin && driver && plugin.manifestJson.capabilities.includes("environment.drivers.register")
    ? { pluginId: plugin.id } : null;
}

export function projectHasConfiguredWorkspaceSql(
  reader: Pick<Db, "select">,
  companyId: string,
  projectIdColumn: SQL | AnyColumn,
) {
  return exists(
    reader
      .select({ id: projectWorkspaces.id })
      .from(projectWorkspaces)
      .where(
        and(
          eq(projectWorkspaces.projectId, projectIdColumn),
          eq(projectWorkspaces.companyId, companyId),
          sql`(nullif(btrim(${projectWorkspaces.cwd}), '') is not null
            or nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null)`,
        ),
      ),
  ).mapWith(Boolean);
}

export function projectStorageEnvironmentMismatchError(input: {
  storageDisplayName: string;
  environmentName: string;
  guidance?: string;
}): HttpError {
  const guidance =
    input.guidance ??
    "Use an agent in a compatible environment, or create a project for this environment.";
  return conflict(
    `This project's workspace storage (${input.storageDisplayName}) does not support the environment "${input.environmentName}". ${guidance}`,
    { code: "project_environment_incompatible", retryable: false },
  );
}

export function assertProjectStorageEnvironment(
  provider: Pick<Provider, "id" | "pluginKey" | "manifestJson">,
  environment: Pick<Environment, "driver" | "config" | "name">,
  guidance?: string,
) {
  if (projectStorageForEnvironment(environment, [provider])?.pluginId !== provider.id) {
    throw projectStorageEnvironmentMismatchError({
      storageDisplayName: provider.manifestJson.displayName,
      environmentName: environment.name,
      guidance,
    });
  }
}

export function evaluateProjectStorageEnvironment(input: {
  storageProviderPluginId: string | null | undefined;
  providers: Array<Pick<Provider, "id" | "pluginKey" | "manifestJson">>;
  environment: Pick<Environment, "driver" | "config" | "name">;
  adapterType?: string | null;
  guidance?: string;
}):
  | { compatible: true }
  | {
      compatible: false;
      storageProviderPluginId: string | null;
      storageDisplayName: string;
      error: HttpError;
    } {
  const storagePluginId = input.storageProviderPluginId ?? null;
  if (storagePluginId) {
    const provider = input.providers.find((candidate) => candidate.id === storagePluginId);
    if (provider) {
      try {
        assertProjectStorageEnvironment(provider, input.environment, input.guidance);
      } catch (error) {
        return {
          compatible: false,
          storageProviderPluginId: provider.id,
          storageDisplayName: provider.manifestJson.displayName,
          error: error as HttpError,
        };
      }
    }
    return { compatible: true };
  }

  if (input.adapterType === "paperclip_runner" && input.environment.driver === "plugin") {
    const environmentStorage = projectStorageForEnvironment(input.environment, input.providers);
    if (environmentStorage?.pluginId) {
      const storageDisplayName = "Core / local";
      return {
        compatible: false,
        storageProviderPluginId: null,
        storageDisplayName,
        error: projectStorageEnvironmentMismatchError({
          storageDisplayName,
          environmentName: input.environment.name,
          guidance: input.guidance,
        }),
      };
    }
  }

  return { compatible: true };
}

function nonEmptyTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isMovedProjectlessTaskDirectory(input: {
  workspace: {
    id: string;
    metadata?: Record<string, unknown> | null;
    sourceIssueId?: string | null;
    status?: string;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    repoUrl?: string | null;
    branchName?: string | null;
    strategyType?: string | null;
    cwd?: string | null;
  };
  owner: Record<string, unknown>;
  taskWorkspaceOwner: {
    agentId: string;
    environmentId: string;
    pluginKey: unknown;
    driverKey: unknown;
  };
  agentId: string;
  canReplaceTaskDirectory?: boolean;
  issueId?: string | null;
  issueExecutionWorkspaceId?: string | null;
}): boolean {
  const { workspace, owner, taskWorkspaceOwner } = input;
  if (!input.canReplaceTaskDirectory || !input.issueId) return false;
  if (!nonEmptyTrimmedString(owner.agentId)) return false;
  if (!nonEmptyTrimmedString(owner.environmentId)) return false;
  if (
    owner.environmentId === taskWorkspaceOwner.environmentId &&
    owner.driverKey === taskWorkspaceOwner.driverKey
  ) {
    return false;
  }
  if (!nonEmptyTrimmedString(owner.pluginKey) || !nonEmptyTrimmedString(owner.driverKey) || !nonEmptyTrimmedString(taskWorkspaceOwner.driverKey)) {
    return false;
  }
  if (input.issueExecutionWorkspaceId !== workspace.id || workspace.sourceIssueId !== input.issueId || workspace.status !== "active") {
    return false;
  }
  if (workspace.projectId || workspace.projectWorkspaceId || workspace.repoUrl || workspace.branchName || workspace.strategyType !== "project_primary") {
    return false;
  }
  const rawFresh = workspace.metadata?.runnerTaskFreshWorkspace;
  if (rawFresh === undefined) {
    return workspace.cwd === `/workspaces/${input.issueId}`;
  }
  const fresh = freshWorkspaceSchema.safeParse(rawFresh);
  return fresh.success && fresh.data.attemptId === workspace.id && workspace.cwd === `/workspaces/${workspace.id}`;
}

export function evaluateRetainedPluginTaskWorkspaceOwnership(input: {
  workspace: {
    id: string;
    providerType: string;
    metadata?: Record<string, unknown> | null;
    sourceIssueId?: string | null;
    status?: string;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    repoUrl?: string | null;
    branchName?: string | null;
    strategyType?: string | null;
    cwd?: string | null;
  };
  agentId: string;
  adapterType: string;
  environment: Pick<Environment, "id" | "driver" | "config"> | null;
  allowDetachOnReassignment?: boolean;
  canReplaceTaskDirectory?: boolean;
  issueId?: string | null;
  issueExecutionWorkspaceId?: string | null;
}): "compatible" | "detach_and_replace" | "mismatch" {
  const { workspace, environment } = input;
  const pluginTaskWorkspace =
    environment?.driver === "plugin" && input.adapterType === "paperclip_runner";
  const pluginConfig = parseObject(environment?.config);
  const taskWorkspaceOwner = pluginTaskWorkspace && environment
    ? {
        agentId: input.agentId,
        environmentId: environment.id,
        pluginKey: pluginConfig.pluginKey ?? null,
        driverKey: pluginConfig.driverKey ?? null,
      }
    : null;
  const owner = parseObject(workspace.metadata?.runnerTaskWorkspaceOwner);
  const hasOwner = Object.keys(owner).length > 0;
  if (
    workspace.providerType === "adapter_managed" &&
    taskWorkspaceOwner &&
    input.allowDetachOnReassignment !== false &&
    owner.pluginKey === taskWorkspaceOwner.pluginKey
  ) {
    const reassigned =
      typeof owner.agentId === "string" &&
      owner.agentId !== input.agentId &&
      owner.environmentId === taskWorkspaceOwner.environmentId &&
      owner.driverKey === taskWorkspaceOwner.driverKey;
    const movedTaskDirectory = isMovedProjectlessTaskDirectory({
      workspace,
      owner,
      taskWorkspaceOwner,
      agentId: input.agentId,
      canReplaceTaskDirectory: input.canReplaceTaskDirectory,
      issueId: input.issueId,
      issueExecutionWorkspaceId: input.issueExecutionWorkspaceId,
    });
    if (reassigned || movedTaskDirectory) {
      return "detach_and_replace";
    }
  }
  if (
    (pluginTaskWorkspace && workspace.providerType !== "plugin" && !hasOwner) ||
    (hasOwner &&
      (!taskWorkspaceOwner ||
        Object.entries(taskWorkspaceOwner).some(([key, value]) => owner[key] !== value)))
  ) {
    return "mismatch";
  }
  return "compatible";
}

/**
 * The environment that holds a retained plugin task workspace when it is not
 * the run's environment. Only a complete Runner owner record proves where the
 * files are; anything else stays an ownership refusal.
 */
export function readRetainedPluginTaskWorkspaceElsewhere(input: {
  workspace: { providerType: string; metadata?: Record<string, unknown> | null };
  agentId: string;
  environmentId: string;
}): { environmentId: string; byAnotherAgent: boolean } | null {
  if (input.workspace.providerType !== "adapter_managed") return null;
  const owner = parseObject(input.workspace.metadata?.runnerTaskWorkspaceOwner);
  const ownerAgentId = nonEmptyTrimmedString(owner.agentId);
  const ownerEnvironmentId = nonEmptyTrimmedString(owner.environmentId);
  if (!ownerAgentId || !ownerEnvironmentId
    || !nonEmptyTrimmedString(owner.pluginKey) || !nonEmptyTrimmedString(owner.driverKey)) return null;
  if (ownerEnvironmentId === input.environmentId) return null;
  return { environmentId: ownerEnvironmentId, byAnotherAgent: ownerAgentId !== input.agentId };
}
