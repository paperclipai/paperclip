import { lstat, mkdir, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { environments, executionWorkspaces, issueComments, issues, projectWorkspaces } from "@paperclipai/db";
import { captureDirectorySnapshot, directorySnapshotSha256, disposeDirectorySnapshot, serializeDirectorySnapshot } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import type { EnvironmentRuntimeService } from "../services/environment-runtime.js";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { environmentService } from "../services/environments.js";
import {
  db, externalDatabaseUrl, fixture, home, persistRecoveryInput, readIssue, reuse, support, useWorkspacePreparationHarness,
} from "../services/heartbeat/__tests__/workspace-preparation-harness.js";
import { startHeartbeatRuntimeServices } from "../services/heartbeat/runtime-services.js";
import { issueService } from "../services/issues.js";
import { prepareHeartbeatWorkspace } from "../services/heartbeat/workspace-preparation.js";
import { nativeWorkspaceSyncInternals } from "../services/native-runtime/native-workspace-sync.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { resetTables } from "./helpers/reset-tables.js";

describe.skipIf(!support.supported && !externalDatabaseUrl)("saved folders on a hosted instance", () => {
  useWorkspacePreparationHarness();
  let hosted = false;
  let restoreFloor = () => {};
  afterEach(() => { restoreFloor(); hosted = false; });

  async function setup(isolated = false) {
    restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: hosted }) });
    const base = await fixture(isolated);
    const { input } = base;
    const [row] = await db.insert(environments).values({ name: `Managed ${randomUUID()}`, status: "active", driver: "sandbox",
      config: { provider: "fake", image: "ubuntu:24.04", reuseLease: false } }).returning();
    const environment = (await environmentService(db).getById(row!.id))!;
    input.services.envOrchestrator = environmentRunOrchestrator(db, { environmentRuntime: {
      supportsTasks: async () => true, supportsSync: async () => false, resolveCapabilities: async () => null,
      realizeWorkspace: async () => ({ cwd: "/workspace", metadata: {} }),
      acquireRunLease: async () => ({ environment, leaseContext: { executionWorkspaceId: null, executionWorkspaceMode: null },
        lease: await environmentService(db).acquireLease({ companyId: input.agent.companyId, environmentId: environment.id,
          heartbeatRunId: input.run.id, issueId: input.task.issueId, leasePolicy: "ephemeral", provider: "sandbox",
          providerLeaseId: randomUUID(), metadata: { driver: "sandbox", remoteCwd: "/workspace", agentId: input.agent.id } }) }),
      releaseRunLeases: async () => [],
    } as unknown as EnvironmentRuntimeService });
    input.agent.adapterType = "paperclip_runner";
    input.environment.selectedEnvironmentId = environment.id;
    input.environment.selectedEnvironmentForConfig = environment;
    input.environment.environmentResolution = { environmentId: environment.id, source: "managed" };
    return base;
  }

  type Base = Awaited<ReturnType<typeof setup>>;
  const managed = async (cwd: string) => !path.relative(await realpath(home), await realpath(cwd)).startsWith("..") && cwd.includes("/instances/");
  async function earlierTask(isolated: boolean, change?: (base: Base) => Promise<unknown> | unknown) {
    const base = await setup(isolated);
    await change?.(base);
    const before = await prepareHeartbeatWorkspace(db, base.input);
    const earlier = before.executionWorkspace.cwd;
    expect(await managed(earlier)).toBe(false);
    await writeFile(path.join(earlier, "unsaved.txt"), "work");
    return { ...base, before, earlier, workspace: before.persistedExecutionWorkspace! };
  }
  type Earlier = Awaited<ReturnType<typeof earlierTask>>;
  async function sentToSandbox(base: Earlier, localCwd: string, runId = base.input.run.id) {
    const baseline = await captureDirectorySnapshot(base.earlier, { exclude: [] });
    try {
      await mkdir(path.dirname(nativeWorkspaceSyncInternals.durableSeedPaths(runId).workspaceArchivePath), { recursive: true });
      await nativeWorkspaceSyncInternals.persistSnapshotManifests(runId, { baseline, gitSnapshot: null });
      return await nativeWorkspaceSyncInternals.writeDescriptor({ schema: "paperclip.native-workspace-sync/v3",
        binding: { runId, companyId: base.issue.companyId, workspaceId: base.workspace.id, leaseId: randomUUID(),
          providerLeaseId: randomUUID(), localCwd, remoteCwd: "/workspace" },
        state: "prepared", baselineSha256: directorySnapshotSha256(baseline), baseline: serializeDirectorySnapshot(baseline),
        gitSnapshot: null, seed: null, createdAt: new Date().toISOString(), finalizedAt: null, finalHostSha256: null,
        resourceDisposition: null });
    } finally { await disposeDirectorySnapshot(baseline); }
  }
  async function continues(base: Earlier) {
    const after = await prepareHeartbeatWorkspace(db, base.input);
    expect(await managed(after.executionWorkspace.cwd), after.executionWorkspace.cwd).toBe(true);
    expect(await readFile(path.join(base.earlier, "unsaved.txt"), "utf8")).toBe("work");
    base.input.task.freshWorkspace = null;
    await reuse(base.input, after.persistedExecutionWorkspace!);
    const followUp = await prepareHeartbeatWorkspace(db, base.input);
    expect(followUp.executionWorkspace.cwd).toBe(after.executionWorkspace.cwd);
    return after;
  }

  describe.each([["a shared folder", false], ["its own worktree", true]] as const)("an earlier task in %s", (_name, isolated) => {
    it("continues, stays there, and still runs after going back to the earlier release", async () => {
      const base = await earlierTask(isolated);
      hosted = true;
      await reuse(base.input, base.workspace);
      const after = await continues(base);
      expect(after.resolvedWorkspace.unusedSavedFolder).toEqual({ savedOn: "project", folder: base.source, taskFolder: base.earlier });
      expect(after.resolvedWorkspace.warnings.join("\n")).toContain("The folder saved for this project isn't used");
      expect(after.resolvedWorkspace.warnings.join("\n")).not.toContain(base.source);
      expect((await readIssue(base.issue.id)).executionWorkspaceId).toBe(after.persistedExecutionWorkspace!.id);
      for (const restricted of [true, false]) {
        hosted = restricted;
        await reuse(base.input, after.persistedExecutionWorkspace!);
        const next = await prepareHeartbeatWorkspace(db, base.input);
        expect(next.executionWorkspace.cwd).toBe(after.executionWorkspace.cwd);
      }
    }, 90_000);

    it.each(["reuse_issue_workspace", "fresh_isolated_workspace"] as const)("continues on a Retry (%s)", async (mode) => {
      const base = await earlierTask(isolated);
      hosted = true;
      const sourceRunId = base.input.run.id;
      await reuse(base.input, base.workspace);
      base.input.task.freshWorkspace = mode === "reuse_issue_workspace"
        ? { mode, retryIntentId: randomUUID(), sourceRunId, workspaceId: base.workspace.id, cwd: base.earlier }
        : { mode, retryIntentId: randomUUID(), sourceRunId, retainedSourceIds: [] };
      if (mode === "fresh_isolated_workspace") {
        Object.assign(base.input.reuse, { requestedShouldReuseExisting: false, existingExecutionWorkspace: null, reusableExistingExecutionWorkspace: null });
      }
      await continues(base);
    }, 90_000);

    it("continues a task that works in another task's folder", async () => {
      const base = await earlierTask(isolated);
      const [child] = await db.insert(issues).values({ companyId: base.issue.companyId, title: "Subtask", identifier: "WSP-2",
        projectId: base.issue.projectId, projectWorkspaceId: base.issue.projectWorkspaceId, assigneeAgentId: base.input.agent.id,
        parentId: base.issue.id, executionWorkspaceId: base.workspace.id, executionWorkspacePreference: "reuse_existing" }).returning();
      hosted = true;
      base.input.task = { ...base.input.task, issueRef: child!, issueId: child!.id, context: { issueId: child!.id, projectId: child!.projectId } };
      await reuse(base.input, base.workspace);
      await continues(base);
      expect((await readIssue(child!.id)).executionWorkspaceId).not.toBe(base.workspace.id);
      expect((await readIssue(base.issue.id)).executionWorkspaceId).toBe(base.workspace.id);
    }, 90_000);

    it("continues a finished task that is opened again", async () => {
      const base = await earlierTask(isolated);
      await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date(), cleanupReason: "issue_terminal" })
        .where(eq(executionWorkspaces.id, base.workspace.id));
      hosted = true;
      const service = executionWorkspaceService(db);
      const reopened = await service.reopenClosedIsolatedExecutionWorkspaceForIssue({ workspaceId: base.workspace.id,
        issue: base.issue, actor: { agentId: null, actorType: "user" },
        authorizationActor: { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true, companyIds: [base.issue.companyId] } as never });
      if (isolated) expect(reopened).toMatchObject({ ok: true, reopened: false });
      const stored = await service.getStoredById(base.issue.companyId, base.workspace.id);
      await reuse(base.input, stored as never);
      base.input.reuse.reusableExistingExecutionWorkspace = null;
      await continues(base);
    }, 90_000);

    it("lets a run that a restart interrupted finish where its sandbox got the files", async () => {
      const base = await earlierTask(isolated);
      hosted = true;
      await reuse(base.input, base.workspace);
      await persistRecoveryInput(base.input, base.workspace.id, base.earlier);
      base.input.reuse.nativeRecoveryExecutionWorkspaceId = base.workspace.id;
      base.input.run.runnerProfileJson = { ...base.input.run.runnerProfileJson, nativeWorkspaceSync: await sentToSandbox(base, base.earlier) };
      const after = await prepareHeartbeatWorkspace(db, base.input);
      expect(after.executionWorkspace.cwd).toBe(base.earlier);
      expect(await readFile(path.join(base.earlier, "unsaved.txt"), "utf8")).toBe("work");
    }, 90_000);

    it.each([
      ["another folder was recorded when it started", (base: Earlier) => sentToSandbox(base, base.source + "-other")],
      ["another run's record is named", async (base: Earlier) => sentToSandbox(base, base.earlier, randomUUID())],
      ["nothing was recorded", async () => undefined],
    ] as const)("does not let a run use the earlier folder when %s", async (_case, record) => {
      const base = await earlierTask(isolated);
      hosted = true;
      await reuse(base.input, base.workspace);
      await persistRecoveryInput(base.input, base.workspace.id, base.earlier);
      base.input.reuse.nativeRecoveryExecutionWorkspaceId = base.workspace.id;
      base.input.run.runnerProfileJson = { ...base.input.run.runnerProfileJson, nativeWorkspaceSync: await record(base) };
      await expect(prepareHeartbeatWorkspace(db, base.input)).rejects.toThrow();
      expect(await readFile(path.join(base.earlier, "unsaved.txt"), "utf8")).toBe("work");
    }, 90_000);
  });

  it("reopens a finished task whose folder belongs to its agent when a person asks for it", async () => {
    const base = await setup(true);
    const folder = path.join(resolveDefaultAgentWorkspaceDir(base.input.agent.id), "project");
    await mkdir(path.dirname(folder), { recursive: true });
    await rename(base.source, folder);
    await db.update(projectWorkspaces).set({ cwd: folder }).where(eq(projectWorkspaces.projectId, base.issue.projectId!));
    const { persistedExecutionWorkspace: workspace } = await prepareHeartbeatWorkspace(db, base.input);
    await db.update(issues).set({ assigneeAgentId: base.input.agent.id }).where(eq(issues.id, base.issue.id));
    await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date(), cleanupReason: "issue_terminal" })
      .where(eq(executionWorkspaces.id, workspace!.id));
    hosted = true;
    const reopened = await executionWorkspaceService(db).reopenClosedIsolatedExecutionWorkspaceForIssue({ workspaceId: workspace!.id,
      issue: base.issue, actor: { agentId: null, actorType: "user" },
      authorizationActor: { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true, companyIds: [base.issue.companyId] } as never });
    expect(reopened, JSON.stringify(reopened)).toMatchObject({ ok: true, reopened: true });
  }, 90_000);

  it.each(["a shared folder", "its own worktree"])("continues after a Retry, a follow-up and another Retry, for an earlier task in %s", async (kind) => {
    const base = await earlierTask(kind === "its own worktree");
    hosted = true;
    let workspace = base.workspace;
    const used = new Set<string>();
    for (let round = 0; round < 2; round += 1) {
      const sourceRunId = base.input.run.id;
      await reuse(base.input, workspace);
      base.input.task.freshWorkspace = { mode: "fresh_isolated_workspace", retryIntentId: randomUUID(), sourceRunId, retainedSourceIds: [] };
      Object.assign(base.input.reuse, { requestedShouldReuseExisting: false, existingExecutionWorkspace: null, reusableExistingExecutionWorkspace: null });
      const retried = await prepareHeartbeatWorkspace(db, base.input);
      if (kind === "its own worktree") expect((await lstat(path.join(retried.executionWorkspace.cwd, ".git"))).isDirectory()).toBe(true);
      used.add(retried.executionWorkspace.cwd);
      workspace = retried.persistedExecutionWorkspace!;
      base.input.task.freshWorkspace = null;
      await reuse(base.input, workspace);
      expect((await prepareHeartbeatWorkspace(db, base.input)).executionWorkspace.cwd).toBe(retried.executionWorkspace.cwd);
    }
    expect(used.size).toBe(2);
    expect(await readFile(path.join(base.earlier, "unsaved.txt"), "utf8")).toBe("work");
  }, 90_000);

  it.each(["a shared folder", "its own worktree"])("tells the person about the earlier folder after an interruption, for a task in %s", async (kind) => {
    const base = await earlierTask(kind === "its own worktree");
    hosted = true;
    await reuse(base.input, base.workspace);
    const acquire = base.input.services.envOrchestrator.acquireForRun;
    base.input.services.envOrchestrator.acquireForRun = async () => { throw new Error("sandbox did not start"); };
    await expect(prepareHeartbeatWorkspace(db, base.input)).rejects.toThrow();
    base.input.services.envOrchestrator.acquireForRun = acquire;
    const moved = await executionWorkspaceService(db).getStoredById(base.issue.companyId, (await readIssue(base.issue.id)).executionWorkspaceId!);
    expect(moved!.id).not.toBe(base.workspace.id);
    for (let run = 0; run < 2; run += 1) {
      await reuse(base.input, moved as never);
      const next = await prepareHeartbeatWorkspace(db, base.input);
      expect(next.resolvedWorkspace.unusedSavedFolder).toBeUndefined();
      const services = () => startHeartbeatRuntimeServices(db, { run: base.input.run, agent: base.input.agent, issueId: base.issue.id, issueRef: null,
        executionWorkspace: next.executionWorkspace, persistedExecutionWorkspace: next.persistedExecutionWorkspace, context: {},
        issuesSvc: issueService(db), onLog: async () => {}, hostExecutionWorkspaceConfig: {}, adapterEnv: {}, workspaceOperationRecorder: next.workspaceOperationRecorder });
      await services();
      await services();
    }
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, base.issue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("The results of this task's earlier runs are still in the folder it used before");
    expect(comments[0]!.body).not.toContain(base.source);
  }, 90_000);

  it.each(["an unfinished repository", "a file", "nothing", "a link"])("never uses settings the task left behind when .git in the task's own folder is now %s", async (kind) => {
    const base = await earlierTask(true);
    hosted = true;
    await reuse(base.input, base.workspace);
    const { executionWorkspace: { cwd }, persistedExecutionWorkspace } = await continues(base);
    const dotGit = path.join(cwd, ".git");
    const marker = path.join(home, `marker-${randomUUID()}`);
    const program = path.join(home, `program-${randomUUID()}.sh`);
    await writeFile(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    const elsewhere = path.join(home, `elsewhere-${randomUUID()}`);
    const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
    git("init", "--quiet", elsewhere);
    git("-C", elsewhere, "config", "core.fsmonitor", program);
    await rm(dotGit, { recursive: true });
    if (kind === "an unfinished repository") await rename(path.join(elsewhere, ".git"), dotGit);
    if (kind === "a link") await symlink(path.join(elsewhere, ".git"), dotGit);
    if (kind === "a file") await writeFile(dotGit, `gitdir: ${path.join(elsewhere, ".git")}\n`);
    await writeFile(path.join(cwd, "work.txt"), "work of the task");
    const before = await lstat(dotGit).then((entry) => entry.ino, () => null);
    for (const workspace of [persistedExecutionWorkspace!, base.workspace]) {
      await reuse(base.input, workspace);
      const next = prepareHeartbeatWorkspace(db, base.input);
      if (kind === "a link" && workspace !== base.workspace) await expect(next).rejects.toThrow("workspace_git_source_unproven");
      else expect((await next).executionWorkspace.cwd).toBe(cwd);
    }
    expect(await readFile(path.join(cwd, "work.txt"), "utf8")).toBe("work of the task");
    if (kind === "a file") {
      expect((await lstat(dotGit)).isDirectory()).toBe(true);
      expect(await readFile(path.join(dotGit, "config"), "utf8")).not.toContain(program);
      expect(execFileSync("git", ["-C", elsewhere, "config", "core.fsmonitor"], { encoding: "utf8" }).trim()).toBe(program);
    } else if (before !== null) expect((await lstat(dotGit)).ino).toBe(before);
    expect(await lstat(marker).catch(() => null)).toBeNull();
    expect((await readdir(path.dirname(cwd))).filter((name) => name.startsWith(".new-repository-"))).toEqual([]);
  }, 90_000);

  describe("an ordinary task without a saved folder", () => {
    it("is refused in the same way when .git in its folder is a link", async () => {
      const base = await setup();
      await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, base.issue.id));
      base.input.task.issueRef = { ...base.input.task.issueRef!, projectId: null, projectWorkspaceId: null };
      base.input.task.context = { issueId: base.issue.id };
      const first = await prepareHeartbeatWorkspace(db, base.input);
      await symlink(path.join(base.source, ".git"), path.join(first.executionWorkspace.cwd, ".git"));
      await reuse(base.input, first.persistedExecutionWorkspace!);
      await expect(prepareHeartbeatWorkspace(db, base.input)).rejects.toThrow("workspace_git_source_unproven");
    }, 90_000);
    const managedProject = async (base: Base) => {
      const folder = path.join(home, "instances", process.env.PAPERCLIP_INSTANCE_ID ?? "default", "projects", base.issue.companyId, base.issue.projectId!, "_default");
      await mkdir(path.dirname(folder), { recursive: true });
      await rename(base.source, folder);
      await db.update(projectWorkspaces).set({ cwd: folder }).where(eq(projectWorkspaces.projectId, base.issue.projectId!));
    };
    it.each<[string, boolean, (base: Base) => Promise<unknown>]>([
      ["no project", false, async ({ input, issue }) => {
        await db.update(issues).set({ projectId: null, projectWorkspaceId: null }).where(eq(issues.id, issue.id));
        input.task.issueRef = { ...input.task.issueRef!, projectId: null, projectWorkspaceId: null };
        input.task.context = { issueId: issue.id }; }],
      ["a managed project", false, managedProject],
      ["its own worktree", true, managedProject],
    ])("takes the same path with the setting on, with %s", async (_name, isolated, change) => {
      const results = [];
      for (hosted of [false, true]) {
        await resetTables(db, "companies");
        const base = await setup(isolated);
        await change(base);
        const normal = (value: unknown) => JSON.stringify(value).replaceAll(base.issue.companyId, "company").replaceAll(base.issue.id, "task")
          .replaceAll(base.issue.projectId!, "project").replaceAll(base.issue.projectWorkspaceId!, "source");
        const first = await prepareHeartbeatWorkspace(db, base.input);
        await reuse(base.input, first.persistedExecutionWorkspace!);
        const next = await prepareHeartbeatWorkspace(db, base.input);
        expect(next.persistedExecutionWorkspace!.id).toBe(first.persistedExecutionWorkspace!.id);
        for (const run of [first, next]) expect(run.resolvedWorkspace.unusedSavedFolder).toBeUndefined();
        results.push([first, next].map(({ executionWorkspace: used, resolvedWorkspace: source }) => normal({
          cwd: used.cwd, strategy: used.strategy, source: source.source, base: source.cwd, warnings: [...used.warnings, ...source.warnings] })));
      }
      expect(results[1]).toEqual(results[0]);
    }, 90_000);
  });

  const others: Array<[string, boolean, (base: Base) => Promise<unknown> | unknown]> = [
    ["a saved folder for worktrees", true, ({ input }) => { (input.config.mergedConfig.workspaceStrategy as Record<string, unknown>).worktreeParentDir = path.join(home, "trees"); }],
    ["a repository on the server as the project's source", false, async ({ input, source }) => {
      await db.update(projectWorkspaces).set({ repoUrl: source }).where(eq(projectWorkspaces.projectId, input.task.issueRef!.projectId!)); }],
    ["a repository on the server, in its own worktree", true, async ({ input, source }) => {
      await db.update(projectWorkspaces).set({ repoUrl: source }).where(eq(projectWorkspaces.projectId, input.task.issueRef!.projectId!)); }],
    ["a saved setup command", true, ({ input }) => { (input.config.mergedConfig.workspaceStrategy as Record<string, unknown>).provisionCommand = "true"; }],
  ];
  it.each(others)("continues an earlier task with %s", async (_name, isolated, change) => {
    const base = await earlierTask(isolated, change);
    hosted = true;
    await reuse(base.input, base.workspace);
    await continues(base);
  }, 90_000);
});
