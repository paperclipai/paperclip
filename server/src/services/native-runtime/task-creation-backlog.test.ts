import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  authUsers,
  companyMemberships,
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  environments,
  heartbeatRuns,
  issues,
  plugins,
  principalPermissionGrants,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createPluginWorkspaceFixture } from "../../__tests__/helpers/plugin-workspaces.js";
import { conflict } from "../../errors.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { issueRoutes } from "../../routes/issues.js";
import { documentService } from "../documents.js";
import { environmentService } from "../environments.js";
import { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { resolveExecutionWorkspaceMode } from "../execution-workspace-policy.js";
import { heartbeatService } from "../heartbeat.js";
import { selectHeartbeatEnvironment } from "../heartbeat/environment-selection.js";
import { prepareHeartbeatWorkspace } from "../heartbeat/workspace-preparation.js";
import { createHeartbeatWorkspaceResolver } from "../heartbeat/workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueService } from "../issues.js";
import { effectiveProjectWorkspacePolicy, sourcelessProjectWorkspacePolicy } from "../project-workspace-provider.js";
import { workspaceOperationService } from "../workspace-operations.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

describe("runner backlog task creation", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("runner-backlog-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(conversation: boolean) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Backlog", issuePrefix: `B${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Planner", role: "ceo", status: "active", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Coordinate", status: "in_progress", assigneeAgentId: agentId, conversationAgentId: conversation ? agentId : null, conversationUserId: conversation ? "operator" : null, conversationState: conversation ? "active" : null });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId, invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const enqueueWakeup = vi.fn().mockResolvedValue(null);
    const binding = { companyId, agentId, issueId, runId, enqueueWakeup };
    return { companyId, agentId, issueId, runId, binding, enqueueWakeup, authority: new PaperclipRunnerToolAuthority(db, binding) };
  }

  it("never repeats a completed or uncertain workspace mutation and fences replay", async () => {
    const f = await fixture(false);
    const root = await mkdtemp(join(tmpdir(), "dot-workspace-receipt-"));
    await db.update(agents).set({ adapterConfig: { provider: "openai_dot", dotWorkspaceAccess: true } }).where(eq(agents.id, f.agentId));
    const authority = new PaperclipRunnerToolAuthority(db, { ...f.binding, workspaceRoot: root, workspaceBridge: true });
    try {
      const call = { tool: "workspace_write", callId: "write-once", arguments: { path: "report.txt", text: "first", expectedSha256: null } };
      const receipt = await authority.execute(call);
      await writeFile(join(root, "report.txt"), "later edit");
      expect(await authority.execute(call)).toEqual(receipt);
      expect(await readFile(join(root, "report.txt"), "utf8")).toBe("later edit");
      await expect(authority.execute({ ...call, arguments: { ...call.arguments, text: "changed" } })).rejects.toThrow("reused");

      const uncertain = { tool: "workspace_write", callId: "lost-after-reservation", arguments: { path: "uncertain.txt", text: "must not run", expectedSha256: null } };
      const key = createHash("sha256").update(uncertain.callId).digest("hex");
      const digest = createHash("sha256").update(JSON.stringify({ arguments: { expectedSha256: null, path: uncertain.arguments.path, text: uncertain.arguments.text }, tool: uncertain.tool })).digest("hex");
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      await db.update(heartbeatRuns).set({ resultJson: { ...run!.resultJson, bridgeToolReceipts: { ...((run!.resultJson as any)?.bridgeToolReceipts ?? {}), [key]: { digest, tool: uncertain.tool, state: "pending" } } } }).where(eq(heartbeatRuns.id, f.runId));
      expect(await authority.execute(uncertain)).toMatchObject({ outcome: "unknown" });
      await expect(readFile(join(root, "uncertain.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await db.update(agents).set({ adapterConfig: { provider: "openai_dot", dotWorkspaceAccess: false } }).where(eq(agents.id, f.agentId));
      await expect(authority.execute(call)).rejects.toThrow("disabled");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("creates and reassigns human tasks with company membership and retry checks", async () => {
    const f = await fixture(false), userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: userId + "@test.example", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    const call = { tool: "create_task", callId: "hello-owner", arguments: { idempotencyKey: "hello-owner", title: "hello", assigneeUserId: userId } };
    const receipt = await f.authority.execute(call) as { task: { id: string } };
    expect(receipt).toMatchObject({ scheduledWakeIds: [], task: { assigneeActorId: null, assigneeUserId: userId } });
    expect(await f.authority.execute(call)).toEqual(receipt);
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
    expect(await f.authority.execute({ tool: "list_people", callId: "people", arguments: {} })).toMatchObject([{ id: userId, name: "Owner", role: "owner" }]);
    await expect(f.authority.execute({ ...call, arguments: { ...call.arguments, idempotencyKey: "foreign", assigneeUserId: "foreign-person" } })).rejects.toThrow();
    await expect(f.authority.execute({ ...call, arguments: { ...call.arguments, assigneeActorId: f.agentId } })).rejects.toThrow("Choose one");
    const [human] = await db.select().from(issues).where(eq(issues.id, receipt.task.id));
    const reassign = { tool: "reassign_task", callId: "back-to-agent", arguments: { taskId: human!.id, assigneeActorId: f.agentId,
      expectedAssigneeActorId: null, expectedAssigneeUserId: userId, expectedStatusVersion: human!.statusVersion, reason: "Agent will help", idempotencyKey: "back-to-agent" } };
    await f.authority.execute(reassign);
    const [assigned] = await db.select().from(issues).where(eq(issues.id, human!.id));
    expect(assigned).toMatchObject({ assigneeAgentId: f.agentId, assigneeUserId: null });
    await f.authority.execute({ tool: "reassign_task", callId: "back-to-person", arguments: { taskId: human!.id, assigneeActorId: null, assigneeUserId: userId,
      expectedAssigneeActorId: f.agentId, expectedStatusVersion: assigned!.statusVersion, reason: "Owner takes over", idempotencyKey: "back-to-person" } });
    expect((await db.select().from(issues).where(eq(issues.id, human!.id)))[0]).toMatchObject({ assigneeAgentId: null, assigneeUserId: userId });
  });

  it("returns the committed task and skipped wake when the assignee is paused", async () => {
    const f = await fixture(false);
    const [assignee] = await db.insert(agents).values({
      companyId: f.companyId, name: "Reviewer", role: "general", status: "paused", adapterType: "paperclip_runner",
    }).returning();
    await db.insert(principalPermissionGrants).values({
      companyId: f.companyId, principalType: "agent", principalId: f.agentId, permissionKey: "tasks:assign",
    });
    f.enqueueWakeup.mockImplementation(heartbeatService(db).wakeup);
    const call = { tool: "create_task", callId: "delegate", arguments: {
      idempotencyKey: "delegate", title: "Review", assigneeActorId: assignee!.id,
    } };
    const receipt = await f.authority.execute(call) as { task: { id: string } };
    expect(receipt).toMatchObject({ disposition: "applied", task: { status: "todo", assigneeActorId: assignee!.id },
      scheduledWakeIds: [], wake: { status: "skipped", reason: "agent.not_invokable" } });
    await expect(f.authority.execute({ ...call, callId: "retry" })).resolves.toEqual(receipt);
    expect(await db.select().from(issues).where(eq(issues.parentId, f.issueId))).toMatchObject([
      { id: receipt.task.id, assigneeAgentId: assignee!.id, status: "todo", executionRunId: null },
    ]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, assignee!.id)))
      .toContainEqual(expect.objectContaining({ status: "skipped", reason: "agent.not_invokable", runId: null,
        idempotencyKey: `created-child:${receipt.task.id}` }));
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, assignee!.id))).toHaveLength(0);
  });

  it.each([
    conflict("Agent is not invokable in its current state", { reason: "pending_approval" }), new Error("Queue unavailable"),
  ])("propagates other wake errors after task creation: %s", async error => {
    const f = await fixture(false);
    f.enqueueWakeup.mockRejectedValue(error);
    await expect(f.authority.execute({ tool: "create_task", callId: "conflict", arguments: {
      idempotencyKey: "conflict", title: "Review",
    } })).rejects.toBe(error);
  });

  it.each([false, true])("persists the plan without waking an assigned backlog task (conversation=%s)", async conversation => {
    const f = await fixture(conversation);
    const call = { tool: "create_task", callId: "save-later", arguments: { idempotencyKey: "save-later", title: "Plan for later", status: "backlog", initialPlan: "1. Check status.\n2. Save the plan.\n3. Confirm creation." } };
    const receipt = await f.authority.execute(call) as { task: { id: string } };
    expect(receipt).toMatchObject({ scheduledWakeIds: [], task: { status: "backlog", assigneeActorId: f.agentId, parentId: conversation ? null : f.issueId } });
    const [task] = await db.select().from(issues).where(eq(issues.id, receipt.task.id));
    expect(task).toMatchObject({ status: "backlog", executionRunId: null, startedAt: null });
    expect(await documentService(db).getIssueDocumentByKey(task!.id, "plan")).toMatchObject({ body: call.arguments.initialPlan });
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
    await expect(f.authority.execute({ ...call, callId: "retry" })).resolves.toEqual(receipt);

    const replacement = randomUUID();
    await db.insert(heartbeatRuns).values({ id: replacement, companyId: f.companyId, agentId: f.agentId, status: "running", runtimeMode: "native", nativeIssueId: f.issueId, invocationSource: "assignment", triggerDetail: "system" });
    await db.update(issues).set({ executionRunId: replacement }).where(eq(issues.id, f.issueId));
    await expect(new PaperclipRunnerToolAuthority(db, { ...f.binding, runId: replacement }).execute(call)).resolves.toMatchObject({ task: { id: task!.id, status: "backlog" }, scheduledWakeIds: [] });
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
    const events = await db.select().from(activityLog).where(and(eq(activityLog.entityId, task!.id), eq(activityLog.action, "issue.created")));
    expect(events).toHaveLength(1);
    expect(events[0]!.details).toMatchObject({ status: "backlog" });
  });

  it.each(["todo", "done"])("keeps an explicit backlog hold with a %s prerequisite", async status => {
    const f = await fixture(true);
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Prerequisite", status });
    const receipt = await f.authority.execute({ tool: "create_task", callId: "held", arguments: { idempotencyKey: "held", title: "Held task", status: "backlog", blockedByTaskIds: [blockerId] } }) as { task: { id: string } };
    expect(receipt).toMatchObject({ task: { status: "backlog" }, scheduledWakeIds: [] });
    expect(await issueService(db).getRelationSummaries(receipt.task.id)).toMatchObject({ blockedBy: [expect.objectContaining({ id: blockerId })] });
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "done", "blocked", null])("rejects unsupported initial status %s before mutation", async status => {
    const f = await fixture(true);
    await expect(f.authority.execute({ tool: "create_task", callId: "invalid", arguments: { idempotencyKey: "invalid", title: "Invalid", status } })).rejects.toThrow();
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toHaveLength(1);
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
  });

  async function crossStorageDelegationFixture() {
    const storage = await createPluginWorkspaceFixture(db);
    const { companyId, pluginId } = storage;
    const [pluginRow] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
    await db.update(plugins).set({
      manifestJson: {
        ...pluginRow!.manifestJson,
        displayName: "Agent computers",
        capabilities: [...pluginRow!.manifestJson.capabilities, "environment.drivers.register"],
        environmentDrivers: [{
          driverKey: "tasks",
          supportsTasks: true,
          freshWorkspaceVersion: 1,
          displayName: "Agent Computer",
          configSchema: { type: "object", properties: {} },
        }],
      },
    }).where(eq(plugins.id, pluginId));

    const suffix = randomUUID().slice(0, 8);
    const [computerEnv, sandboxEnv] = await db.insert(environments).values([
      {
        name: `Paperclip Computer ${suffix}`,
        driver: "plugin",
        status: "active",
        config: { pluginKey: pluginRow!.pluginKey, driverKey: "tasks", driverConfig: {} },
      },
      {
        name: `Paperclip Sandbox ${suffix}`,
        driver: "sandbox",
        status: "active",
        config: { provider: "daytona", snapshot: "snap-1" },
      },
    ]).returning();

    const [pluginAgent, pluginPeerAgent, sandboxAgent, dotAgent] = await db.insert(agents).values([
      {
        companyId,
        name: "Computer Worker",
        role: "general",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: computerEnv!.id,
      },
      {
        companyId,
        name: "Computer Peer",
        role: "general",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: computerEnv!.id,
      },
      {
        companyId,
        name: "Sandbox Coordinator",
        role: "general",
        status: "active",
        adapterType: "paperclip_runner",
        defaultEnvironmentId: sandboxEnv!.id,
      },
      {
        companyId,
        name: "External Bot",
        role: "general",
        status: "active",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "openai_dot" },
        defaultEnvironmentId: sandboxEnv!.id,
      },
    ]).returning();

    await db.insert(principalPermissionGrants).values([
      { companyId, principalType: "agent", principalId: pluginAgent!.id, permissionKey: "tasks:assign" },
      { companyId, principalType: "agent", principalId: sandboxAgent!.id, permissionKey: "tasks:assign" },
    ]);

    const [coreProject, sourcelessPluginProject] = await db.insert(projects).values([
      {
        companyId,
        name: "Core Repository",
        status: "in_progress",
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "isolated_workspace",
          workspaceStrategy: { type: "git_worktree" },
        },
      },
      {
        companyId,
        name: "Administrative Instance",
        status: "in_progress",
        executionWorkspacePolicy: {
          enabled: true,
          storageProviderPluginId: pluginId,
        },
      },
    ]).returning();

    const [coreWorkspace] = await db.insert(projectWorkspaces).values({
      companyId,
      projectId: coreProject!.id,
      name: "Core Git Repo",
      sourceType: "git_repo",
      repoUrl: "https://github.com/example/core.git",
      isPrimary: true,
    }).returning();

    const [adminRootIssue] = await db.insert(issues).values({
      companyId,
      projectId: sourcelessPluginProject!.id,
      title: "Hourly follow-up root",
      status: "in_progress",
      assigneeAgentId: sandboxAgent!.id,
    }).returning();

    const [pluginParentIssue, coreParentIssue] = await db.insert(issues).values([
      {
        companyId,
        parentId: adminRootIssue!.id,
        projectId: storage.input.projectId,
        projectWorkspaceId: storage.input.projectWorkspaceId,
        title: "Plugin repo repair",
        status: "in_progress",
        assigneeAgentId: pluginAgent!.id,
        createdByUserId: "user-1",
        executionWorkspaceSettings: { mode: "isolated_workspace" },
      },
      {
        companyId,
        projectId: coreProject!.id,
        projectWorkspaceId: coreWorkspace!.id,
        title: "Core repo repair",
        status: "in_progress",
        assigneeAgentId: sandboxAgent!.id,
        executionWorkspaceSettings: { mode: "isolated_workspace" },
      },
    ]).returning();

    const [pluginRun, coreRun] = await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId: pluginAgent!.id,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: pluginParentIssue!.id,
        invocationSource: "assignment",
        triggerDetail: "system",
        contextSnapshot: { issueId: pluginParentIssue!.id },
      },
      {
        companyId,
        agentId: sandboxAgent!.id,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: coreParentIssue!.id,
        invocationSource: "assignment",
        triggerDetail: "system",
        contextSnapshot: { issueId: coreParentIssue!.id },
      },
    ]).returning();

    await db.update(issues).set({ executionRunId: pluginRun!.id }).where(eq(issues.id, pluginParentIssue!.id));
    await db.update(issues).set({ executionRunId: coreRun!.id }).where(eq(issues.id, coreParentIssue!.id));

    return {
      companyId,
      pluginId,
      pluginProjectId: storage.input.projectId,
      pluginWorkspaceId: storage.input.projectWorkspaceId,
      coreProjectId: coreProject!.id,
      coreWorkspaceId: coreWorkspace!.id,
      sourcelessPluginProjectId: sourcelessPluginProject!.id,
      computerEnv: computerEnv!,
      sandboxEnv: sandboxEnv!,
      pluginAgent: pluginAgent!,
      pluginPeerAgent: pluginPeerAgent!,
      sandboxAgent: sandboxAgent!,
      dotAgent: dotAgent!,
      adminRootIssue: adminRootIssue!,
      pluginParentIssue: pluginParentIssue!,
      pluginRunId: pluginRun!.id,
      coreParentIssue: coreParentIssue!,
      pluginAuthority: new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId: pluginAgent!.id,
        issueId: pluginParentIssue!.id,
        runId: pluginRun!.id,
        enqueueWakeup: vi.fn().mockResolvedValue({ id: randomUUID() }),
      }),
      coreAuthority: new PaperclipRunnerToolAuthority(db, {
        companyId,
        agentId: sandboxAgent!.id,
        issueId: coreParentIssue!.id,
        runId: coreRun!.id,
        enqueueWakeup: vi.fn().mockResolvedValue({ id: randomUUID() }),
      }),
      workers: storage.workers,
    };
  }

  async function runHeartbeatWorkspaceAdmissionProbe(input: {
    issueId: string;
    agent: typeof agents.$inferSelect;
    workers: Awaited<ReturnType<typeof createPluginWorkspaceFixture>>["workers"];
  }) {
    const [task] = await db.select().from(issues).where(eq(issues.id, input.issueId));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: task!.companyId,
      agentId: input.agent.id,
      issueId: task!.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "legacy",
    }).returning();
    const [project] = task!.projectId
      ? await db.select().from(projects).where(eq(projects.id, task!.projectId))
      : [];
    const projectWorkspacesForTask = task!.projectId
      ? await db.select().from(projectWorkspaces).where(eq(projectWorkspaces.projectId, task!.projectId))
      : [];
    const hasWorkspace = projectWorkspacesForTask.some(w => Boolean(w.cwd?.trim() || w.repoUrl?.trim()));
    const hasGitSource = projectWorkspacesForTask.some(w => Boolean(w.repoUrl?.trim()));
    const executionProjectId = task!.workspaceSelection?.selection.kind === "task_directory"
      ? null
      : (task!.projectWorkspaceId ? task!.projectId : (hasWorkspace ? task!.projectId : null));
    const workspacePolicyContext = executionProjectId
      ? { hasWorkspace, hasGitSource, executionWorkspacePolicy: project?.executionWorkspacePolicy }
      : (!task!.workspaceSelection && !task!.projectWorkspaceId && project
          ? { hasWorkspace, hasGitSource, executionWorkspacePolicy: project.executionWorkspacePolicy }
          : null);
    const projectExecutionWorkspacePolicy = workspacePolicyContext?.hasWorkspace
      ? await effectiveProjectWorkspacePolicy(db, task!.companyId, workspacePolicyContext.executionWorkspacePolicy, workspacePolicyContext.hasGitSource)
      : sourcelessProjectWorkspacePolicy(workspacePolicyContext?.executionWorkspacePolicy);

    const settingsSvc = instanceSettingsService(db);
    const envsSvc = environmentService(db);
    const execWorkspacesSvc = executionWorkspaceService(db);
    const envOrchestrator = environmentRunOrchestrator(db);
    const stoppedAfterAdmission = new Error("reached_environment_acquire");
    vi.spyOn(envOrchestrator, "acquireForRun").mockRejectedValue(stoppedAfterAdmission);

    const requestedMode = resolveExecutionWorkspaceMode({
      projectPolicy: projectExecutionWorkspacePolicy,
      issueSettings: null,
      legacyUseProjectWorkspace: null,
    });
    const context: Record<string, unknown> = { issueId: task!.id, ...(task!.projectId ? { projectId: task!.projectId } : {}) };
    const selected = await selectHeartbeatEnvironment(db, {
      run: run!,
      agent: input.agent,
      task: {
        issueRef: task!,
        issueContext: task!,
        issueId: task!.id,
        context,
        executionProjectId,
        workspaceProjectContext: executionProjectId ? { hasWorkspace } : null,
        boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: Boolean(task!.projectWorkspaceId),
        taskWorkspaceIntent: task!.workspaceSelection,
        responsibleUserId: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: requestedMode,
        isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy,
        issueExecutionWorkspaceSettings: null,
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: {
        executionWorkspacesSvc: execWorkspacesSvc,
        environmentsSvc: envsSvc,
        instanceSettings: settingsSvc,
        findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: async () => null,
      },
    });
    selected.resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled = true;

    const prevEphemeral = process.env.PAPERCLIP_EPHEMERAL_SERVER;
    const prevDbUrl = process.env.DATABASE_URL;
    const prevStorage = process.env.PAPERCLIP_STORAGE_PROVIDER;
    const prevMasterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    process.env.PAPERCLIP_EPHEMERAL_SERVER = "true";
    process.env.DATABASE_URL = temporary.connectionString;
    process.env.PAPERCLIP_STORAGE_PROVIDER = "s3";
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = "delegated-task-storage-test-key";
    try {
      await prepareHeartbeatWorkspace(db, {
        run: run!,
        agent: input.agent,
        task: {
          issueRef: task!,
          issueId: task!.id,
          wasIssueAssignee: true,
          context,
          responsibleUserId: null,
          previousSessionParams: null,
          workspaceSelection: task!.workspaceSelection,
        },
        policy: {
          trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
          isolatedWorkspacesEnabled: true,
          effectiveExecutionWorkspaceMode: selected.effectiveExecutionWorkspaceMode,
          requestedExecutionWorkspaceMode: requestedMode,
          useIsolatedTaskDirectory: selected.useIsolatedTaskDirectory,
          nativeChatWorkspaceScope: selected.nativeChatWorkspaceScope,
          projectExecutionWorkspacePolicy,
          issueExecutionWorkspaceSettings: null,
          environmentExecutionWorkspaceSettings: null,
          executionPolicy: selected.executionPolicy,
        },
        environment: selected,
        config: { mergedConfig: {}, configSnapshot: null, secretManifest: [] },
        reuse: {
          requestedShouldReuseExisting: selected.requestedShouldReuseExisting,
          existingExecutionWorkspace: selected.existingExecutionWorkspace,
          reusableExistingExecutionWorkspace: selected.reusableExistingExecutionWorkspace,
          workspaceReuseRequest: selected.workspaceReuseRequest,
          nativeRecoveryExecutionWorkspaceId: selected.nativeRecoveryExecutionWorkspaceId,
          persistedNativeExecutionInput: null,
          isDotRun: selected.isDotRun,
          runOptions: {},
        },
        services: {
          workspaceWorkers: input.workers,
          envOrchestrator,
          executionWorkspacesSvc: execWorkspacesSvc,
          workspaceOperationsSvc: workspaceOperationService(db),
          ...createHeartbeatWorkspaceResolver(db),
          appendRunEvent: vi.fn(),
        },
        controllerLease: { assertOwned: vi.fn(async () => {}) },
        nativeRunnerPreparationSpans: [],
      });
    } catch (error) {
      if (error !== stoppedAfterAdmission) throw error;
    } finally {
      vi.restoreAllMocks();
      if (prevEphemeral === undefined) delete process.env.PAPERCLIP_EPHEMERAL_SERVER; else process.env.PAPERCLIP_EPHEMERAL_SERVER = prevEphemeral;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDbUrl;
      if (prevStorage === undefined) delete process.env.PAPERCLIP_STORAGE_PROVIDER; else process.env.PAPERCLIP_STORAGE_PROVIDER = prevStorage;
      if (prevMasterKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY; else process.env.PAPERCLIP_SECRETS_MASTER_KEY = prevMasterKey;
    }
  }

  it.each([undefined, null] as const)(
    "uses a task directory instead of inheriting incompatible plugin project storage when projectId is %s",
    async omittedProjectId => {
      const f = await crossStorageDelegationFixture();
      const key = `plugin-to-sandbox-${String(omittedProjectId)}`;
      const receipt = await f.pluginAuthority.execute({
        tool: "create_task",
        callId: key,
        arguments: {
          idempotencyKey: key,
          title: "Return coordination thread to in_review",
          assigneeActorId: f.sandboxAgent.id,
          ...(omittedProjectId === null ? { projectId: null } : {}),
        },
      }) as { task: { id: string; projectId: string | null } };

      const [created] = await db.select().from(issues).where(eq(issues.id, receipt.task.id));
      await expect(runHeartbeatWorkspaceAdmissionProbe({
        issueId: created!.id,
        agent: f.sandboxAgent,
        workers: f.workers,
      })).resolves.toBeUndefined();
      expect(created).toMatchObject({
        parentId: f.adminRootIssue.id,
        projectId: f.pluginProjectId,
        projectWorkspaceId: null,
        workspaceSelection: {
          version: 1,
          source: "task_default",
          selection: { kind: "task_directory" },
        },
      });
    },
  );

  it("uses a task directory instead of inheriting incompatible Core project storage for a storage-plugin assignee", async () => {
    const f = await crossStorageDelegationFixture();
    const receipt = await f.coreAuthority.execute({
      tool: "create_task",
      callId: "core-to-plugin",
      arguments: {
        idempotencyKey: "core-to-plugin",
        title: "Follow up on coordination task",
        assigneeActorId: f.pluginAgent.id,
      },
    }) as { task: { id: string } };

    const [created] = await db.select().from(issues).where(eq(issues.id, receipt.task.id));
    expect(created).toMatchObject({
      projectId: f.coreProjectId,
      projectWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    });
    await expect(runHeartbeatWorkspaceAdmissionProbe({
      issueId: created!.id,
      agent: f.pluginAgent,
      workers: f.workers,
    })).resolves.toBeUndefined();
  });

  it("rejects an explicit projectId whose workspace storage cannot serve the assigned agent environment", async () => {
    const f = await crossStorageDelegationFixture();
    const beforeCount = (await db.select().from(issues).where(eq(issues.companyId, f.companyId))).length;

    await expect(f.pluginAuthority.execute({
      tool: "create_task",
      callId: "explicit-plugin-to-sandbox",
      arguments: {
        idempotencyKey: "explicit-plugin-to-sandbox",
        title: "Explicit incompatible plugin project",
        projectId: f.pluginProjectId,
        assigneeActorId: f.sandboxAgent.id,
      },
    })).rejects.toMatchObject({
      status: 409,
      details: { code: "project_environment_incompatible" },
    });

    await expect(f.coreAuthority.execute({
      tool: "create_task",
      callId: "explicit-core-to-plugin",
      arguments: {
        idempotencyKey: "explicit-core-to-plugin",
        title: "Explicit incompatible core project",
        projectId: f.coreProjectId,
        assigneeActorId: f.pluginAgent.id,
      },
    })).rejects.toMatchObject({
      status: 409,
      details: { code: "project_environment_incompatible" },
    });

    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toHaveLength(beforeCount);
  });

  it("preserves repository workspace inheritance for compatible peers, sourceless projects, and external bots", async () => {
    const f = await crossStorageDelegationFixture();

    const peerReceipt = await f.pluginAuthority.execute({
      tool: "create_task",
      callId: "same-storage-peer",
      arguments: {
        idempotencyKey: "same-storage-peer",
        title: "Compatible peer work",
        assigneeActorId: f.pluginPeerAgent.id,
      },
    }) as { task: { id: string } };
    const [peerTask] = await db.select().from(issues).where(eq(issues.id, peerReceipt.task.id));
    expect(peerTask).toMatchObject({
      projectId: f.pluginProjectId,
      projectWorkspaceId: f.pluginWorkspaceId,
    });

    const sourcelessReceipt = await f.pluginAuthority.execute({
      tool: "create_task",
      callId: "sourceless-explicit",
      arguments: {
        idempotencyKey: "sourceless-explicit",
        title: "Sourceless administrative project task",
        projectId: f.sourcelessPluginProjectId,
        assigneeActorId: f.sandboxAgent.id,
      },
    }) as { task: { id: string } };
    const [sourcelessTask] = await db.select().from(issues).where(eq(issues.id, sourcelessReceipt.task.id));
    expect(sourcelessTask).toMatchObject({
      projectId: f.sourcelessPluginProjectId,
      projectWorkspaceId: null,
    });

    const dotReceipt = await f.pluginAuthority.execute({
      tool: "create_task",
      callId: "external-bot-explicit",
      arguments: {
        idempotencyKey: "external-bot-explicit",
        title: "Controller-only external bot task",
        projectId: f.pluginProjectId,
        assigneeActorId: f.dotAgent.id,
      },
    }) as { task: { id: string } };
    const [dotTask] = await db.select().from(issues).where(eq(issues.id, dotReceipt.task.id));
    expect(dotTask).toMatchObject({
      projectId: f.pluginProjectId,
      assigneeAgentId: f.dotAgent.id,
    });
  });

  it("applies the same storage compatibility rules on agent HTTP issue and child creation routes", async () => {
    const f = await crossStorageDelegationFixture();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId: f.pluginAgent.id,
        companyId: f.companyId,
        source: "agent_jwt",
        runId: f.pluginRunId,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);

    const inheritedChild = await request(app)
      .post(`/api/issues/${f.pluginParentIssue.id}/children`)
      .send({
        title: "HTTP child across incompatible storage",
        assigneeAgentId: f.sandboxAgent.id,
        projectWorkspaceId: null,
        executionWorkspaceId: null,
        executionWorkspaceSettings: { mode: "isolated_workspace" },
      });
    expect(inheritedChild.status, JSON.stringify(inheritedChild.body)).toBe(201);
    const [storedInheritedChild] = await db.select().from(issues).where(eq(issues.id, inheritedChild.body.id));
    expect(storedInheritedChild).toMatchObject({
      projectId: f.pluginProjectId,
      projectWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    });

    const inheritedViaRootRoute = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "HTTP parentId follow-up across incompatible storage",
        parentId: f.pluginParentIssue.id,
        assigneeAgentId: f.sandboxAgent.id,
        projectWorkspaceId: null,
        executionWorkspaceId: null,
      });
    expect(inheritedViaRootRoute.status, JSON.stringify(inheritedViaRootRoute.body)).toBe(201);
    const [storedViaRootRoute] = await db.select().from(issues).where(eq(issues.id, inheritedViaRootRoute.body.id));
    expect(storedViaRootRoute).toMatchObject({
      projectId: f.pluginProjectId,
      projectWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    });

    const explicitIncompatible = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "HTTP explicit incompatible project",
        projectId: f.pluginProjectId,
        projectWorkspaceId: null,
        executionWorkspaceId: null,
        assigneeAgentId: f.sandboxAgent.id,
      });
    expect(explicitIncompatible.status).toBe(409);
    expect(explicitIncompatible.body).toMatchObject({
      details: { code: "project_environment_incompatible" },
    });

    const selfPluginTask = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "HTTP own plugin repo task",
        projectId: f.pluginProjectId,
        assigneeAgentId: f.pluginAgent.id,
      });
    expect(selfPluginTask.status, JSON.stringify(selfPluginTask.body)).toBe(201);

    const incompatiblePatchReassign = await request(app)
      .patch(`/api/issues/${selfPluginTask.body.id}`)
      .set("X-Paperclip-Run-Id", f.pluginRunId)
      .send({
        assigneeAgentId: f.sandboxAgent.id,
      });
    expect(incompatiblePatchReassign.status, JSON.stringify(incompatiblePatchReassign.body)).toBe(409);
    expect(incompatiblePatchReassign.body).toMatchObject({
      details: { code: "project_environment_incompatible" },
    });

    const validMoveAndReassign = await request(app)
      .patch(`/api/issues/${selfPluginTask.body.id}`)
      .set("X-Paperclip-Run-Id", f.pluginRunId)
      .send({
        projectId: f.coreProjectId,
        assigneeAgentId: f.sandboxAgent.id,
      });
    expect(validMoveAndReassign.status, JSON.stringify(validMoveAndReassign.body)).toBe(200);
    const [reconciledMoved] = await db.select().from(issues).where(eq(issues.id, selfPluginTask.body.id));
    expect(reconciledMoved).toMatchObject({
      projectId: f.coreProjectId,
      projectWorkspaceId: f.coreWorkspaceId,
      assigneeAgentId: f.sandboxAgent.id,
    });

    const explicitSourceTask = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "HTTP explicit plugin workspace source task",
        projectId: f.pluginProjectId,
        assigneeAgentId: f.pluginAgent.id,
      });
    expect(explicitSourceTask.status, JSON.stringify(explicitSourceTask.body)).toBe(201);
    await db.update(issues).set({
      workspaceSelection: {
        version: 1,
        source: "explicit",
        selection: {
          kind: "configured_source",
          projectWorkspaceId: f.pluginWorkspaceId,
          mode: "managed_isolated",
        },
      },
    }).where(eq(issues.id, explicitSourceTask.body.id));

    const explicitSourceMoveReassign = await request(app)
      .patch(`/api/issues/${explicitSourceTask.body.id}`)
      .set("X-Paperclip-Run-Id", f.pluginRunId)
      .send({
        projectId: f.coreProjectId,
        assigneeAgentId: f.sandboxAgent.id,
      });
    expect(explicitSourceMoveReassign.status, JSON.stringify(explicitSourceMoveReassign.body)).toBe(409);
    expect(explicitSourceMoveReassign.body).toMatchObject({
      details: { code: "project_environment_incompatible" },
    });

    const taskDirPluginTask = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "HTTP task-directory task in plugin project",
        projectId: f.pluginProjectId,
        assigneeAgentId: f.pluginAgent.id,
      });
    expect(taskDirPluginTask.status, JSON.stringify(taskDirPluginTask.body)).toBe(201);
    await db.update(issues).set({
      projectWorkspaceId: null,
      executionWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    }).where(eq(issues.id, taskDirPluginTask.body.id));

    const unchangedWorkspaceIdsHandoff = await request(app)
      .patch(`/api/issues/${taskDirPluginTask.body.id}`)
      .set("X-Paperclip-Run-Id", f.pluginRunId)
      .send({
        projectWorkspaceId: null,
        executionWorkspaceId: null,
        assigneeAgentId: f.sandboxAgent.id,
      });
    expect(unchangedWorkspaceIdsHandoff.status, JSON.stringify(unchangedWorkspaceIdsHandoff.body)).toBe(200);
    const [handedOffTaskDir] = await db.select().from(issues).where(eq(issues.id, taskDirPluginTask.body.id));
    expect(handedOffTaskDir).toMatchObject({
      assigneeAgentId: f.sandboxAgent.id,
      projectWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    });

    const [lowTrustPeerAgent] = await db.insert(agents).values({
      companyId: f.companyId,
      name: "Low-trust Computer Peer",
      role: "general",
      status: "active",
      adapterType: "paperclip_runner",
      defaultEnvironmentId: f.computerEnv.id,
      permissions: { trustPreset: "low_trust_review" },
    }).returning();
    const seededLowTrustCoreTaskId = randomUUID();
    const [seededLowTrustCoreTask] = await db.insert(issues).values({
      id: seededLowTrustCoreTaskId,
      companyId: f.companyId,
      projectId: f.coreProjectId,
      projectWorkspaceId: f.coreWorkspaceId,
      title: "Low-trust Core repo task",
      status: "todo",
      visibility: "private",
      privacyRootIssueId: seededLowTrustCoreTaskId,
      assigneeAgentId: f.pluginAgent.id,
      createdByUserId: "user-1",
      executionPolicy: {
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: {
            mode: "low_trust_review",
            projectIds: [f.coreProjectId],
            allowedAgentIds: [f.pluginAgent.id, lowTrustPeerAgent!.id],
          },
        },
      },
    }).returning();

    const unsavedSandboxEnvHandoff = await request(app)
      .patch(`/api/issues/${seededLowTrustCoreTask!.id}`)
      .set("X-Paperclip-Run-Id", f.pluginRunId)
      .send({
        assigneeAgentId: lowTrustPeerAgent!.id,
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
          environmentId: f.sandboxEnv.id,
        },
      });
    expect(unsavedSandboxEnvHandoff.status, JSON.stringify(unsavedSandboxEnvHandoff.body)).toBe(409);
    expect(unsavedSandboxEnvHandoff.body).toMatchObject({
      details: { code: "project_environment_incompatible" },
    });
  });

  it("evaluates the inherited repository source project rather than a moved parent projectId", async () => {
    const f = await crossStorageDelegationFixture();
    // Parent moved organizational projectId to Core Repository while retaining an explicit plugin workspace source.
    await db.update(issues).set({
      projectId: f.coreProjectId,
      projectWorkspaceId: f.pluginWorkspaceId,
      workspaceSelection: {
        version: 1,
        source: "explicit",
        selection: {
          kind: "configured_source",
          projectWorkspaceId: f.pluginWorkspaceId,
          mode: "managed_isolated",
        },
      },
    }).where(eq(issues.id, f.pluginParentIssue.id));

    const sandboxChildReceipt = await f.pluginAuthority.execute({
      tool: "create_task",
      callId: "moved-parent-to-sandbox",
      arguments: {
        idempotencyKey: "moved-parent-to-sandbox",
        title: "Sandbox child of moved parent",
        assigneeActorId: f.sandboxAgent.id,
      },
    }) as { task: { id: string } };
    const [sandboxChild] = await db.select().from(issues).where(eq(issues.id, sandboxChildReceipt.task.id));
    expect(sandboxChild).toMatchObject({
      projectId: f.coreProjectId,
      projectWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    });

    const pluginChildReceipt = await f.pluginAuthority.execute({
      tool: "create_task",
      callId: "moved-parent-to-plugin",
      arguments: {
        idempotencyKey: "moved-parent-to-plugin",
        title: "Plugin child of moved parent",
        assigneeActorId: f.pluginPeerAgent.id,
      },
    }) as { task: { id: string } };
    const [pluginChild] = await db.select().from(issues).where(eq(issues.id, pluginChildReceipt.task.id));
    expect(pluginChild).toMatchObject({
      projectId: f.coreProjectId,
      projectWorkspaceId: f.pluginWorkspaceId,
    });

    // Also exercise direct issueService.create() inheritance (via POST /companies/:companyId/issues with parentId).
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId: f.pluginAgent.id,
        companyId: f.companyId,
        source: "agent_jwt",
        runId: f.pluginRunId,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);

    const directSandbox = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "Direct create child for sandbox agent",
        parentId: f.pluginParentIssue.id,
        assigneeAgentId: f.sandboxAgent.id,
      });
    expect(directSandbox.status, JSON.stringify(directSandbox.body)).toBe(201);
    const [storedDirectSandbox] = await db.select().from(issues).where(eq(issues.id, directSandbox.body.id));
    expect(storedDirectSandbox).toMatchObject({
      projectId: f.coreProjectId,
      projectWorkspaceId: null,
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    });

    const directPlugin = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({
        title: "Direct create child for plugin agent",
        parentId: f.pluginParentIssue.id,
        assigneeAgentId: f.pluginPeerAgent.id,
      });
    expect(directPlugin.status, JSON.stringify(directPlugin.body)).toBe(201);
    const [storedDirectPlugin] = await db.select().from(issues).where(eq(issues.id, directPlugin.body.id));
    expect(storedDirectPlugin).toMatchObject({
      projectId: f.coreProjectId,
      projectWorkspaceId: f.pluginWorkspaceId,
    });
  });
});
