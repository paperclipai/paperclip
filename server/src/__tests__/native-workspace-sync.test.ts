import { mkdtemp, readdir, rm, mkdir, writeFile, readFile, appendFile, symlink, stat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { environmentLeases, heartbeatRuns } from "@paperclipai/db";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import {
  directorySnapshotSha256,
  serializeDirectorySnapshot,
  captureDirectorySnapshot,
  disposeDirectorySnapshot,
} from "@paperclipai/adapter-utils/workspace-restore-merge";
import * as restoreMerge from "@paperclipai/adapter-utils/workspace-restore-merge";

import {
  classifyNativeWorkspaceInbound,
  nativeWorkspaceSyncInternals,
  readNativeWorkspaceSyncReference,
  readNativeWorkspaceSyncLocalCwd,
  resumeNativeWorkspaceSync,
  prepareNativeWorkspaceSync,
  cleanupNativeWorkspaceSync,
} from "../services/native-runtime/native-workspace-sync.js";

const digest = "a".repeat(64);

function localRunner(): CommandManagedRuntimeRunner {
  return {
    execute: (input) => new Promise((resolve) => {
      const startedAt = new Date().toISOString();
      const child = spawn(input.command, input.args ?? [], {
        cwd: input.cwd,
        env: { ...process.env, ...input.env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", () => resolve({
        exitCode: 127, signal: null, timedOut: false, stdout, stderr, pid: null, startedAt,
      }));
      child.on("close", (code, signal) => resolve({
        exitCode: code ?? 0, signal, timedOut: false, stdout, stderr, pid: child.pid ?? null, startedAt,
      }));
      child.stdin.on("error", () => undefined);
      child.stdin.end(input.stdin ?? "");
    }),
  };
}

function createNativeSyncDb(input: {
  runId: string;
  companyId: string;
  leaseId: string;
}) {
  const run: Record<string, unknown> = {
    id: input.runId,
    companyId: input.companyId,
    agentId: randomUUID(),
    issueId: randomUUID(),
    nativeIssueId: null,
    runtimeMode: "native",
    driverKind: "codex_app_server",
    runnerProfileJson: {},
  };
  const lease: Record<string, unknown> = {
    metadata: {},
    companyId: input.companyId,
    heartbeatRunId: input.runId,
  };
  const rowsFor = (table: unknown) => table === environmentLeases ? [lease] : [run];
  const whereResult = (table: unknown) => {
    const rows = async () => rowsFor(table);
    return {
      then: (onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        rows().then(onFulfilled, onRejected),
      limit: rows,
      for: () => ({ limit: rows }),
    };
  };
  const select = () => ({
    from: (table: unknown) => ({
      where: () => whereResult(table),
    }),
  });
  const update = (table: unknown) => ({
    set: (value: Record<string, unknown>) => ({
      where: async () => {
        if (table === environmentLeases) lease.metadata = value.metadata;
        else run.runnerProfileJson = value.runnerProfileJson;
      },
    }),
  });
  const db = {
    select,
    transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({ select, update, execute: vi.fn() }),
  };
  return { db, run, lease };
}

describe("native workspace sync durable metadata", () => {
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    if (originalPaperclipInstanceId === undefined)
      delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
    await Promise.all(
      cleanupDirs
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it("classifies fresh, warm, replacement, and same-run recovery inputs", () => {
    expect(
      classifyNativeWorkspaceInbound({
        kind: "new_run",
        acquisition: "created",
        hasPriorStamp: false,
      }),
    ).toBe("host_current");
    expect(
      classifyNativeWorkspaceInbound({
        kind: "new_run",
        acquisition: "resumed",
        hasPriorStamp: true,
      }),
    ).toBe("adopt_remote");
    expect(
      classifyNativeWorkspaceInbound({
        kind: "new_run",
        acquisition: "resumed",
        hasPriorStamp: false,
      }),
    ).toBe("host_current");
    expect(
      classifyNativeWorkspaceInbound({
        kind: "new_run",
        acquisition: "replacement",
        hasPriorStamp: true,
      }),
    ).toBe("host_current");
    expect(
      classifyNativeWorkspaceInbound({
        kind: "existing_run",
        restartRecovery: true,
        sameProviderLease: true,
      }),
    ).toBe("adopt_remote");
    expect(
      classifyNativeWorkspaceInbound({
        kind: "existing_run",
        restartRecovery: true,
        sameProviderLease: false,
      }),
    ).toBe("durable_seed");
    expect(
      classifyNativeWorkspaceInbound({
        kind: "existing_run",
        restartRecovery: false,
        sameRunRecovery: true,
        sameProviderLease: true,
      }),
    ).toBe("adopt_remote");
    expect(() =>
      classifyNativeWorkspaceInbound({
        kind: "existing_run",
        restartRecovery: false,
        sameProviderLease: true,
      }),
    ).toThrow("native_workspace_sync_unexpected_existing_descriptor");
  });

  it("refuses a different sandbox before preparing restart workspace sync", async () => {
    const select = vi.fn();
    await expect(prepareNativeWorkspaceSync({
      db: { select } as never, runId: "run", companyId: "company", workspaceId: "workspace",
      workspaceLocalDir: "/tmp/local-workspace", lease: { id: "lease", providerLeaseId: "replacement" } as never,
      target: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", providerKey: "daytona",
        sandboxLeaseAcquisition: { outcome: "replacement", providerLeaseId: "replacement" } } as never,
      restartRecovery: { kind: "reattach_remote_runner", runId: "run", leaseOwner: "controller", controllerGeneration: 2,
        providerAttempt: 1, restartKind: "graceful", recoveryRequestId: null,
        remote: { providerLeaseId: "original", remoteCwd: "/workspace" } },
    })).rejects.toThrow(new Error("native_remote_recovery_lease_mismatch: stage=workspace_sync field=provider_lease_id"));
    expect(select).not.toHaveBeenCalled();
  });

  it.each(["openai_dot", "grok_bot", "muse"] as const)("keeps the %s controller sandbox identity without transferring files", async (provider) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "external-controller-"));
    cleanupDirs.push(home);
    process.env.PAPERCLIP_HOME = home;
    const run = {
      id: "external-run", companyId: "company", agentId: "agent", issueId: "task", nativeIssueId: "task",
      runtimeMode: "native", driverKind: provider === "grok_bot" ? "grok_bot_mcp" : provider === "muse" ? "muse_external" : "openai_dot_mcp",
      runnerProfileJson: { nativeExecutionInput: {
        schema: provider === "muse" ? "paperclip.native-execution-input.v8" : "paperclip.native-execution-input.v6",
        provider: { kind: provider, ...(provider === "muse" ? { bridgeRevision: "muse-v1" } : {}) },
        workspace: { access: "none", cwd: null },
        binding: { runId: "external-run", companyId: "company", agentId: "agent", issueId: "task" },
      } },
    };
    const write = vi.fn((update: { runnerProfileJson?: typeof run.runnerProfileJson }) => ({
      where: async () => { if (update.runnerProfileJson) run.runnerProfileJson = update.runnerProfileJson; },
    }));
    const rows = () => ({ from: () => ({ where: () => ({
      for: () => ({ limit: async () => [run] }), limit: async () => [run],
    }) }) });
    const db = { select: rows, transaction: (callback: (tx: unknown) => unknown) => callback({
      select: rows, update: () => ({ set: write }), execute: vi.fn(),
    }) };
    const execute = vi.fn();
    const lease = { id: "lease", companyId: run.companyId, issueId: run.issueId,
      heartbeatRunId: run.id, providerLeaseId: "sandbox" };
    const input = {
      db: db as never, runId: run.id, companyId: run.companyId, workspaceId: run.id,
      workspaceLocalDir: path.join(home, "workspace"), controllerOnly: true,
      lease: lease as never,
      target: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", leaseId: "lease",
        providerKey: "daytona", runner: { execute } } as never,
    };
    await expect(prepareNativeWorkspaceSync(input)).resolves.toBeNull();
    const readReference = () => readNativeWorkspaceSyncReference((run.runnerProfileJson as Record<string, unknown>).nativeWorkspaceSync);
    const reference = readReference()!;
    expect(reference).toMatchObject({
      controllerOnly: true, state: "prepared", leaseId: "lease", providerLeaseId: "sandbox", remoteCwd: "/workspace",
    });
    const recovery = { ...input, controllerOnly: false,
      restartRecovery: { kind: "reattach_remote_runner" as const, runId: run.id, leaseOwner: "controller", controllerGeneration: 2,
        providerAttempt: 1, restartKind: "graceful" as const, recoveryRequestId: null,
        remote: { providerLeaseId: "sandbox", remoteCwd: "/workspace" } } };
    await expect(prepareNativeWorkspaceSync(recovery)).resolves.toBeNull();
    await expect(prepareNativeWorkspaceSync({ ...recovery, lease: { ...lease, id: "wrong-lease" } as never }))
      .rejects.toThrow("native_remote_recovery_lease_mismatch: stage=workspace_sync field=lease");
    expect(readReference()).toEqual(reference);
    await expect(stat(input.workspaceLocalDir)).rejects.toMatchObject({ code: "ENOENT" });
    const { descriptor } = await nativeWorkspaceSyncInternals.readDescriptor({ runId: run.id, reference });
    expect(descriptor.seed).toBeNull();

    const { controllerOnly: _controllerOnly, ...previousDescriptor } = descriptor;
    const previousReference = await nativeWorkspaceSyncInternals.writeDescriptor({
      ...previousDescriptor, seed: { workspaceArchiveSha256: digest, gitArchiveSha256: null },
    });
    (run.runnerProfileJson as Record<string, unknown>).nativeWorkspaceSync = previousReference;
    await expect(prepareNativeWorkspaceSync(input)).rejects.toThrow("native_workspace_sync_unexpected_existing_descriptor");
    await expect(prepareNativeWorkspaceSync({ ...recovery, controllerOnly: true })).resolves.toBeNull();
    expect(readReference()).toEqual(previousReference);
    expect(execute).not.toHaveBeenCalled();
  });

  it("records only a managed folder as the place a new run's results return to", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "sync-folder-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    const restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "folder-run", companyId: "company",
      agentId: "agent", runnerProfileJson: {} }] }) }) }) };
    try {
      await expect(prepareNativeWorkspaceSync({
        db: db as never, runId: "folder-run", companyId: "company", workspaceId: "workspace",
        workspaceLocalDir: path.join(home, "elsewhere"), lease: { id: "lease", providerLeaseId: "sandbox" } as never,
        target: { kind: "remote", transport: "sandbox", remoteCwd: "/workspace", providerKey: "daytona",
          sandboxLeaseAcquisition: { outcome: "created", providerLeaseId: "sandbox" } } as never,
      })).rejects.toThrow("native_workspace_sync_folder_not_permitted");
    } finally { restore(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
  });

  it("reads backward-compatible references and the resource disposition", () => {
    const base = {
      schema: "paperclip.native-workspace-sync/v1",
      state: "prepared",
      descriptorSha256: digest,
      baselineSha256: digest,
      finalHostSha256: null,
      workspaceId: "workspace-1",
      leaseId: "lease-1",
      providerLeaseId: "sandbox-1",
      remoteCwd: "/workspace",
    };

    expect(readNativeWorkspaceSyncReference(base)).toEqual({
      ...base,
      resourceDisposition: null,
    });
    expect(
      readNativeWorkspaceSyncReference({
        ...base,
        resourceDisposition: "keep_running",
      }),
    ).toEqual({ ...base, resourceDisposition: "keep_running" });
    expect(
      readNativeWorkspaceSyncReference({
        ...base,
        resourceDisposition: "delete_everything",
      }),
    ).toBeNull();
  });

  it("rejects traversal before constructing a durable state path", () => {
    expect(() =>
      nativeWorkspaceSyncInternals.descriptorPath("../run", digest),
    ).toThrow("native_workspace_sync_invalid_run_id");
    expect(() =>
      nativeWorkspaceSyncInternals.descriptorPath("run-1", "../descriptor"),
    ).toThrow("native_workspace_sync_descriptor_digest_invalid");
  });

  it.each(["corrupt", "symlink", "foreign"] as const)("persists compact v2 manifests and rejects %s recovery storage", async (tamper) => {
    const paperclipHome = await mkdtemp(path.join(os.tmpdir(), "paperclip-native-manifest-"));
    cleanupDirs.push(paperclipHome);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "manifest-test";
    const workspace = path.join(paperclipHome, "workspace");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "private-filename-雪"), "baseline");
    const baseline = await captureDirectorySnapshot(workspace, { diskBacked: true });
    const initial = serializeDirectorySnapshot(baseline);
    if (initial.version !== 2) throw new Error("Expected a disk baseline");
    const scratch = initial.entries.filePath;
    const runId = "manifest-run";
    const stateDir = path.dirname(nativeWorkspaceSyncInternals.durableSeedPaths(runId).workspaceArchivePath);
    await mkdir(stateDir, { recursive: true });
    await nativeWorkspaceSyncInternals.persistSnapshotManifests(runId, { baseline, gitSnapshot: null });
    await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    const serialized = serializeDirectorySnapshot(baseline);
    if (serialized.version !== 2) throw new Error("Expected v2");
    const descriptor = {
      schema: "paperclip.native-workspace-sync/v2" as const,
      binding: { runId, companyId: "company", workspaceId: "workspace", leaseId: "lease", providerLeaseId: "sandbox", localCwd: workspace, remoteCwd: "/workspace" },
      state: "prepared" as const, baselineSha256: directorySnapshotSha256(baseline),
      baseline: serialized, gitSnapshot: null, seed: null,
      createdAt: new Date().toISOString(), finalizedAt: null, finalHostSha256: null, resourceDisposition: null,
    };
    let reference = await nativeWorkspaceSyncInternals.writeDescriptor(descriptor);
    const raw = await readFile(nativeWorkspaceSyncInternals.descriptorPath(runId, reference.descriptorSha256), "utf8");
    expect(raw.length).toBeLessThan(4096);
    expect(raw).not.toContain("private-filename");
    const recovered = await nativeWorkspaceSyncInternals.readDescriptor({ runId, reference });
    expect(recovered.baseline.entries.get("private-filename-雪")).toMatchObject({ kind: "file" });
    await disposeDirectorySnapshot(recovered.baseline);
    await expect(readNativeWorkspaceSyncLocalCwd({ runId, companyId: "company", workspaceId: "workspace", reference })).resolves.toBe(workspace);
    await expect(readNativeWorkspaceSyncLocalCwd({ runId, companyId: "other-company", workspaceId: "workspace", reference })).rejects.toThrow(/binding_mismatch/);
    await expect(readNativeWorkspaceSyncLocalCwd({ runId, companyId: "company", workspaceId: "other-workspace", reference })).rejects.toThrow(/binding_mismatch/);
    if (tamper === "corrupt") {
      await appendFile(serialized.entries.filePath, "corrupt");
    } else if (tamper === "symlink") {
      const copy = path.join(paperclipHome, "copied.sqlite");
      await writeFile(copy, await readFile(serialized.entries.filePath));
      await rm(serialized.entries.filePath);
      await symlink(copy, serialized.entries.filePath);
    } else {
      descriptor.baseline.entries.filePath = path.join(paperclipHome, "foreign.sqlite");
      reference = await nativeWorkspaceSyncInternals.writeDescriptor(descriptor);
    }
    await expect(nativeWorkspaceSyncInternals.readDescriptor({ runId, reference })).rejects.toThrow();
    await cleanupNativeWorkspaceSync(runId);
    await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([false, true])("writes one immutable descriptor when the same state is replayed (multiple repositories: %s)", async (multipleRepositories) => {
    const paperclipHome = await mkdtemp(
      path.join(os.tmpdir(), "paperclip-native-workspace-sync-"),
    );
    cleanupDirs.push(paperclipHome);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "descriptor-test";
    const baseline = {
      exclude: [".paperclip-runtime"],
      entries: new Map([
        [
          "continuity.txt",
          { kind: "file" as const, mode: 0o644, hash: digest },
        ],
      ]),
    };
    const descriptor = {
      schema: "paperclip.native-workspace-sync/v1" as const,
      binding: {
        runId: "run-idempotent",
        companyId: "company-1",
        workspaceId: "workspace-1",
        leaseId: "lease-1",
        providerLeaseId: "sandbox-1",
        localCwd: path.join(paperclipHome, "workspace"),
        remoteCwd: "/workspace",
      },
      state: "prepared" as const,
      baselineSha256: directorySnapshotSha256(baseline),
      baseline: serializeDirectorySnapshot(baseline),
      gitSnapshot: multipleRepositories ? {
        headCommit: "a".repeat(40), branchName: "main", overlayPaths: [], deletedPaths: [], ignoredPaths: [],
        repositories: [{ path: ".paperclip-repositories/backend", snapshot: {
          headCommit: "b".repeat(40), branchName: "backend-work", overlayPaths: ["dirty.txt"], deletedPaths: [], ignoredPaths: ["secret.txt"],
        } }],
      } : null,
      seed: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      finalizedAt: null,
      finalHostSha256: null,
      resourceDisposition: "keep_running" as const,
    };

    const first =
      await nativeWorkspaceSyncInternals.writeDescriptor(descriptor);
    const second =
      await nativeWorkspaceSyncInternals.writeDescriptor(descriptor);

    expect(second).toEqual(first);
    const files = await readdir(
      path.dirname(
        nativeWorkspaceSyncInternals.descriptorPath(
          descriptor.binding.runId,
          first.descriptorSha256,
        ),
      ),
    );
    expect(files.filter((file) => file.endsWith(".json"))).toEqual([
      `descriptor.${first.descriptorSha256}.json`,
    ]);
    await expect(
      nativeWorkspaceSyncInternals.readDescriptor({
        runId: descriptor.binding.runId,
        reference: first,
      }),
    ).resolves.toMatchObject({ descriptor });
  });

  it("repairs finalized remote and lease stamps after an interrupted commit", async () => {
    const paperclipHome = await mkdtemp(
      path.join(os.tmpdir(), "paperclip-native-workspace-sync-repair-"),
    );
    cleanupDirs.push(paperclipHome);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "descriptor-repair-test";
    const baseline = {
      exclude: [".paperclip-runtime"],
      entries: new Map([
        [
          "continuity.txt",
          { kind: "file" as const, mode: 0o644, hash: digest },
        ],
      ]),
    };
    const finalHostSha256 = "b".repeat(64);
    const descriptor = {
      schema: "paperclip.native-workspace-sync/v1" as const,
      binding: {
        runId: "run-finalized-repair",
        companyId: "company-1",
        workspaceId: "workspace-1",
        leaseId: "lease-1",
        providerLeaseId: "sandbox-1",
        localCwd: path.join(paperclipHome, "workspace"),
        remoteCwd: "/workspace",
      },
      state: "finalized" as const,
      baselineSha256: directorySnapshotSha256(baseline),
      baseline: serializeDirectorySnapshot(baseline),
      gitSnapshot: null,
      seed: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      finalizedAt: "2026-01-01T00:01:00.000Z",
      finalHostSha256,
      resourceDisposition: "keep_running" as const,
    };
    const reference =
      await nativeWorkspaceSyncInternals.writeDescriptor(descriptor);
    const rows = (values: unknown[]) => {
      const query = {
        from: () => query,
        where: () => query,
        for: () => query,
        limit: () => query,
        then: <TResult1 = unknown, TResult2 = never>(
          onfulfilled?:
            ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?:
            ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) => Promise.resolve(values).then(onfulfilled, onrejected),
      };
      return query;
    };
    let persistedLeaseMetadata: Record<string, unknown> | null = null;
    const db = {
      select: () =>
        rows([{ runnerProfileJson: { nativeWorkspaceSync: reference } }]),
      transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          select: () => rows([{ metadata: { retained: true } }]),
          update: () => ({
            set: (value: { metadata: Record<string, unknown> }) => ({
              where: async () => {
                persistedLeaseMetadata = value.metadata;
              },
            }),
          }),
        }),
    };
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ timedOut: false, exitCode: 1, stdout: "" })
      .mockResolvedValueOnce({ timedOut: false, exitCode: 0, stdout: "" });

    await expect(
      resumeNativeWorkspaceSync({
        db: db as never,
        runId: descriptor.binding.runId,
        target: {
          kind: "remote",
          transport: "sandbox",
          remoteCwd: descriptor.binding.remoteCwd,
          sandboxLeaseAcquisition: {
            providerLeaseId: descriptor.binding.providerLeaseId,
          },
          runner: { execute },
        } as never,
      }),
    ).resolves.toBe(true);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(persistedLeaseMetadata).toMatchObject({
      retained: true,
      nativeWorkspaceSync: {
        schema: "paperclip.native-workspace-stamp/v1",
        workspaceId: descriptor.binding.workspaceId,
        providerLeaseId: descriptor.binding.providerLeaseId,
        remoteCwd: descriptor.binding.remoteCwd,
        hostSha256: finalHostSha256,
        finalizedRunId: descriptor.binding.runId,
      },
    });
  });

  async function prepareLocalSync(name: string) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), `paperclip-native-sync-${name}-`)));
    cleanupDirs.push(root);
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    process.env.PAPERCLIP_INSTANCE_ID = `native-sync-${name}`;
    const host = path.join(root, "host");
    const remote = path.join(root, "remote");
    await mkdir(host, { recursive: true });
    await mkdir(remote, { recursive: true });
    await writeFile(path.join(host, "existing.txt"), "baseline\n");
    const runId = `run-${randomUUID()}`;
    const companyId = `company-${randomUUID()}`;
    const leaseId = `lease-${randomUUID()}`;
    const providerLeaseId = `provider-${randomUUID()}`;
    const { db } = createNativeSyncDb({ runId, companyId, leaseId });
    const prepared = await prepareNativeWorkspaceSync({
      db: db as never,
      runId,
      companyId,
      workspaceId: "workspace-1",
      workspaceLocalDir: host,
      lease: { id: leaseId, companyId, heartbeatRunId: runId, issueId: randomUUID(), providerLeaseId } as never,
      target: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "test",
        leaseId,
        remoteCwd: remote,
        timeoutMs: 30_000,
        sandboxLeaseAcquisition: { outcome: "created", providerLeaseId },
        runner: localRunner(),
      },
    });
    if (!prepared) throw new Error("Expected a prepared native workspace sync");
    const hostCaptures = (capture: ReturnType<typeof vi.spyOn>) =>
      capture.mock.calls.filter(([rootDir]: unknown[]) => path.resolve(String(rootDir)) === host).length;
    return { root, host, remote, prepared, hostCaptures };
  }

  it("does not recapture the host workspace when the sandbox restore matched the baseline", async () => {
    const capture = vi.spyOn(restoreMerge, "captureDirectorySnapshotOffThread");
    let prepared: Awaited<ReturnType<typeof prepareLocalSync>>["prepared"] | undefined;
    try {
      const fixture = await prepareLocalSync("unchanged");
      prepared = fixture.prepared;
      expect(fixture.hostCaptures(capture)).toBe(1);
      const baselineSha256 = prepared.reference.baselineSha256;
      await prepared.restoreWorkspace();
      expect(fixture.hostCaptures(capture)).toBe(1);
      expect(prepared.reference).toMatchObject({
        state: "finalized",
        baselineSha256,
        finalHostSha256: baselineSha256,
      });
    } finally {
      capture.mockRestore();
      await prepared?.cleanup();
    }
  }, 30_000);

  it("captures the host workspace and stamps a different hash when the sandbox changed a file", async () => {
    const capture = vi.spyOn(restoreMerge, "captureDirectorySnapshotOffThread");
    let prepared: Awaited<ReturnType<typeof prepareLocalSync>>["prepared"] | undefined;
    try {
      const fixture = await prepareLocalSync("changed");
      prepared = fixture.prepared;
      expect(fixture.hostCaptures(capture)).toBe(1);
      const baselineSha256 = prepared.reference.baselineSha256;
      await writeFile(path.join(fixture.remote, "existing.txt"), "sandbox change\n");
      await prepared.restoreWorkspace();
      expect(fixture.hostCaptures(capture)).toBeGreaterThan(1);
      expect(prepared.reference.finalHostSha256).not.toBe(baselineSha256);
      expect(await readFile(path.join(fixture.host, "existing.txt"), "utf8")).toBe("sandbox change\n");
    } finally {
      capture.mockRestore();
      await prepared?.cleanup();
    }
  }, 30_000);
});
