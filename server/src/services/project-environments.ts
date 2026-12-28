import { managedSandboxRequired } from "./managed-sandbox-host-floor.js";
import { and, eq, notInArray } from "drizzle-orm";
import { agents, builtInManagedResources, userCompanyPreferences, type Db } from "@paperclipai/db";
import type { ProjectEnvironmentOptions } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { environmentService } from "./environments.js";
import { instanceSettingsService } from "./instance-settings.js";
import { getManagedInstanceConfig } from "./managed-config.js";
import { selectManagedExecutionEnvironment } from "./managed-plugin-environments.js";
import { parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import { listProjectWorkspaceProviders, projectStorageForEnvironment } from "./project-workspace-provider.js";

import type { AuthorizationActor } from "./authorization.js";

export interface ProjectCreationEnvironment {
  userId?: string | null;
  agentId?: string | null;
  actor?: AuthorizationActor;
  environmentId?: string;
  expectedStorageProviderPluginId?: string | null;
}

export async function projectEnvironmentOptionsWithProviders(
  db: Db,
  companyId: string,
  actor: ProjectCreationEnvironment = {},
): Promise<{
  options: ProjectEnvironmentOptions;
  providers: Awaited<ReturnType<typeof listProjectWorkspaceProviders>>;
}> {
  const svc = environmentService(db);
  const actorPreferredEnvironmentPromise = actor.agentId
    ? db
      .select({ environmentId: agents.defaultEnvironmentId })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, actor.agentId)))
      .then((rows) => rows[0]?.environmentId ?? null)
    : actor.userId
      ? db
        .select({ environmentId: agents.defaultEnvironmentId })
        .from(agents)
        .innerJoin(userCompanyPreferences, and(
          eq(userCompanyPreferences.primaryAgentId, agents.id),
          eq(userCompanyPreferences.companyId, companyId),
          eq(userCompanyPreferences.userId, actor.userId),
        ))
        .where(and(eq(agents.companyId, companyId), notInArray(agents.status, ["terminated", "pending_approval"])))
        .then((rows) => rows[0]?.environmentId ?? null)
      : Promise.resolve(null);
  const [settings, environments, providers, bindings, actorPreferredEnvironmentId] = await Promise.all([
    instanceSettingsService(db).get(),
    svc.list({ status: "active" }),
    listProjectWorkspaceProviders(db, companyId),
    db.select({ environmentId: builtInManagedResources.resourceId, companyId: builtInManagedResources.companyId })
      .from(builtInManagedResources).where(eq(builtInManagedResources.resourceKind, "environment")),
    actorPreferredEnvironmentPromise,
  ]);
  const preferredEnvironmentId = actorPreferredEnvironmentId ?? settings.defaultEnvironmentId;
  let preferred = environments.find(environment => environment.id === preferredEnvironmentId)
    ?? (!preferredEnvironmentId ? environments.find(environment => environment.driver === "local") : undefined);
  const forcedKubernetes = settings.general.executionMode === "kubernetes";
  const managedOnly = managedSandboxRequired(settings.experimental);
  if (forcedKubernetes) {
    preferred = environments.find(environment => environment.driver === "sandbox" && environment.metadata?.managedKubernetesSandbox === true);
  } else if (managedOnly && (!preferred || preferred.driver === "local")) {
    const pluginSpecs = getManagedInstanceConfig()?.pluginEnvironments;
    const storageEligible = environments.filter(environment => projectStorageForEnvironment(environment, providers) !== null);
    preferred =
      selectManagedExecutionEnvironment(storageEligible, { companyId, bindings, pluginSpecs }) ??
      selectManagedExecutionEnvironment(environments, { companyId, bindings, pluginSpecs });
  }

  const groups: ProjectEnvironmentOptions["groups"] = [];
  for (const environment of environments) {
    const owners = bindings.filter(binding => binding.environmentId === environment.id);
    if (owners.length && !owners.some(binding => binding.companyId === companyId)) continue;
    if (forcedKubernetes && environment.id !== preferred?.id) continue;
    if (managedOnly && environment.driver === "local") continue;
    const storage = projectStorageForEnvironment(environment, providers);
    if (!storage) continue;
    let group = groups.find(value => value.storageProviderPluginId === storage.pluginId);
    if (!group) {
      group = { storageProviderPluginId: storage.pluginId,
        requiresGitAuthorization: Boolean(providers.find(provider => provider.id === storage.pluginId)?.manifestJson.capabilities.includes("projects.git-credentials")),
        environments: [] };
      groups.push(group);
    }
    group.environments.push({ id: environment.id, name: environment.name });
  }
  for (const group of groups) group.environments.sort((a, b) => a.name.localeCompare(b.name));
  groups.sort((a, b) => a.environments[0].name.localeCompare(b.environments[0].name));
  const defaultAvailable = preferred && groups.some(group => group.environments.some(environment => environment.id === preferred.id));
  const defaultEnvironmentId = defaultAvailable ? preferred!.id : groups.length === 1 ? groups[0].environments[0].id : null;
  return {
    options: {
      groups,
      defaultEnvironmentId,
      error: !defaultEnvironmentId && (preferredEnvironmentId || forcedKubernetes || managedOnly || environments.length > 0)
        ? "The default environment cannot use project workspace storage. Select an available environment or repair the default environment configuration."
        : null,
    },
    providers,
  };
}

export async function projectEnvironmentOptions(db: Db, companyId: string, actor: ProjectCreationEnvironment = {}): Promise<ProjectEnvironmentOptions> {
  return (await projectEnvironmentOptionsWithProviders(db, companyId, actor)).options;
}

export async function resolveDefaultProjectStorage(
  db: Db,
  companyId: string,
  rawPolicy: unknown,
  actor: ProjectCreationEnvironment = {},
): Promise<{
  policy: unknown;
  providers: Awaited<ReturnType<typeof listProjectWorkspaceProviders>> | null;
}> {
  const policy = parseProjectExecutionWorkspacePolicy(rawPolicy);
  if (policy?.storageProviderPluginId !== undefined && !actor.environmentId && actor.expectedStorageProviderPluginId === undefined) {
    return { policy: rawPolicy, providers: null };
  }
  const { options, providers } = await projectEnvironmentOptionsWithProviders(db, companyId, actor);
  const environmentId = actor.environmentId?.toLowerCase() ?? options.defaultEnvironmentId;
  const group = options.groups.find(value => value.environments.some(environment => environment.id === environmentId));
  if (actor.environmentId && !group) throw conflict("The selected environment is unavailable for this project. Select an available environment.", { code: "project_environment_unavailable" });
  if (!actor.environmentId && options.error) throw conflict(options.error, { code: "project_environment_unavailable" });
  const pluginId = group?.storageProviderPluginId ?? null;
  if (actor.expectedStorageProviderPluginId !== undefined && actor.expectedStorageProviderPluginId !== pluginId) {
    throw conflict("The environment's project storage changed. Review the available environments and retry.", { code: "project_environment_incompatible" });
  }
  if (policy?.storageProviderPluginId !== undefined && policy.storageProviderPluginId !== pluginId) {
    throw conflict("The selected environment cannot use the requested project workspace storage.", { code: "project_environment_incompatible" });
  }
  return {
    policy: pluginId || policy?.storageProviderPluginId !== undefined
      ? { enabled: true, ...policy, storageProviderPluginId: pluginId }
      : rawPolicy,
    providers,
  };
}

export async function withDefaultProjectStorage(db: Db, companyId: string, rawPolicy: unknown, actor: ProjectCreationEnvironment = {}) {
  return (await resolveDefaultProjectStorage(db, companyId, rawPolicy, actor)).policy;
}
