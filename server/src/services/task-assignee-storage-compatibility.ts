import { and, asc, eq, exists, sql } from "drizzle-orm";
import {
  agents,
  environments,
  executionWorkspaces,
  projects,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import { readWorkspaceProviderBinding, type Environment } from "@paperclipai/shared";
import { parseObject } from "../adapters/utils.js";
import { conflict, type HttpError } from "../errors.js";
import { environmentService } from "./environments.js";
import { isExecutionForcedToKubernetes } from "./execution-allowlist.js";
import {
  parseIssueExecutionWorkspaceSettings,
  parseProjectExecutionWorkspacePolicy,
  resolveExecutionWorkspaceEnvironmentId,
} from "./execution-workspace-policy.js";
import { heartbeatExternalProvider } from "./heartbeat/external-provider.js";
import { instanceSettingsService } from "./instance-settings.js";
import { isProviderApiSetupDraft } from "./native-runtime/provider-api-placement.js";
import {
  listProjectWorkspaceProviders,
  projectStorageForEnvironment,
} from "./project-workspace-provider.js";
import {
  readRemoteWorkspaceAuthority,
  supportsRemoteWorkspaceExecution,
} from "./remote-workspaces.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbReader = Db | DbTransaction;

export type StorageCompatibilityOutcome =
  | { compatible: true }
  | {
      compatible: false;
      code:
        | "project_environment_incompatible"
        | "remote_workspace_environment_incompatible"
        | "plugin_workspace_owner_mismatch";
      error: HttpError;
    };

function isControllerOnlyAgent(agent: {
  adapterType: string;
  adapterConfig: unknown;
}): boolean {
  return (
    heartbeatExternalProvider({
      run: { runtimeMode: null, runnerProfileJson: null },
      agent,
    }) !== null || isProviderApiSetupDraft(agent)
  );
}

async function findLocalEnvironmentReadOnly(reader: DbReader): Promise<Environment> {
  const [row] = await reader
    .select()
    .from(environments)
    .where(and(eq(environments.driver, "local"), eq(environments.status, "active")))
    .orderBy(asc(environments.createdAt))
    .limit(1);
  if (row) {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      driver: row.driver as Environment["driver"],
      status: row.status as Environment["status"],
      config: (row.config as Record<string, unknown> | null) ?? {},
      envVars: (row.envVars as Environment["envVars"] | null) ?? {},
      metadata: (row.metadata as Record<string, unknown> | null) ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  const now = new Date(0);
  return {
    id: "local",
    name: "Local",
    description: null,
    driver: "local",
    status: "active",
    config: {},
    envVars: {},
    metadata: null,
    createdAt: now,
    updatedAt: now,
  };
}

async function resolveAssigneeExecutionEnvironment(
  reader: DbReader,
  input: {
    companyId: string;
    assignee: Pick<
      typeof agents.$inferSelect,
      "id" | "companyId" | "adapterType" | "adapterConfig" | "defaultEnvironmentId" | "permissions"
    >;
    project?: { companyId: string; executionWorkspacePolicy: unknown } | null;
    executionPolicy?: unknown;
    executionWorkspaceSettings?: unknown;
  },
): Promise<Environment | null> {
  const db = reader as unknown as Db;
  const settingsSvc = instanceSettingsService(db);
  const envsSvc = environmentService(db);
  const [resolvedSettings, experimental, localEnvironment] = await Promise.all([
    settingsSvc.get(),
    settingsSvc.getExperimental(),
    findLocalEnvironmentReadOnly(reader),
  ]);
  const managedSandboxOnly = experimental.enableManagedSandboxOnly === true;
  if (
    isExecutionForcedToKubernetes({
      executionMode: resolvedSettings.general.executionMode,
      managedSandboxOnly,
    })
  ) {
    const kubernetesEnv = await envsSvc.findKubernetesEnvironment(input.companyId);
    return (
      kubernetesEnv ?? {
        ...localEnvironment,
        id: "kubernetes",
        name: "Kubernetes",
        driver: "sandbox",
        config: { provider: "kubernetes" },
      }
    );
  }

  const trust = resolveCoreTrustPreset({
    companyId: input.companyId,
    agent: { companyId: input.assignee.companyId, permissions: input.assignee.permissions },
    project: input.project ?? null,
    issue: { companyId: input.companyId, executionPolicy: input.executionPolicy },
  });
  const lowTrustIssueEnvironmentId =
    trust.kind === "low_trust_review"
      ? (parseIssueExecutionWorkspaceSettings(input.executionWorkspaceSettings, {
          includeEnvironmentId: true,
        })?.environmentId ?? null)
      : null;
  const managedSandboxEnvironment = managedSandboxOnly
    ? await envsSvc.findManagedSandboxEnvironment(input.companyId)
    : null;
  let resolution: { environmentId: string };
  try {
    resolution = resolveExecutionWorkspaceEnvironmentId({
      lowTrustIssueEnvironmentId,
      agentDefaultEnvironmentId: input.assignee.defaultEnvironmentId,
      instanceDefaultEnvironmentId: resolvedSettings.defaultEnvironmentId ?? null,
      localDefaultEnvironmentId: localEnvironment.id,
      managedSandboxOnly,
      managedSandboxEnvironmentId: managedSandboxEnvironment?.id ?? null,
    });
  } catch {
    return null;
  }
  if (resolution.environmentId === localEnvironment.id) {
    return localEnvironment;
  }
  return envsSvc.getById(resolution.environmentId);
}

function buildProjectStorageMismatchError(input: {
  storageDisplayName: string;
  environmentName: string;
  guidance: string;
}): HttpError {
  return conflict(
    `This project's workspace storage (${input.storageDisplayName}) does not support the environment "${input.environmentName}". ${input.guidance}`,
    { code: "project_environment_incompatible", retryable: false },
  );
}

export async function evaluateAssigneeProjectStorageCompatibility(
  reader: DbReader,
  input: {
    companyId: string;
    projectId: string | null | undefined;
    assigneeAgentId: string | null | undefined;
    executionPolicy?: unknown;
    executionWorkspaceSettings?: unknown;
    guidance?: string;
  },
): Promise<StorageCompatibilityOutcome> {
  if (!input.projectId || !input.assigneeAgentId) {
    return { compatible: true };
  }
  const [assignee] = await reader
    .select({
      id: agents.id,
      companyId: agents.companyId,
      adapterType: agents.adapterType,
      adapterConfig: agents.adapterConfig,
      defaultEnvironmentId: agents.defaultEnvironmentId,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.id, input.assigneeAgentId), eq(agents.companyId, input.companyId)))
    .limit(1);
  if (!assignee || isControllerOnlyAgent(assignee)) {
    return { compatible: true };
  }

  const [project] = await reader
    .select({
      id: projects.id,
      companyId: projects.companyId,
      executionWorkspacePolicy: projects.executionWorkspacePolicy,
      hasWorkspace: exists(
        reader
          .select({ id: projectWorkspaces.id })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.projectId, projects.id),
              eq(projectWorkspaces.companyId, input.companyId),
              sql`(nullif(btrim(${projectWorkspaces.cwd}), '') is not null
                or nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null)`,
            ),
          ),
      ).mapWith(Boolean),
    })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
    .limit(1);
  if (!project || !project.hasWorkspace) {
    return { compatible: true };
  }

  const environment = await resolveAssigneeExecutionEnvironment(reader, {
    companyId: input.companyId,
    assignee,
    project,
    executionPolicy: input.executionPolicy,
    executionWorkspaceSettings: input.executionWorkspaceSettings,
  });
  if (!environment) {
    return { compatible: true };
  }

  const providers = await listProjectWorkspaceProviders(reader as unknown as Db, input.companyId);
  const policy = parseProjectExecutionWorkspacePolicy(project.executionWorkspacePolicy);
  const storagePluginId = policy?.storageProviderPluginId ?? null;
  const guidance =
    input.guidance ??
    "Use an agent in a compatible environment, choose a project for this environment, or omit projectId if the task does not need a project repository workspace.";

  if (storagePluginId) {
    const provider = providers.find((candidate) => candidate.id === storagePluginId);
    if (
      provider &&
      projectStorageForEnvironment(environment, [provider])?.pluginId !== provider.id
    ) {
      return {
        compatible: false,
        code: "project_environment_incompatible",
        error: buildProjectStorageMismatchError({
          storageDisplayName: provider.manifestJson.displayName,
          environmentName: environment.name,
          guidance,
        }),
      };
    }
    return { compatible: true };
  }

  if (assignee.adapterType === "paperclip_runner" && environment.driver === "plugin") {
    const environmentStorage = projectStorageForEnvironment(environment, providers);
    if (environmentStorage?.pluginId) {
      return {
        compatible: false,
        code: "project_environment_incompatible",
        error: buildProjectStorageMismatchError({
          storageDisplayName: "Core / local",
          environmentName: environment.name,
          guidance,
        }),
      };
    }
  }

  return { compatible: true };
}

export async function assertTaskReassignmentStorageCompatible(
  reader: DbReader,
  input: {
    companyId: string;
    target: Pick<
      typeof import("@paperclipai/db").issues.$inferSelect,
      | "id"
      | "projectId"
      | "projectWorkspaceId"
      | "executionWorkspaceId"
      | "workspaceSelection"
      | "workspacePendingSelection"
      | "workspaceBindingRevision"
    > & {
      executionPolicy?: unknown;
      executionWorkspaceSettings?: unknown;
    };
    assigneeAgentId: string | null;
  },
): Promise<void> {
  if (!input.assigneeAgentId) return;
  const [assignee] = await reader
    .select({
      id: agents.id,
      companyId: agents.companyId,
      adapterType: agents.adapterType,
      adapterConfig: agents.adapterConfig,
      defaultEnvironmentId: agents.defaultEnvironmentId,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.id, input.assigneeAgentId), eq(agents.companyId, input.companyId)))
    .limit(1);
  if (!assignee || isControllerOnlyAgent(assignee)) return;

  const { target } = input;
  const pendingSelection =
    target.workspacePendingSelection?.expectedBindingRevision === target.workspaceBindingRevision
      ? target.workspacePendingSelection.intent.selection
      : undefined;
  const activeSelection = pendingSelection ?? target.workspaceSelection?.selection;

  const projectRow = target.projectId
    ? await reader
        .select({
          companyId: projects.companyId,
          executionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(projects)
        .where(and(eq(projects.id, target.projectId), eq(projects.companyId, input.companyId)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const environment = await resolveAssigneeExecutionEnvironment(reader, {
    companyId: input.companyId,
    assignee,
    project: projectRow,
    executionPolicy: target.executionPolicy,
    executionWorkspaceSettings: target.executionWorkspaceSettings,
  });
  if (!environment) return;

  const boundWorkspaceId =
    target.executionWorkspaceId ??
    (activeSelection?.kind === "existing" ? activeSelection.workspaceId : null);

  if (boundWorkspaceId) {
    const [workspace] = await reader
      .select()
      .from(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.id, boundWorkspaceId),
          eq(executionWorkspaces.companyId, input.companyId),
        ),
      )
      .limit(1);
    if (workspace) {
      if (
        readRemoteWorkspaceAuthority(workspace.metadata) !== null &&
        !supportsRemoteWorkspaceExecution(assignee.adapterType, environment.driver)
      ) {
        throw conflict(
          `This task's saved workspace is kept in remote workspace storage, which the environment "${environment.name}" cannot use. Only a Paperclip Runner agent in a sandbox environment, or a supported agent in an SSH environment, can continue it.`,
          { code: "remote_workspace_environment_incompatible", retryable: false },
        );
      }

      const providers = await listProjectWorkspaceProviders(reader as unknown as Db, input.companyId);
      const bindingPluginId =
        readWorkspaceProviderBinding(workspace.metadata)?.pluginId ??
        (typeof parseObject(workspace.metadata).workspaceProviderOwner === "string"
          ? String(parseObject(workspace.metadata).workspaceProviderOwner)
          : null);
      if (bindingPluginId || workspace.providerType === "plugin") {
        const workspaceProjectPolicy =
          workspace.projectId && workspace.projectId === target.projectId
            ? parseProjectExecutionWorkspacePolicy(projectRow?.executionWorkspacePolicy)
            : workspace.projectId
              ? await reader
                  .select({ policy: projects.executionWorkspacePolicy })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.id, workspace.projectId),
                      eq(projects.companyId, input.companyId),
                    ),
                  )
                  .limit(1)
                  .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.policy))
              : null;
        const ownerPluginId = bindingPluginId ?? workspaceProjectPolicy?.storageProviderPluginId ?? null;
        const provider = ownerPluginId
          ? providers.find((candidate) => candidate.id === ownerPluginId)
          : undefined;
        if (
          provider &&
          projectStorageForEnvironment(environment, [provider])?.pluginId !== provider.id
        ) {
          throw buildProjectStorageMismatchError({
            storageDisplayName: provider.manifestJson.displayName,
            environmentName: environment.name,
            guidance: "Use an agent in a compatible environment, or delegate follow-up work with create_task.",
          });
        }
      }

      const owner = parseObject(workspace.metadata?.runnerTaskWorkspaceOwner);
      const hasOwner = Object.keys(owner).length > 0;
      const pluginTaskWorkspace =
        environment.driver === "plugin" && assignee.adapterType === "paperclip_runner";
      const pluginConfig = parseObject(environment.config);
      const sameEnvironmentPluginOwner =
        workspace.providerType === "adapter_managed" &&
        pluginTaskWorkspace &&
        owner.pluginKey === (pluginConfig.pluginKey ?? null) &&
        owner.environmentId === environment.id &&
        owner.driverKey === (pluginConfig.driverKey ?? null);
      if (
        !sameEnvironmentPluginOwner &&
        ((pluginTaskWorkspace && workspace.providerType !== "plugin" && !hasOwner) ||
          (hasOwner &&
            (!pluginTaskWorkspace ||
              owner.agentId !== assignee.id ||
              owner.environmentId !== environment.id ||
              owner.pluginKey !== (pluginConfig.pluginKey ?? null) ||
              owner.driverKey !== (pluginConfig.driverKey ?? null))))
      ) {
        throw conflict(
          "The retained workspace belongs to a different agent, environment, or storage provider.",
          { code: "plugin_workspace_owner_mismatch", retryable: false },
        );
      }
      return;
    }
  }

  if (activeSelection?.kind === "task_directory") {
    return;
  }

  let sourceProjectId = target.projectId;
  const configuredSourceId =
    activeSelection?.kind === "configured_source"
      ? activeSelection.projectWorkspaceId
      : target.projectWorkspaceId;
  if (configuredSourceId) {
    const [source] = await reader
      .select({ projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces)
      .where(
        and(
          eq(projectWorkspaces.id, configuredSourceId),
          eq(projectWorkspaces.companyId, input.companyId),
        ),
      )
      .limit(1);
    if (source?.projectId) {
      sourceProjectId = source.projectId;
    }
  }

  const outcome = await evaluateAssigneeProjectStorageCompatibility(reader, {
    companyId: input.companyId,
    projectId: sourceProjectId,
    assigneeAgentId: input.assigneeAgentId,
    executionPolicy: target.executionPolicy,
    executionWorkspaceSettings: target.executionWorkspaceSettings,
    guidance: "Use an agent in a compatible environment, or delegate follow-up work with create_task.",
  });
  if (!outcome.compatible) {
    throw outcome.error;
  }
}
