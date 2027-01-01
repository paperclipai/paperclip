import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { environmentLeases, environments, executionWorkspaces, issues, type Db } from "@paperclipai/db";
import type { EnvironmentLease } from "@paperclipai/shared";
import { classifyEnvironmentCapabilities, environmentRuntimeService } from "../../services/environment-runtime.js";
import { materializeIsolatedTaskDirectory } from "../../services/isolated-task-directory.js";
import { prepareNativeWorkspaceSync } from "../../services/native-runtime/native-workspace-sync.js";

export async function leasedTaskWorkspace(db: Db, targets: Map<string, AdapterSandboxExecutionTarget>, input: {
  companyId: string; agentId: string; issueId: string; runId: string;
}) {
  const { companyId, agentId, issueId, runId } = input;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "leased-task-workspace-")));
  const remote = path.join(root, "remote"), providerLeaseId: string = randomUUID();
  const host = await materializeIsolatedTaskDirectory({ companyId, issueId });
  const [environment] = await db.insert(environments).values({ name: runId, driver: "sandbox" }).returning();
  await db.insert(executionWorkspaces).values({ id: runId, companyId, projectId: null, sourceIssueId: issueId,
    mode: "isolated_workspace", strategyType: "project_primary", name: "Task workspace", status: "active", cwd: host, providerType: "local_fs" });
  await db.update(issues).set({ executionWorkspaceId: runId, executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, issueId));
  const [lease] = await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: runId, executionWorkspaceId: runId,
    environmentId: environment!.id, provider: "daytona", providerLeaseId, leasePolicy: "ephemeral", status: "active",
    metadata: { agentId, remoteCwd: remote, driver: "sandbox", provider: "daytona", pluginId: randomUUID(), sandboxProviderPlugin: true } }).returning();
  const target: AdapterSandboxExecutionTarget = { kind: "remote", transport: "sandbox", providerKey: "test", leaseId: lease!.id,
    remoteCwd: remote, timeoutMs: 30_000, sandboxLeaseAcquisition: { outcome: "created", providerLeaseId },
    runner: { execute: command => new Promise((resolve, reject) => {
      const startedAt = new Date().toISOString();
      const child = execFile(command.command, command.args ?? [], { cwd: command.cwd, env: { ...process.env, ...command.env },
        timeout: command.timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => resolve({
        exitCode: error ? typeof error.code === "number" ? error.code : 1 : 0, signal: error?.signal ?? null,
        timedOut: error?.killed ?? false, stdout, stderr, pid: child.pid ?? null, startedAt }));
      child.stdin?.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") reject(error); });
      child.stdin?.end(command.stdin ?? "");
    }) } };
  targets.set(lease!.id, target);
  const local = environmentRuntimeService(db).getDriver("local")!;
  const environmentRuntime = environmentRuntimeService(db, { drivers: [local, { driver: "sandbox", acquireRunLease: vi.fn(),
    releaseRunLease: vi.fn(), resumeRunLease: vi.fn(async ({ lease }: { lease: EnvironmentLease }) => ({
      providerLeaseId: lease.providerLeaseId, metadata: { remoteCwd: lease.metadata?.remoteCwd } })),
    retryPendingSandboxTeardown: vi.fn(async ({ lease }: { lease: EnvironmentLease }) => ({
      providerLeaseId: lease.providerLeaseId, state: "stopped" })),
    resolveCapabilities: async () => classifyEnvironmentCapabilities({ verifiedMethods: [], declared: null, narrowing: null }) }] } as never);
  return {
    host, remote, leaseId: lease!.id, environmentRuntime,
    async prepare() {
      await prepareNativeWorkspaceSync({ db, companyId, workspaceId: runId, workspaceLocalDir: host, runId,
        lease: lease as unknown as EnvironmentLease, target, resourceDisposition: "destroy" });
      await writeFile(path.join(remote, "saved.txt"), "finished work\n");
    },
    async cleanup() {
      targets.delete(lease!.id);
      await rm(root, { recursive: true, force: true });
    },
  };
}
