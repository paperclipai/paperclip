import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executionWorkspaces, workspaceOperations, type Db } from "@paperclipai/db";
import type { EnvironmentLease } from "@paperclipai/shared";
import * as snapshotStorageModule from "./remote-workspace-snapshot-storage.js";
import { prepareRemoteWorkspace } from "./remote-workspaces.js";
import { RemoteWorkspaceRestoreError } from "./remote-workspace-transport.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeRemoteWorkspaceInput() {
  const companyId = randomUUID();
  const workspaceId = randomUUID();
  const runId = randomUUID();
  const snapshotId = randomUUID();
  const environmentId = randomUUID();
  const leaseId = randomUUID();
  const remoteCwd = "/home/sandbox/workspace";

  const metadata = {
    remoteWorkspace: {
      schema: "paperclip.remote-workspace.v1",
      epoch: 1,
      writerRunId: runId,
      dirty: false,
      snapshotId,
      location: null,
      source: { kind: "empty" as const },
    },
  };

  const makeChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  };

  const db = {
    select: () => ({
      from: (table: unknown) => {
        if (table === workspaceOperations) return makeChain([]);
        if (table === executionWorkspaces) return makeChain([{ metadata }]);
        return makeChain([]);
      },
    }),
  } as unknown as Db;

  const workspace = {
    id: workspaceId,
    companyId,
    name: "Remote Workspace",
    providerRef: null,
    metadata,
  } as never;

  const lease = {
    id: leaseId,
    companyId,
    environmentId,
    heartbeatRunId: runId,
    provider: "daytona",
    providerLeaseId: "sandbox-lease-1",
    leasePolicy: "ephemeral",
    metadata: {},
  } as unknown as EnvironmentLease;

  const target = {
    kind: "remote" as const,
    transport: "sandbox" as const,
    environmentId,
    leaseId,
    remoteCwd,
    runner: { execute: vi.fn(), syncIn: vi.fn(), syncOut: vi.fn() },
  } as never;

  return { db, workspace, runId, lease, target, companyId, workspaceId, snapshotId };
}

describe("prepareRemoteWorkspace snapshot_download ENOSPC handling", () => {
  it("classifies local /tmp ENOSPC as non-retryable remote_workspace_host_disk_full and cleans up scratch dir", async () => {
    const input = makeRemoteWorkspaceInput();
    vi.spyOn(snapshotStorageModule, "getWorkspaceSnapshot").mockResolvedValue({
      id: input.snapshotId,
      companyId: input.companyId,
      executionWorkspaceId: input.workspaceId,
      objectKey: "snapshots/test.pcws",
      manifestDigest: "a".repeat(64),
      sha256: "b".repeat(64),
      byteSize: 1024,
      status: "uploaded",
    } as never);

    let capturedScratchDir: string | null = null;
    vi.spyOn(snapshotStorageModule, "loadWorkspaceSnapshotArchive").mockImplementation(async ({ targetPath }) => {
      capturedScratchDir = path.dirname(targetPath);
      await fs.writeFile(path.join(capturedScratchDir, "partial.tmp"), "partial-bytes");
      const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      throw enospc;
    });

    const err = await prepareRemoteWorkspace(input).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toBeInstanceOf(RemoteWorkspaceRestoreError);
    const restoreErr = err as RemoteWorkspaceRestoreError;
    expect(restoreErr.step).toBe("snapshot_download");
    expect(restoreErr.retryable).toBe(false);
    expect(restoreErr.message).toBe("remote_workspace_restore_failed: step=snapshot_download; remote_workspace_host_disk_full");
    expect(restoreErr.message).not.toContain("storage=provider_error");
    expect(capturedScratchDir).not.toBeNull();
    await expect(fs.stat(capturedScratchDir!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps transient storage download errors retryable", async () => {
    const input = makeRemoteWorkspaceInput();
    vi.spyOn(snapshotStorageModule, "getWorkspaceSnapshot").mockResolvedValue({
      id: input.snapshotId,
      companyId: input.companyId,
      executionWorkspaceId: input.workspaceId,
      objectKey: "snapshots/test.pcws",
      manifestDigest: "a".repeat(64),
      sha256: "b".repeat(64),
      byteSize: 1024,
      status: "uploaded",
    } as never);

    vi.spyOn(snapshotStorageModule, "loadWorkspaceSnapshotArchive").mockRejectedValue(
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    );

    const err = await prepareRemoteWorkspace(input).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toBeInstanceOf(RemoteWorkspaceRestoreError);
    const restoreErr = err as RemoteWorkspaceRestoreError;
    expect(restoreErr.step).toBe("snapshot_download");
    expect(restoreErr.retryable).toBe(true);
    expect(restoreErr.message).toContain("storage=transport_closed");
  });
});
