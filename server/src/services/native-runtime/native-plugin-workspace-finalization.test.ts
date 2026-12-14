import { describe, it, expect, vi } from "vitest";
import { inspectPluginWorkspaceForFinalization, PluginWorkspaceFinalizationError } from "./native-plugin-workspace-finalization.js";
import { finalizePluginWorkspace } from "../plugin-workspaces.js";
vi.mock("../plugin-workspaces.js", () => ({ finalizePluginWorkspace: vi.fn() }));
const db = {} as Parameters<typeof inspectPluginWorkspaceForFinalization>[0];
const workspace = { id: "workspace", providerType: "plugin", strategyType: "git_worktree", branchName: "task", metadata: null } as Parameters<typeof inspectPluginWorkspaceForFinalization>[2];
describe("provider run completion", () => {
  it("passes original run ownership and accepts retained unpublished work", async () => {
    vi.mocked(finalizePluginWorkspace).mockResolvedValue({kind:"finalized",headSha:"a".repeat(40),branchName:"task"});
    expect(await inspectPluginWorkspaceForFinalization(db,undefined,workspace,"agent","run"))
      .toMatchObject({providerType:"plugin",inspection:{kind:"finalized"}});
    expect(finalizePluginWorkspace).toHaveBeenLastCalledWith(db,undefined,workspace,{agentId:"agent",runId:"run"});
  });
  it("accepts a renamed branch on a non-pinned plugin git worktree", async () => {
    vi.mocked(finalizePluginWorkspace).mockResolvedValue({kind:"finalized",headSha:"a".repeat(40),branchName:"fix/routine-run-menu-outside-dialog"});
    expect(await inspectPluginWorkspaceForFinalization(db,undefined,workspace,"agent","run"))
      .toMatchObject({providerType:"plugin",inspection:{kind:"finalized",branchName:"fix/routine-run-menu-outside-dialog"}});
  });
  it("fails closed on detached HEAD, pinned branch mismatch, and durability failure", async () => {
    vi.mocked(finalizePluginWorkspace).mockResolvedValue({kind:"finalized",headSha:"a".repeat(40),branchName:null});
    await expect(inspectPluginWorkspaceForFinalization(db,undefined,workspace,"agent","run")).rejects.toSatisfy((error: unknown) =>
      error instanceof PluginWorkspaceFinalizationError
      && error.code === "plugin_workspace_branch_mismatch"
      && error.details.expectedBranchName === "task"
      && error.details.actualBranchName === null
      && error.details.pinnedBranch === false);
    const pinnedWorkspace = { ...workspace, metadata: { workspaceProviderBranchMode: "existing" } };
    vi.mocked(finalizePluginWorkspace).mockResolvedValue({kind:"finalized",headSha:"a".repeat(40),branchName:"wrong"});
    await expect(inspectPluginWorkspaceForFinalization(db,undefined,pinnedWorkspace,"agent","run")).rejects.toSatisfy((error: unknown) =>
      error instanceof PluginWorkspaceFinalizationError
      && error.code === "plugin_workspace_branch_mismatch"
      && error.details.expectedBranchName === "task"
      && error.details.actualBranchName === "wrong"
      && error.details.pinnedBranch === true);
    vi.mocked(finalizePluginWorkspace).mockRejectedValue(new Error("sync incomplete"));
    await expect(inspectPluginWorkspaceForFinalization(db,undefined,workspace,"agent","run")).rejects.toThrow("sync incomplete");
  });
});
