import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { forbidden, unprocessable } from "../errors.js";
import { resolveDefaultAgentWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";
import { isCloudManagedInstance } from "./cloud-instance.js";

/**
 * Managed-sandbox-only floor.
 *
 * An instance that runs every agent inside the managed sandbox must not start a
 * configured command, or use a configured folder, on its own host. Two things
 * put an instance in that mode: the operator enabled `enableManagedSandboxOnly`,
 * or this is a Cloud managed instance. Cloud managed instances run workspace
 * commands in the managed sandbox.
 *
 * `managedSandboxRequired` is the one definition of that restriction. Routes,
 * environment selection, the run-time allowlist and the places that start host
 * processes all use it, so they cannot disagree.
 */

export const MANAGED_SANDBOX_HOST_FOLDER_MESSAGE =
  "This instance runs agents only in the platform-managed environment; local folders are not configurable.";

export const MANAGED_SANDBOX_HOST_COMMAND_MESSAGE =
  "This instance runs workspace commands only inside the platform-managed sandbox; host workspace commands are unavailable.";

export const MANAGED_SANDBOX_HOST_COMMAND_CODE = "managed_sandbox_host_command_unavailable";

type ManagedSandboxExperimental = { enableManagedSandboxOnly?: boolean } | null | undefined;

export interface ManagedSandboxFloorSettings {
  getExperimental: () => Promise<{ enableManagedSandboxOnly?: boolean }>;
}

export function managedSandboxRequired(experimental: ManagedSandboxExperimental): boolean {
  return isCloudManagedInstance() || experimental?.enableManagedSandboxOnly === true;
}

/** Reads settings only when the instance kind does not already decide. */
export async function managedSandboxFloorActive(
  instanceSettings: ManagedSandboxFloorSettings,
): Promise<boolean> {
  return managedSandboxRequired(null) || managedSandboxRequired(await instanceSettings.getExperimental());
}

let processSettings: ManagedSandboxFloorSettings | null = null;

/** Whether this server process may start configured commands on its own host. */
export async function hostCommandsRestricted(): Promise<boolean> {
  return processSettings ? managedSandboxFloorActive(processSettings) : managedSandboxRequired(null);
}

// Adapter packages ask the same question through the shared policy module.
setHostProcessRestriction(hostCommandsRestricted);

/** Called once at startup, before anything that can start a process. */
export async function installManagedSandboxFloor(db: Db): Promise<void> {
  const { instanceSettingsService } = await import("./instance-settings.js");
  setManagedSandboxFloorSettings(instanceSettingsService(db));
}

/** Returns a function that restores the previous settings source. */
export function setManagedSandboxFloorSettings(next: ManagedSandboxFloorSettings | null): () => void {
  const previous = processSettings;
  processSettings = next;
  return () => { processSettings = previous; };
}

export function hostWorkspaceCommandUnavailable() {
  return forbidden(MANAGED_SANDBOX_HOST_COMMAND_MESSAGE, { code: MANAGED_SANDBOX_HOST_COMMAND_CODE });
}

const HOST_FOLDER_KEYS = ["cwd", "providerRef"] as const;

/**
 * Refuse a workspace write that would point Core at a host folder.
 * Clearing a stale path (`null`) still passes.
 */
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

/**
 * Workspace runtime-control actions that start a configured command on the
 * host. `stop` only tears processes down, so it stays available for recovery.
 */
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

/** Instance folders that hold one subfolder per company. */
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
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(folder);
    missing.unshift(path.basename(current));
    current = parent;
  }
}

/**
 * The folder a run may read on the host. Outside managed-sandbox mode the
 * configured folder is returned unchanged. In that mode only a folder Paperclip
 * made for this company's projects and tasks, or for this agent, is kept; any other
 * configured folder is ignored and the caller uses its own managed folder.
 * Links are resolved first, so a link inside a managed folder cannot lead out.
 */
export async function permittedHostFolder(
  folder: string | null,
  owner: { companyId: string; agentId?: string | null },
): Promise<string | null> {
  if (!folder || !(await hostCommandsRestricted())) return folder;
  const actual = await canonicalFolder(folder).catch(() => null);
  if (!actual) return null;
  const contains = async (root: string) => {
    const relative = path.relative(await canonicalFolder(root), actual);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : null;
  };
  if (owner.agentId && await contains(resolveDefaultAgentWorkspaceDir(owner.agentId)) !== null) return folder;
  for (const kind of MANAGED_COMPANY_FOLDERS) {
    // The company's own root holds other projects and tasks, so it is never a workspace.
    if (await contains(path.join(resolvePaperclipInstanceRoot(), kind, owner.companyId))) return folder;
  }
  return null;
}

/**
 * HTTP(S), SSH, or the `user@host:path` form; not a local path or `file:` URL.
 * A leading `-` is rejected (the `(?!-)`): a value like `-x@host:path` otherwise
 * matches the scp-like form and could be read as a Git option by a caller that
 * passes it without an option terminator.
 */
const NETWORK_REPOSITORY_URL = /^(?!-)(?:(?:https?|ssh):\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!:))/i;

/** A repository on this host's disk is a host folder too, so it follows the same rule. */
export async function assertRepositorySourceAllowed(repoUrl: string): Promise<void> {
  if (NETWORK_REPOSITORY_URL.test(repoUrl) || !(await hostCommandsRestricted())) return;
  throw new Error("This instance prepares repositories only from a network URL");
}
