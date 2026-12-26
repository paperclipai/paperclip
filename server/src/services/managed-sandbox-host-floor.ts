import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { setAgentCompanyLookup } from "@paperclipai/adapter-utils/server-git";
import { isNetworkAddress } from "@paperclipai/adapter-utils/repository-settings";
import { forbidden, unprocessable } from "../errors.js";
import { resolveDefaultAgentWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";
import { COMPACT_SEED_DIRECTORY, isCompactSeedKey } from "./git-workspace-paths.js";
import { isCloudManagedInstance } from "./cloud-instance.js";

export const MANAGED_SANDBOX_HOST_FOLDER_MESSAGE =
  "This instance runs agents only in the platform-managed environment; local folders are not configurable.";

export const MANAGED_SANDBOX_HOST_COMMAND_MESSAGE =
  "This instance runs workspace commands only inside the platform-managed sandbox; host workspace commands are unavailable.";

export const MANAGED_SANDBOX_HOST_COMMAND_CODE = "managed_sandbox_host_command_unavailable";

export const DOT_WORKSPACE_UNSUPPORTED_MESSAGE =
  "Managed Dot runners do not expose workspace access. Turn off workspace access before assigning work.";

type ManagedSandboxExperimental = { enableManagedSandboxOnly?: boolean } | null | undefined;

export interface ManagedSandboxFloorSettings {
  getExperimental: () => Promise<{ enableManagedSandboxOnly?: boolean }>;
}

export interface DotWorkspaceTargetSettings extends ManagedSandboxFloorSettings {
  get: () => Promise<{ defaultEnvironmentId?: string | null }>;
  getGeneral: () => Promise<{ executionMode?: string | null }>;
}

export async function isDotWorkspaceAccessUnsupportedForTarget(deps: {
  instanceSettings: DotWorkspaceTargetSettings;
  environments: { getById: (id: string) => Promise<{ driver: string } | null> };
  defaultEnvironmentId?: string | null;
}): Promise<boolean> {
  if (await managedSandboxFloorActive(deps.instanceSettings)) return true;
  const general = await deps.instanceSettings.getGeneral();
  if (general?.executionMode === "kubernetes") return true;
  const effectiveEnvironmentId =
    deps.defaultEnvironmentId
    ?? (await deps.instanceSettings.get())?.defaultEnvironmentId
    ?? null;
  if (!effectiveEnvironmentId) return false;
  const environment = await deps.environments.getById(effectiveEnvironmentId);
  return Boolean(environment && environment.driver !== "local");
}

export async function assertDotWorkspaceAccessAllowed(deps: {
  adapterType: string;
  adapterConfig: Record<string, unknown>;
  instanceSettings: DotWorkspaceTargetSettings;
  environments: { getById: (id: string) => Promise<{ driver: string } | null> };
  defaultEnvironmentId?: string | null;
}): Promise<void> {
  if (deps.adapterType !== "paperclip_runner" || deps.adapterConfig.provider !== "openai_dot") return;
  if (deps.adapterConfig.dotWorkspaceAccess !== true) return;
  if (await isDotWorkspaceAccessUnsupportedForTarget(deps)) {
    throw unprocessable(DOT_WORKSPACE_UNSUPPORTED_MESSAGE, { code: "dot_workspace" });
  }
}

export function managedSandboxRequired(experimental: ManagedSandboxExperimental): boolean {
  return isCloudManagedInstance() || experimental?.enableManagedSandboxOnly === true;
}

export async function managedSandboxFloorActive(
  instanceSettings: ManagedSandboxFloorSettings,
): Promise<boolean> {
  return managedSandboxRequired(null) || managedSandboxRequired(await instanceSettings.getExperimental());
}

export async function managedSandboxFloorActiveForAdapter(
  instanceSettings: ManagedSandboxFloorSettings,
  opts: { needsNoManagedSandbox: boolean; startsNoHostProcess: boolean },
): Promise<boolean> {
  if (opts.needsNoManagedSandbox) return false;
  if (opts.startsNoHostProcess) return (await instanceSettings.getExperimental()).enableManagedSandboxOnly === true;
  return managedSandboxFloorActive(instanceSettings);
}

let processSettings: ManagedSandboxFloorSettings | null = null;

export async function hostCommandsRestricted(): Promise<boolean> {
  return processSettings ? managedSandboxFloorActive(processSettings) : managedSandboxRequired(null);
}

setHostProcessRestriction(hostCommandsRestricted);

export function agentCompanyLookup(db: Db): (agentId: string) => Promise<string | null> {
  const known = new Map<string, string>();
  return async (agentId) => {
    if (!/^[0-9a-f-]{36}$/i.test(agentId)) return null;
    if (!known.has(agentId)) {
      const [agent] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId));
      if (agent) known.set(agentId, agent.companyId);
    }
    return known.get(agentId) ?? null;
  };
}

export async function installManagedSandboxFloor(db: Db): Promise<void> {
  const { instanceSettingsService } = await import("./instance-settings.js");
  setManagedSandboxFloorSettings(instanceSettingsService(db));
  setAgentCompanyLookup(agentCompanyLookup(db));
}

export function setManagedSandboxFloorSettings(next: ManagedSandboxFloorSettings | null): () => void {
  const previous = processSettings;
  processSettings = next;
  return () => { processSettings = previous; };
}

export function hostWorkspaceCommandUnavailable() {
  return forbidden(MANAGED_SANDBOX_HOST_COMMAND_MESSAGE, { code: MANAGED_SANDBOX_HOST_COMMAND_CODE });
}

const HOST_FOLDER_KEYS = ["cwd", "providerRef"] as const;

export async function assertManagedSandboxAllowsHostWorkspaceFolder(
  instanceSettings: ManagedSandboxFloorSettings,
  workspacePatch: unknown,
): Promise<void> {
  if (typeof workspacePatch !== "object" || workspacePatch === null || Array.isArray(workspacePatch)) return;
  const patch = workspacePatch as Record<string, unknown>;
  if (!HOST_FOLDER_KEYS.some((key) => patch[key] !== null && patch[key] !== undefined)) return;
  if (!(await managedSandboxFloorActive(instanceSettings))) return;
  throw unprocessable(MANAGED_SANDBOX_HOST_FOLDER_MESSAGE);
}

export function workspaceRuntimeActionStartsHostCommand(action: string): boolean {
  return action === "run" || action === "start" || action === "restart" || action === "repair";
}

export async function assertManagedSandboxAllowsHostWorkspaceCommand(
  instanceSettings: ManagedSandboxFloorSettings,
  action: string,
): Promise<void> {
  if (!workspaceRuntimeActionStartsHostCommand(action)) return;
  if (!(await managedSandboxFloorActive(instanceSettings))) return;
  throw hostWorkspaceCommandUnavailable();
}

const MANAGED_COMPANY_FOLDERS = [
  "projects", "isolated-workspaces", "isolated-workspace-attempts", "isolated-repository-sources",
] as const;

async function canonicalFolder(folder: string): Promise<string> {
  let current = path.resolve(folder);
  const missing: string[] = [];
  for (;;) {
    const real = await fs.realpath(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (real) return path.join(real, ...missing);
    const link = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (link) throw new Error("unresolvable path component (dangling symlink)");
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(folder);
    missing.unshift(path.basename(current));
    current = parent;
  }
}

export async function canonicalRelativeWithin(candidate: string, root: string): Promise<string | null> {
  if (!path.isAbsolute(candidate)) return null;
  const actual = await canonicalFolder(candidate).catch(() => null);
  const canonicalRoot = await canonicalFolder(root).catch(() => null);
  if (actual === null || canonicalRoot === null) return null;
  const relative = path.relative(canonicalRoot, actual);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : null;
}

async function compactSeedTask(folder: string, companyId: string): Promise<string | null> {
  const relative = await canonicalRelativeWithin(folder, resolvePaperclipInstanceRoot());
  if (!relative) return null;
  const [kind, company, issue, key, workspace] = relative.split(path.sep);
  return kind === COMPACT_SEED_DIRECTORY && company === companyId && issue && key
    && isCompactSeedKey(key) && workspace === "workspace" ? issue : null;
}

export async function permittedHostFolder(
  folder: string | null,
  owner: { companyId: string; agentId?: string | null },
): Promise<string | null> {
  if (!folder || !(await hostCommandsRestricted())) return folder;
  if (owner.agentId && await canonicalRelativeWithin(folder, resolveDefaultAgentWorkspaceDir(owner.agentId)) !== null) return folder;
  for (const kind of MANAGED_COMPANY_FOLDERS) {
    if (await canonicalRelativeWithin(folder, path.join(resolvePaperclipInstanceRoot(), kind, owner.companyId))) return folder;
  }
  return await compactSeedTask(folder, owner.companyId) ? folder : null;
}

export async function isHostedTaskFolder(
  folder: string | null,
  task: { companyId: string; issueId: string },
): Promise<boolean> {
  if (!folder || !(await hostCommandsRestricted())) return false;
  for (const kind of ["isolated-workspaces", "isolated-workspace-attempts"]) {
    if (await canonicalRelativeWithin(folder, path.join(resolvePaperclipInstanceRoot(), kind, task.companyId, task.issueId)) !== null) return true;
  }
  return (await compactSeedTask(folder, task.companyId)) === task.issueId;
}

export async function permittedWorkingFolderConfig(
  config: Record<string, unknown>,
  owner: { companyId: string; agentId?: string | null },
): Promise<Record<string, unknown>> {
  const saved = config.cwd;
  if (saved === undefined || saved === null || saved === "" || !(await hostCommandsRestricted())) return config;
  const folder = typeof saved === "string" && path.isAbsolute(saved.trim()) ? path.resolve(saved.trim()) : null;
  const permitted = await permittedHostFolder(folder, owner);
  if (permitted === saved) return config;
  const { cwd: _refused, ...rest } = config;
  return permitted ? { ...rest, cwd: permitted } : rest;
}

export async function repositorySourceAllowed(repoUrl: string): Promise<boolean> {
  return isNetworkAddress(repoUrl) || !(await hostCommandsRestricted());
}

export async function assertRepositorySourceAllowed(repoUrl: string): Promise<void> {
  if (await repositorySourceAllowed(repoUrl)) return;
  throw new Error("This instance prepares repositories only from a network URL");
}
