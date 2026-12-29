import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  closeRegisteredClients,
  companies,
  completionContracts,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaceRepositories,
  executionWorkspaceRuntimeLeases,
  executionWorkspaceSnapshots,
  executionWorkspaces,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  projects,
  projectWorkspaces,
  workspaceOperations,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import type { StorageService } from "../../storage/types.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { captureTaskDirectorySnapshot } from "../isolated-task-directory-snapshot.js";
import { captureRestorePoint, sealRestorePoint } from "../git-restore-point.js";
import type { TaskDirectoryRestorePointRef } from "../isolated-task-directory-retention.js";
import { resolveManagedProjectWorkspaceDir } from "../../home-paths.js";
import { captureGitWorkspaceContents } from "../git-workspace-contents.js";
import { nativeSha256 } from "../native-runtime/canonical.js";

const execute = promisify(execFile);
export const git = async (cwd: string, ...args: string[]) =>
  (
    await execute("git", ["-C", cwd, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_AUTHOR_NAME: "Migration",
        GIT_COMMITTER_NAME: "Migration",
        GIT_AUTHOR_EMAIL: "migration@example.test",
        GIT_COMMITTER_EMAIL: "migration@example.test",
      },
    })
  ).stdout.trim();

export const url = process.env.PAPERCLIP_TEST_DATABASE_URL;
if (url && !/^remote_workspace_[a-z_]*test$/.test(new URL(url).pathname.slice(1))) {
  throw new Error("Disposable remote_workspace_*test database required");
}
export const support = url ? { supported: true } : await getEmbeddedPostgresTestSupport();

export let db: ReturnType<typeof createDb>;
export let root: string;
export let storage: StorageService;
export const servers: Server[] = [];

export function useRemoteWorkspaceMigrationHarness(dbPrefix = "workspace-migration-") {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  beforeAll(async () => {
    if (url) {
      await applyPendingMigrations(url);
      db = createDb(url);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase(dbPrefix);
      db = createDb(temporary.connectionString);
    }
  }, 90_000);
  afterAll(async () => {
    if (url) await closeRegisteredClients(url, { scope: "database" });
    else await temporary?.cleanup();
  });
  beforeEach(async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "61".repeat(32));
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-migration-test-"));
    storage = createStorageService(createLocalDiskStorageProvider(path.join(root, "objects")));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      servers.splice(0).map(
        (server) => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
      ),
    );
    vi.unstubAllEnvs();
    await db.delete(activityLog);
    await db.delete(workspaceOperations);
    await db.delete(executionWorkspaceSnapshots);
    await db.delete(workspaceRuntimeServices);
    await db.delete(executionWorkspaceRuntimeLeases);
    await db.delete(environmentLeases);
    await db.delete(environments);
    await db.delete(nativeRunFinalizations);
    await db.delete(nativeRunResults);
    await db.delete(heartbeatRuns);
    await db.delete(completionContracts);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
    await fs.rm(root, { recursive: true, force: true });
  });
}

export async function seed() {
  const companyId = randomUUID(),
    workspaceId = randomUUID(),
    cwd = path.join(root, "original");
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, "saved.txt"), "original saved work\n");
  await db.insert(companies).values({ id: companyId, name: "Migration", issuePrefix: `M${companyId.slice(0, 6)}` });
  const [issue] = await db.insert(issues).values({ companyId, title: "Existing task" }).returning();
  await db.insert(executionWorkspaces).values({
    id: workspaceId,
    companyId,
    sourceIssueId: issue!.id,
    mode: "isolated_workspace",
    strategyType: "project_primary",
    providerType: "local_fs",
    name: "Existing workspace",
    cwd,
    providerRef: cwd,
    metadata: { retainedNote: "keep" },
  });
  await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, issue!.id));
  return { companyId, workspaceId, issueId: issue!.id, cwd };
}

export async function workspace(id: string) {
  return (await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id)))[0]!;
}

export async function pendingRepository(f: Awaited<ReturnType<typeof seed>>) {
  const [repository] = await db
    .insert(executionWorkspaceRepositories)
    .values({
      companyId: f.companyId,
      executionWorkspaceId: f.workspaceId,
      requestedByIssueId: f.issueId,
      repositoryIdentity: "https://example.invalid/pending.git",
      repoUrl: "https://example.invalid/pending.git",
      relativePath: ".paperclip-repositories/pending",
      requestedRef: "HEAD",
      requestKey: "preserve-pending",
      requestKeys: ["preserve-pending"],
    })
    .returning();
  return repository!;
}

export async function failedCopybackFixture(existing?: Awaited<ReturnType<typeof seed>>) {
  const f = existing ?? (await seed()),
    runId = randomUUID();
  const [agent] = await db
    .insert(agents)
    .values({ companyId: f.companyId, name: "Historical agent", adapterType: "paperclip_runner" })
    .returning();
  const reference = {
    schema: "paperclip.native-workspace-sync/v3",
    state: "prepared",
    workspaceId: f.workspaceId,
    leaseId: randomUUID(),
    providerLeaseId: randomUUID(),
    remoteCwd: "/workspaces/task",
    descriptorSha256: "12".repeat(32),
    baselineSha256: "34".repeat(32),
    finalHostSha256: null,
    resourceDisposition: "stop_and_retain",
  } as const;
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId: f.companyId,
    agentId: agent!.id,
    nativeIssueId: f.issueId,
    runtimeMode: "native",
    status: "failed",
    finishedAt: new Date(),
    runnerProfileJson: { nativeWorkspaceSync: reference },
  });
  await db.insert(nativeRunFinalizations).values({
    companyId: f.companyId,
    issueId: f.issueId,
    runId,
    phase: "terminal_failure",
  });
  return { ...f, runId, reference };
}

export async function gitArchiveFixture(repoUrl = "https://example.invalid/repository.git", home = root) {
  const f = await seed(),
    projectId = randomUUID(),
    projectWorkspaceId = randomUUID(),
    branchName = "saved-task";
  await fs.mkdir(home, { recursive: true });
  vi.stubEnv("PAPERCLIP_HOME", await fs.realpath(home));
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  const base = resolveManagedProjectWorkspaceDir({ companyId: f.companyId, projectId, repoName: "repository" });
  await fs.mkdir(base, { recursive: true });
  await git(base, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(base, "base.txt"), "base\n");
  await git(base, "add", ".");
  await git(base, "commit", "-qm", "base");
  await git(base, "remote", "add", "origin", repoUrl);
  const upstream = await git(base, "rev-parse", "HEAD");
  const cwd = path.join(base, ".paperclip", "worktrees", branchName);
  await git(base, "worktree", "add", "-b", branchName, cwd);
  await fs.copyFile(path.join(f.cwd, "saved.txt"), path.join(cwd, "saved.txt"));
  await fs.rm(f.cwd, { recursive: true });
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-qm", "saved task commit");
  const commit = await git(cwd, "rev-parse", "HEAD");
  await db.insert(projects).values({ id: projectId, companyId: f.companyId, name: "Archived project" });
  await db
    .insert(projectWorkspaces)
    .values({ id: projectWorkspaceId, companyId: f.companyId, projectId, name: "Source", cwd: base, repoUrl });
  await db
    .update(executionWorkspaces)
    .set({
      cwd,
      providerRef: cwd,
      projectId,
      projectWorkspaceId,
      repoUrl,
      baseRef: "main",
      branchName,
      strategyType: "git_worktree",
      providerType: "git_worktree",
      metadata: { createdByRuntime: true, gitBranchOwnershipVersion: 1 },
    })
    .where(eq(executionWorkspaces.id, f.workspaceId));
  return { ...f, cwd, base, upstream, commit, projectId, projectWorkspaceId, repoUrl, branchName };
}

export async function archivedPreparedFixture(
  sourceKind: "recipe" | "cleanup" | "branch" = "recipe",
  beforeArchive?: (f: Awaited<ReturnType<typeof gitArchiveFixture>>) => Promise<void>,
) {
  const base = await gitArchiveFixture(),
    f = { ...base, ...(await failedCopybackFixture(base)) };
  let cleanup: typeof workspaceOperations.$inferSelect | null = null;
  if (sourceKind === "recipe") {
    await fs.writeFile(path.join(f.cwd, "saved.txt"), "archived staged edit\n");
    await git(f.cwd, "add", "saved.txt");
    await fs.writeFile(path.join(f.cwd, "saved.txt"), "archived unstaged edit\n");
    await fs.writeFile(path.join(f.cwd, "untracked.txt"), "archived private file\n");
    await beforeArchive?.(f);
    const captured = (await captureRestorePoint({ cwd: f.cwd, upstreamCommits: [f.upstream] }))!;
    const id = randomUUID(),
      generation = 1,
      sealed = await sealRestorePoint(captured.payload, {
        companyId: f.companyId,
        workspaceId: f.workspaceId,
        restorePointId: id,
        generation,
      });
    const objectKey = `${f.companyId}/git-restore-points/${f.workspaceId}/${generation}/${id}.pcrp`;
    await storage.putFile({
      companyId: f.companyId,
      namespace: "git-restore-points",
      objectKey,
      originalFilename: "saved.pcrp",
      contentType: "application/octet-stream",
      body: sealed.ciphertext,
    });
    const restorePoint = {
      schema: "paperclip.git-restore-point.v1",
      id,
      generation,
      objectKey,
      byteSize: sealed.ciphertext.length,
      sha256: sealed.sha256,
      key: sealed.key,
      head: captured.manifest.head,
      index: captured.manifest.index,
      worktree: captured.manifest.worktree,
      ignored: captured.manifest.ignored,
      modes: captured.manifest.modes,
      headOnRemote: false,
    };
    const contents = await captureGitWorkspaceContents(f.cwd, { companyId: f.companyId, workspaceId: f.workspaceId }, []);
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: new Date(),
        metadata: {
          createdByRuntime: true,
          gitBranchOwnershipVersion: 1,
          gitCacheRestoration: {
            schema: "paperclip.git-cache-restoration.v2",
            companyId: f.companyId,
            workspaceId: f.workspaceId,
            sourceIssueId: f.issueId,
            repoUrl: f.repoUrl,
            commit: f.commit,
            branchName: f.branchName,
            sourceKind: "managed_project",
            projectId: f.projectId,
            sourcePath: f.base,
            worktreePath: f.cwd,
            gitBranchOwnershipVersion: 1,
            verifiedAt: new Date().toISOString(),
            restorePoint,
            contents,
          },
        },
      })
      .where(eq(executionWorkspaces.id, f.workspaceId));
    await git(f.base, "worktree", "remove", "--force", f.cwd);
    await git(f.base, "branch", "-D", f.branchName);
  } else {
    await db
      .update(executionWorkspaces)
      .set({ status: "archived", closedAt: new Date() })
      .where(eq(executionWorkspaces.id, f.workspaceId));
    if (sourceKind === "cleanup") await git(f.base, "merge", "--ff-only", f.branchName);
    await git(f.base, "worktree", "remove", f.cwd);
    if (sourceKind === "cleanup") {
      const receipt = await git(f.base, "branch", "-d", f.branchName);
      [cleanup] = await db
        .insert(workspaceOperations)
        .values({
          companyId: f.companyId,
          executionWorkspaceId: f.workspaceId,
          phase: "worktree_cleanup",
          status: "succeeded",
          exitCode: 0,
          command: `git branch -d ${f.branchName}`,
          cwd: f.base,
          stdoutExcerpt: receipt,
          startedAt: new Date(),
          finishedAt: new Date(),
          metadata: {
            cleanupAction: "branch_delete",
            workspaceId: f.workspaceId,
            workspacePath: f.cwd,
            branchName: f.branchName,
          },
        })
        .returning();
    }
  }
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
  const [environment] = await db.insert(environments).values({ name: f.runId, driver: "daytona" }).returning();
  const [lease] = await db
    .insert(environmentLeases)
    .values({
      id: f.reference.leaseId,
      companyId: f.companyId,
      environmentId: environment.id,
      heartbeatRunId: f.runId,
      issueId: f.issueId,
      executionWorkspaceId: f.workspaceId,
      provider: "daytona",
      providerLeaseId: f.reference.providerLeaseId,
      status: "retained",
      leasePolicy: "retain_on_failure",
      metadata: { remoteCwd: f.reference.remoteCwd },
    })
    .returning();
  const cause = "native_workspace_sync_out_unrecoverable";
  await db.update(nativeRunFinalizations).set({ failureCode: cause }).where(eq(nativeRunFinalizations.runId, f.runId));
  const [hold] = await db
    .insert(issueRecoveryActions)
    .values({
      companyId: f.companyId,
      sourceIssueId: f.issueId,
      kind: "active_run_watchdog",
      cause,
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: run.agentId,
      fingerprint: nativeSha256({ runId: f.runId, failureCode: cause }),
      nextAction: "Preserve retained remote files",
      evidence: { runId: f.runId },
    })
    .returning();
  if (sourceKind === "recipe") {
    const [selected] = await db
      .insert(executionWorkspaces)
      .values({
        companyId: f.companyId,
        sourceIssueId: f.issueId,
        name: "Current task workspace",
        providerType: "local_fs",
        mode: "isolated_workspace",
        strategyType: "project_primary",
        cwd: path.join(root, "current-task"),
      })
      .returning();
    await db.update(issues).set({ status: "cancelled", executionWorkspaceId: selected.id }).where(eq(issues.id, f.issueId));
  } else await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
  await db.insert(activityLog).values({
    companyId: f.companyId,
    actorType: "user",
    actorId: "original owner",
    action: "issue.updated",
    entityType: "issue",
    entityId: f.issueId,
    details: { retained: "original task history" },
  });
  const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
  const [owner] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
  const history = await db.select().from(activityLog).where(eq(activityLog.entityId, f.issueId));
  return { ...f, run, lease, hold, task, owner, history, cleanup, before: await workspace(f.workspaceId) };
}

export async function retainDirectory(f: Awaited<ReturnType<typeof seed>>) {
  const captured = await captureTaskDirectorySnapshot(f.cwd),
    id = randomUUID(),
    generation = 1;
  const sealed = await sealRestorePoint(captured.payload, {
    companyId: f.companyId,
    workspaceId: f.workspaceId,
    restorePointId: id,
    generation,
  });
  const objectKey = `${f.companyId}/git-restore-points/${f.workspaceId}/${generation}/task-directory/${id}.pcrp`;
  await storage.putFile({
    companyId: f.companyId,
    namespace: "git-restore-points",
    objectKey,
    originalFilename: "retained.pcrp",
    contentType: "application/octet-stream",
    body: sealed.ciphertext,
  });
  const ref: TaskDirectoryRestorePointRef = {
    schema: "paperclip.task-directory-restore-point.v1",
    id,
    generation,
    objectKey,
    sha256: sealed.sha256,
    byteSize: sealed.ciphertext.length,
    key: sealed.key,
    digest: captured.digest,
    files: captured.files,
    excluded: captured.excluded,
  };
  await db
    .update(executionWorkspaces)
    .set({
      status: "archived",
      closedAt: new Date(),
      metadata: {
        isolatedTaskDirectoryRetention: {
          schema: "paperclip.task-directory-retention.v1",
          generation,
          removed: true,
          trash: path.join(root, "removed-trash"),
          restorePoint: ref,
        },
      },
    })
    .where(eq(executionWorkspaces.id, f.workspaceId));
  await fs.rm(f.cwd, { recursive: true });
  return ref;
}
