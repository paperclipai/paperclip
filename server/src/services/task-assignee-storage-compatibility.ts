import { managedSandboxRequired } from "./managed-sandbox-host-floor.js";
import { and, asc, eq } from "drizzle-orm";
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
import { executionWorkspaceService } from "./execution-workspaces.js";
import {
  lowTrustIssueEnvironmentIdForResolution,
  ManagedSandboxUnavailableError,
  parseProjectExecutionWorkspacePolicy,
  resolveExecutionWorkspaceEnvironmentId,
} from "./execution-workspace-policy.js";
import { heartbeatExternalProvider } from "./heartbeat/external-provider.js";
import { instanceSettingsService } from "./instance-settings.js";
import { isProviderApiSetupDraft } from "./native-runtime/provider-api-placement.js";
import {
  evaluateProjectStorageEnvironment,
  evaluateRetainedPluginTaskWorkspaceOwnership,
  listProjectWorkspaceProviders,
  projectHasConfiguredWorkspaceSql,
} from "./project-workspace-provider.js";
import {
  hasActiveTaskWorkspaceRunHolder,
  isProjectDerivedWorkspaceBindingStale,
} from "./project-move-workspace-reconciliation.js";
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
  const envsSvc = environmentService(db);
  const [resolvedSettings, localEnvironment] = await Promise.all([
    instanceSettingsService(db).get(),
    findLocalEnvironmentReadOnly(reader),
  ]);
  const managedSandboxOnly = managedSandboxRequired(resolvedSettings.experimental);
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
  const managedSandboxEnvironment = managedSandboxOnly
    ? typeof envsSvc.findManagedExecutionEnvironment === "function"
      ? await envsSvc.findManagedExecutionEnvironment(input.companyId)
      : await envsSvc.findManagedSandboxEnvironment(input.companyId)
    : null;
  let environmentId: string;
  try {
    ({ environmentId } = resolveExecutionWorkspaceEnvironmentId({
      lowTrustIssueEnvironmentId: lowTrustIssueEnvironmentIdForResolution(
        trust.kind,
        input.executionWorkspaceSettings,
      ),
      agentDefaultEnvironmentId: input.assignee.defaultEnvironmentId,
      instanceDefaultEnvironmentId: resolvedSettings.defaultEnvironmentId ?? null,
      localDefaultEnvironmentId: localEnvironment.id,
      managedSandboxOnly,
      managedSandboxEnvironmentId: managedSandboxEnvironment?.id ?? null,
    }));
  } catch (error) {
    if (error instanceof ManagedSandboxUnavailableError) {
      return null;
    }
    throw error;
  }
  return environmentId === localEnvironment.id
    ? localEnvironment
    : envsSvc.getById(environmentId);
}

export async function resolveEffectiveStorageProjectId(
  reader: DbReader,
  input: {
    companyId: string;
    projectId: string | null | undefined;
    inheritedProjectWorkspaceId?: string | null;
  },
): Promise<string | null> {
  if (input.inheritedProjectWorkspaceId) {
    const [source] = await reader
      .select({ projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces)
      .where(
        and(
          eq(projectWorkspaces.id, input.inheritedProjectWorkspaceId),
          eq(projectWorkspaces.companyId, input.companyId),
        ),
      )
      .limit(1);
    if (source?.projectId) {
      return source.projectId;
    }
  }
  return input.projectId ?? null;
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
  const db = reader as unknown as Db;
  const [providers, [assignee], [project]] = await Promise.all([
    listProjectWorkspaceProviders(db, input.companyId),
    reader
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
      .limit(1),
    reader
      .select({
        id: projects.id,
        companyId: projects.companyId,
        executionWorkspacePolicy: projects.executionWorkspacePolicy,
        hasWorkspace: projectHasConfiguredWorkspaceSql(
          reader as unknown as Pick<Db, "select">,
          input.companyId,
          projects.id,
        ),
      })
      .from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
      .limit(1),
  ]);
  if (providers.length === 0 || !assignee || isControllerOnlyAgent(assignee) || !project?.hasWorkspace) {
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

  const policy = parseProjectExecutionWorkspacePolicy(project.executionWorkspacePolicy);
  const check = evaluateProjectStorageEnvironment({
    storageProviderPluginId: policy?.storageProviderPluginId ?? null,
    providers,
    environment,
    adapterType: assignee.adapterType,
    guidance:
      input.guidance ??
      "Use an agent in a compatible environment, choose a project for this environment, or omit projectId if the task does not need a project repository workspace.",
  });
  return check.compatible
    ? { compatible: true }
    : { compatible: false, code: "project_environment_incompatible", error: check.error };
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
      executionRunId?: string | null;
      executionPolicy?: unknown;
      executionWorkspaceSettings?: unknown;
    };
    previousProjectId?: string | null;
    explicitWorkspaceFieldsChanged?: boolean;
    assigneeWillChange?: boolean;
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

  let target = input.target;
  if (
    !input.explicitWorkspaceFieldsChanged &&
    input.previousProjectId !== undefined &&
    target.projectId !== input.previousProjectId
  ) {
    const stale = await isProjectDerivedWorkspaceBindingStale(reader, {
      companyId: input.companyId,
      task: target,
      previousProjectId: input.previousProjectId,
    });
    if (stale) {
      const keptByActiveHolder =
        !input.assigneeWillChange &&
        (await hasActiveTaskWorkspaceRunHolder(reader, {
          companyId: input.companyId,
          issueId: target.id,
          executionRunId: target.executionRunId,
        }));
      const pendingRecovery =
        !keptByActiveHolder &&
        (await executionWorkspaceService(reader as unknown as Db).hasPendingTaskWorkspaceRecovery(
          { companyId: input.companyId, issueId: target.id },
          reader as DbTransaction,
        ));
      if (!keptByActiveHolder && !pendingRecovery) {
        target = {
          ...target,
          projectWorkspaceId: null,
          workspaceSelection: null,
        };
      }
    }
  }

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
    pendingSelection !== undefined
      ? (pendingSelection.kind === "existing" ? pendingSelection.workspaceId : null)
      : (target.executionWorkspaceId ??
        (activeSelection?.kind === "existing" ? activeSelection.workspaceId : null));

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
        const pluginCheck = evaluateProjectStorageEnvironment({
          storageProviderPluginId: bindingPluginId ?? workspaceProjectPolicy?.storageProviderPluginId ?? null,
          providers,
          environment,
          adapterType: assignee.adapterType,
          guidance: "Use an agent in a compatible environment, or delegate follow-up work with create_task.",
        });
        if (!pluginCheck.compatible) {
          throw pluginCheck.error;
        }
      }

      const ownerDecision = evaluateRetainedPluginTaskWorkspaceOwnership({
        workspace,
        agentId: assignee.id,
        adapterType: assignee.adapterType,
        environment,
        allowDetachOnReassignment: true,
        canReplaceTaskDirectory:
          !target.projectId && !target.projectWorkspaceId && !activeSelection,
        issueId: target.id,
        issueExecutionWorkspaceId: target.executionWorkspaceId,
      });
      if (ownerDecision === "mismatch") {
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

  const configuredSourceId =
    activeSelection?.kind === "configured_source"
      ? activeSelection.projectWorkspaceId
      : target.projectWorkspaceId;
  const sourceProjectId = await resolveEffectiveStorageProjectId(reader, {
    companyId: input.companyId,
    projectId: target.projectId,
    inheritedProjectWorkspaceId: configuredSourceId,
  });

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
