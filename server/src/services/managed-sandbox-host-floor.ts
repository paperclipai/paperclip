import { forbidden, unprocessable } from "../errors.js";
import { isCloudManagedInstance } from "./cloud-instance.js";

/**
 * Managed-sandbox-only floor for workspace routes.
 *
 * When this instance runs every agent inside the platform-managed sandbox —
 * either because the operator enabled `enableManagedSandboxOnly`, or because
 * this is a Paperclip Cloud managed instance — Core must never use a
 * user-controlled folder or start a user-controlled command on its own host.
 * The execution-policy allowlist already fails an agent run that resolves to a
 * `local` environment (see `execution-allowlist.ts`), but the workspace
 * runtime-command and workspace-write routes reach the host directly, without
 * going through that run-time allowlist. This module is the one shared point
 * those routes call so every host-folder and host-command path is floored the
 * same way, whichever route asked.
 *
 * `cwd: null`/absent still passes: clearing a stale path, or a payload that
 * carries no path, is exactly what an instance that just turned the policy on
 * needs to do. The settings read only happens when the floor could apply.
 */

export const MANAGED_SANDBOX_HOST_FOLDER_MESSAGE =
  "This instance runs agents only in the platform-managed environment; local folders are not configurable.";

export const MANAGED_SANDBOX_HOST_COMMAND_MESSAGE =
  "This instance runs workspace commands only inside the platform-managed sandbox; host workspace commands are unavailable.";

export interface ManagedSandboxFloorSettings {
  getExperimental: () => Promise<{ enableManagedSandboxOnly?: boolean }>;
}

/**
 * True when Core must keep user-controlled workspace folders and commands off
 * its own host: a Cloud managed instance, or any instance with the
 * managed-sandbox-only policy on.
 */
export async function managedSandboxFloorActive(
  instanceSettings: ManagedSandboxFloorSettings,
): Promise<boolean> {
  if (isCloudManagedInstance()) return true;
  return (await instanceSettings.getExperimental()).enableManagedSandboxOnly === true;
}

/**
 * Refuse a workspace write that would point Core at a host folder while the
 * managed-sandbox floor is active. Mirrors the project-workspace route's own
 * `cwd` floor so every workspace-write route refuses rather than storing a
 * path the managed runtime can never honor.
 */
export async function assertManagedSandboxAllowsHostWorkspaceFolder(
  instanceSettings: ManagedSandboxFloorSettings,
  workspacePatch: unknown,
): Promise<void> {
  if (typeof workspacePatch !== "object" || workspacePatch === null || Array.isArray(workspacePatch)) return;
  const patch = workspacePatch as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(patch, "cwd")) return;
  if (patch.cwd === null || patch.cwd === undefined) return;
  if (!(await managedSandboxFloorActive(instanceSettings))) return;
  throw unprocessable(MANAGED_SANDBOX_HOST_FOLDER_MESSAGE);
}

/**
 * Workspace runtime-control actions that start a user-controlled command on the
 * host: a job run, a service start/restart, and a repair reseed. `stop` only
 * tears processes down, so it is left available for recovery.
 */
export function workspaceRuntimeActionStartsHostCommand(action: string): boolean {
  return action === "run" || action === "start" || action === "restart" || action === "repair";
}

/**
 * Refuse a workspace runtime-control action that would start a user-controlled
 * command on Core's own host while the managed-sandbox floor is active.
 * Legitimate sandbox and remote workspaces run their commands through the
 * agent runtime, not these host routes, so flooring the host routes leaves
 * them untouched.
 */
export async function assertManagedSandboxAllowsHostWorkspaceCommand(
  instanceSettings: ManagedSandboxFloorSettings,
  action: string,
): Promise<void> {
  if (!workspaceRuntimeActionStartsHostCommand(action)) return;
  if (!(await managedSandboxFloorActive(instanceSettings))) return;
  throw forbidden(MANAGED_SANDBOX_HOST_COMMAND_MESSAGE, { code: "managed_sandbox_host_command_unavailable" });
}
