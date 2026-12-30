import type { Db, executionWorkspaces } from "@paperclipai/db";
import { finalizePluginWorkspace, type WorkspaceWorkers } from "../plugin-workspaces.js";

export type PluginWorkspaceFinalizationFailureCode =
  | "plugin_workspace_branch_mismatch"
  | "plugin_workspace_owner_mismatch";

export class PluginWorkspaceFinalizationError extends Error {
  readonly code: PluginWorkspaceFinalizationFailureCode;
  readonly details: Record<string, unknown>;

  constructor(code: PluginWorkspaceFinalizationFailureCode, details: Record<string, unknown>) {
    super(code);
    this.name = "PluginWorkspaceFinalizationError";
    this.code = code;
    this.details = details;
  }
}

export function isPluginWorkspaceFinalizationError(error: unknown): error is PluginWorkspaceFinalizationError {
  return error instanceof PluginWorkspaceFinalizationError;
}

export function isPinnedPluginWorkspaceBranch(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.workspaceProviderBranchMode === "existing";
}

function readBranchName(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Validate retained plugin files without interpreting a provider reference as a Core path. */
export async function inspectPluginWorkspaceForFinalization(
  db: Db,
  workers: WorkspaceWorkers | undefined,
  workspace: typeof executionWorkspaces.$inferSelect,
  agentId: string,
  runId: string,
  placement?: Pick<Parameters<typeof finalizePluginWorkspace>[3], "taskLease" | "plan">,
): Promise<Record<string, unknown> | null> {
  if (workspace.providerType === "plugin") {
    const inspection = await finalizePluginWorkspace(db, workers, workspace, { agentId, runId, ...placement });
    if (workspace.strategyType === "git_worktree") {
      const expectedBranchName = readBranchName(workspace.branchName);
      const actualBranchName = readBranchName(inspection.branchName);
      const pinnedBranch = isPinnedPluginWorkspaceBranch(workspace.metadata);
      // Plugin worktree ownership is established by the provider binding,
      // generation, and Launcher's reciprocal worktree link check. Ordinary
      // branch renames/switches are allowed unless the workspace was pinned to
      // an exact existing branch; detached or missing branches still fail closed.
      if (!expectedBranchName || !actualBranchName || (pinnedBranch && actualBranchName !== expectedBranchName)) {
        throw new PluginWorkspaceFinalizationError("plugin_workspace_branch_mismatch", {
          expectedBranchName,
          actualBranchName,
          pinnedBranch,
        });
      }
    }
    return { providerType: workspace.providerType, inspection };
  }
  const owner = workspace.metadata?.runnerTaskWorkspaceOwner;
  if (workspace.providerType === "adapter_managed" && owner && typeof owner === "object" && !Array.isArray(owner)) {
    const actualAgentId = typeof (owner as Record<string, unknown>).agentId === "string"
      ? (owner as Record<string, unknown>).agentId as string
      : null;
    if (actualAgentId !== agentId) {
      throw new PluginWorkspaceFinalizationError("plugin_workspace_owner_mismatch", {
        expectedAgentId: agentId,
        actualAgentId,
      });
    }
    return { providerType: workspace.providerType, owner };
  }
  return null;
}
