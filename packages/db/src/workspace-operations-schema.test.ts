import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { executionWorkspaceSnapshots } from "./schema/execution_workspace_snapshots.js";
import { executionWorkspaces } from "./schema/execution_workspaces.js";
import { workspaceOperations } from "./schema/workspace_operations.js";

describe("workspace operations and execution workspace scan indexes", () => {
  it("indexes active or uncertain workspace_operations concurrently by id", () => {
    const index = getTableConfig(workspaceOperations).indexes.find(
      (candidate) => candidate.config.name === "workspace_operations_active_or_uncertain_id_idx",
    );

    expect(index?.config.unique).toBe(false);
    expect(index?.config.concurrently).toBe(true);
    expect(index?.config.columns.map((column) => (column as { name: string }).name)).toEqual(["id"]);
    expect(index?.config.where).toBeDefined();
  });

  it("indexes dirty, pending git-cache-expiration, and remote-lease execution_workspaces concurrently", () => {
    const indexes = getTableConfig(executionWorkspaces).indexes;

    const remoteDirty = indexes.find((candidate) => candidate.config.name === "execution_workspaces_remote_dirty_id_idx");
    expect(remoteDirty?.config.unique).toBe(false);
    expect(remoteDirty?.config.concurrently).toBe(true);
    expect(remoteDirty?.config.columns.map((column) => (column as { name: string }).name)).toEqual(["id"]);
    expect(remoteDirty?.config.where).toBeDefined();

    const gitCachePending = indexes.find(
      (candidate) => candidate.config.name === "execution_workspaces_git_cache_expiration_pending_id_idx",
    );
    expect(gitCachePending?.config.unique).toBe(false);
    expect(gitCachePending?.config.concurrently).toBe(true);
    expect(gitCachePending?.config.columns.map((column) => (column as { name: string }).name)).toEqual(["id"]);
    expect(gitCachePending?.config.where).toBeDefined();

    const remoteLease = indexes.find(
      (candidate) => candidate.config.name === "execution_workspaces_company_remote_lease_idx",
    );
    expect(remoteLease?.config.unique).toBe(false);
    expect(remoteLease?.config.concurrently).toBe(true);
    expect(remoteLease?.config.columns).toHaveLength(2);
    expect(remoteLease?.config.where).toBeDefined();
  });

  it("indexes pending unpublished execution_workspace_snapshots concurrently by id", () => {
    const index = getTableConfig(executionWorkspaceSnapshots).indexes.find(
      (candidate) => candidate.config.name === "execution_workspace_snapshots_pending_unpublished_id_idx",
    );

    expect(index?.config.unique).toBe(false);
    expect(index?.config.concurrently).toBe(true);
    expect(index?.config.columns.map((column) => (column as { name: string }).name)).toEqual(["id"]);
    expect(index?.config.where).toBeDefined();
  });
});
