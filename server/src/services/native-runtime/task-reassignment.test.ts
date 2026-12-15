import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, and } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companyMemberships,
  companies,
  createDb,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  issueComments,
  plugins,
  projects,
  projectWorkspaces,
  runIdentityContexts,
} from "@paperclipai/db";
import { createPluginWorkspaceFixture } from "../../__tests__/helpers/plugin-workspaces.js";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { environmentService } from "../environments.js";
import { issueService } from "../issues.js";
import { inSupportSessionScope } from "@paperclipai/db/work-origin";
import { recordSupportSessionInput } from "../run-identity.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

describe("runner task reassignment", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startRecoveryPostgres("runner-reassign-");
    db = createDb(temporary.connectionString);
  }, 60_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture(status = "todo") {
    const companyId = randomUUID(), agentId = randomUUID(), nextId = randomUUID(), issueId = randomUUID(), targetId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Reassignment", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Manager", role: "ceo", status: "active", adapterType: "paperclip_runner" },
      { id: nextId, companyId, name: "Engineer", role: "engineer", status: "active", adapterType: "paperclip_runner" },
    ]);
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Coordinate", status: "in_progress", assigneeAgentId: agentId },
      { id: targetId, companyId, title: "Existing work", status, assigneeAgentId: agentId, description: "Keep the existing plan and context" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId, invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const stopTaskForReassignment = vi.fn().mockResolvedValue(undefined);
    const binding = { companyId, agentId, issueId, runId, enqueueWakeup, stopTaskForReassignment };
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const call = { tool: "reassign_task", callId: "handoff", arguments: { taskId: targetId, assigneeActorId: nextId, expectedAssigneeActorId: agentId, expectedStatusVersion: 0, reason: "Engineer owns implementation; retain the existing plan.", idempotencyKey: "handoff" } };
    const target = async () => (await db.select().from(issues).where(eq(issues.id, targetId)))[0]!;
    return { companyId, agentId, nextId, issueId, targetId, runId, authority, binding, call, target, enqueueWakeup, stopTaskForReassignment };
  }

  it("moves existing work once, persists context and audit, and dispatches a guarded wake", async () => {
    const f = await fixture();
    const receipt = await f.authority.execute(f.call);
    expect(await f.target()).toMatchObject({ assigneeAgentId: f.nextId, status: "todo", statusVersion: 1, description: "Keep the existing plan and context" });
    await expect(f.authority.execute({ ...f.call, callId: "retry" })).resolves.toEqual(receipt);
    expect(f.stopTaskForReassignment).toHaveBeenCalledTimes(1);
    expect(f.enqueueWakeup).toHaveBeenCalledWith(f.nextId, expect.objectContaining({ issueStateGuard: { statuses: ["todo"], assigneeAgentId: f.nextId, statusVersion: 1 } }));
    expect(f.enqueueWakeup.mock.calls[0]![1].idempotencyKey).toEqual(f.enqueueWakeup.mock.calls[1]![1].idempotencyKey);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "issue.reassigned")))).toHaveLength(1);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.targetId))).toHaveLength(1);
  });

  it.each([true, false])("hands work on with the run's current origin (answered by a support session: %s)", async (support) => {
    const f = await fixture();
    const [identity] = await db.insert(runIdentityContexts).values({ companyId: f.companyId, runId: f.runId, revision: 1, responsibleUserId: null,
      cause: "dispatch", correlationId: "dispatch", acceptedAt: new Date() }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: identity!.id }).where(eq(heartbeatRuns.id, f.runId));
    if (support) await recordSupportSessionInput(db, { companyId: f.companyId, runId: f.runId, inputId: randomUUID() });
    let wakeOrigin: boolean | undefined;
    f.enqueueWakeup.mockImplementation(async () => { wakeOrigin = inSupportSessionScope(); return { id: randomUUID() }; });
    await f.authority.execute(f.call);
    expect(wakeOrigin).toBe(support);
    // Every native call runs in the same scope, so a document save does too.
    const saves: boolean[] = [];
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementation(((...args: Parameters<typeof transaction>) => {
      saves.push(inSupportSessionScope());
      return transaction(...args);
    }) as never);
    await f.authority.execute({ tool: "write_document", callId: "save", arguments: {
      idempotencyKey: "save", key: "output", title: "Result", body: "Requested output", baseRevisionId: null } }).finally(() => spy.mockRestore());
    expect(new Set(saves)).toEqual(new Set([support]));
    expect((await f.target()).supportSession).toBe(support);
  });

  it("records human assignment fields for native creation and reassignment", async () => {
    const f = await fixture();
    const person = randomUUID();
    await db.insert(authUsers).values({ id: person, name: "Reviewer", email: `${person}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: person, status: "active", membershipRole: "operator" });
    await f.authority.execute({ ...f.call, arguments: { ...f.call.arguments, assigneeActorId: null, assigneeUserId: person } });
    const [reassigned] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.targetId), eq(activityLog.action, "issue.reassigned")));
    expect(reassigned).toMatchObject({ actorType: "agent", actorId: f.agentId, details: {
      previousAssigneeAgentId: f.agentId, previousAssigneeUserId: null,
      assigneeAgentId: null, assigneeUserId: person, changed: true,
    } });
    const created = await f.authority.execute({ tool: "create_task", callId: "human-child", arguments: {
      title: "Review result", assigneeUserId: person, idempotencyKey: "human-child",
    } }) as { task: { id: string } };
    const [creation] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, created.task.id), eq(activityLog.action, "issue.created")));
    expect(creation).toMatchObject({ actorType: "agent", actorId: f.agentId, details: { assigneeAgentId: null, assigneeUserId: person } });
  });

  it.each(["blocked", "backlog"])("preserves %s and does not wake work prematurely", async status => {
    const f = await fixture(status);
    await f.authority.execute(f.call);
    expect(await f.target()).toMatchObject({ assigneeAgentId: f.nextId, status });
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
  });

  it("replays across a replacement caller run without a second mutation", async () => {
    const f = await fixture();
    const receipt = await f.authority.execute(f.call);
    const replacement = randomUUID();
    await db.insert(heartbeatRuns).values({ id: replacement, companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.issueId, runtimeMode: "native", status: "running", invocationSource: "assignment", triggerDetail: "system" });
    await db.update(issues).set({ executionRunId: replacement }).where(eq(issues.id, f.issueId));
    await expect(new PaperclipRunnerToolAuthority(db, { ...f.binding, runId: replacement }).execute(f.call)).resolves.toEqual(receipt);
    expect((await f.target()).statusVersion).toBe(1);
  });

  it("repairs a dispatch failure by replaying the committed receipt", async () => {
    const f = await fixture();
    f.enqueueWakeup.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(f.authority.execute(f.call)).rejects.toThrow("queue unavailable");
    expect((await f.target()).assigneeAgentId).toBe(f.nextId);
    await f.authority.execute(f.call);
    expect(f.stopTaskForReassignment).toHaveBeenCalledTimes(1);
    expect(f.enqueueWakeup).toHaveBeenCalledTimes(2);
  });

  it("rejects key reuse with different input and stale ownership/version", async () => {
    const f = await fixture();
    await f.authority.execute(f.call);
    await expect(f.authority.execute({ ...f.call, arguments: { ...f.call.arguments, reason: "Changed intent" } })).rejects.toThrow("idempotency_conflict");
    await expect(f.authority.execute({ ...f.call, arguments: { ...f.call.arguments, idempotencyKey: "stale" } })).rejects.toThrow("reassignment_conflict");
  });

  it("stops active execution before transferring ownership", async () => {
    const f = await fixture("in_progress");
    const oldRun = randomUUID();
    await db.insert(heartbeatRuns).values({ id: oldRun, companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.targetId, runtimeMode: "native", status: "running", invocationSource: "assignment", triggerDetail: "system" });
    await db.update(issues).set({ executionRunId: oldRun, checkoutRunId: oldRun }).where(eq(issues.id, f.targetId));
    f.stopTaskForReassignment.mockImplementationOnce(async () => {
      expect((await f.target()).assigneeAgentId).toBe(f.agentId);
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, oldRun));
    });
    await f.authority.execute(f.call);
    expect(await f.target()).toMatchObject({ assigneeAgentId: f.nextId, status: "todo", executionRunId: null, checkoutRunId: null });
  });

  it("does not transfer ownership if stop fails or a new run races the stop", async () => {
    const f = await fixture();
    f.stopTaskForReassignment.mockRejectedValueOnce(new Error("stop failed"));
    await expect(f.authority.execute(f.call)).rejects.toThrow("stop failed");
    expect((await f.target()).assigneeAgentId).toBe(f.agentId);
    f.stopTaskForReassignment.mockImplementationOnce(async () => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status: "running", invocationSource: "assignment", triggerDetail: "system" });
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, f.targetId));
    });
    await expect(f.authority.execute(f.call)).rejects.toThrow("reassignment_conflict");
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["version", "caller", "stop-error"])("restores the prior owner after a cancelled handoff loses %s", async conflict => {
    const f = await fixture("in_progress");
    const oldRun = randomUUID();
    await db.insert(heartbeatRuns).values({ id: oldRun, companyId: f.companyId, agentId: f.agentId,
      nativeIssueId: f.targetId, status: "running", runtimeMode: "native", invocationSource: "assignment", triggerDetail: "system" });
    await db.update(issues).set({ executionRunId: oldRun }).where(eq(issues.id, f.targetId));
    f.stopTaskForReassignment.mockImplementationOnce(async () => {
      await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "issue_reassigned" }).where(eq(heartbeatRuns.id, oldRun));
      if (conflict === "version") await db.update(issues).set({ statusVersion: 1 }).where(eq(issues.id, f.targetId));
      if (conflict === "caller") await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.runId));
      if (conflict === "stop-error") throw new Error("stop acknowledgement failed after cancellation");
    });
    await expect(f.authority.execute(f.call)).rejects.toThrow();
    expect((await f.target()).assigneeAgentId).toBe(f.agentId);
    expect(f.enqueueWakeup).toHaveBeenCalledExactlyOnceWith(f.agentId, expect.objectContaining({
      payload: { issueId: f.targetId, mutation: "reassign_task_rollback", interruptedRunId: oldRun },
      issueStateGuard: { statuses: ["todo", "in_progress"], assigneeAgentId: f.agentId, statusVersion: conflict === "version" ? 1 : 0 },
    }));
  });

  it.each(["owner", "closed", "new-run"])("does not compensate over a newer %s decision", async conflict => {
    const f = await fixture("in_progress");
    const oldRun = randomUUID();
    await db.insert(heartbeatRuns).values({ id: oldRun, companyId: f.companyId, agentId: f.agentId,
      nativeIssueId: f.targetId, status: "running", runtimeMode: "native", invocationSource: "assignment", triggerDetail: "system" });
    await db.update(issues).set({ executionRunId: oldRun }).where(eq(issues.id, f.targetId));
    f.stopTaskForReassignment.mockImplementationOnce(async () => {
      await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "issue_reassigned" }).where(eq(heartbeatRuns.id, oldRun));
      const newRun = randomUUID();
      if (conflict === "new-run") await db.insert(heartbeatRuns).values({ id: newRun, companyId: f.companyId,
        agentId: f.agentId, status: "running", invocationSource: "assignment", triggerDetail: "system" });
      await db.update(issues).set(conflict === "owner" ? { assigneeAgentId: f.nextId, statusVersion: 1 }
        : conflict === "closed" ? { status: "done" } : { executionRunId: newRun }).where(eq(issues.id, f.targetId));
    });
    await expect(f.authority.execute(f.call)).rejects.toThrow();
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["done", "cancelled", "in_review"])("rejects %s before interrupting work", async status => {
    const f = await fixture(status);
    await expect(f.authority.execute(f.call)).rejects.toThrow("state_denied");
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
  });

  it("rejects conversations and the caller’s own task", async () => {
    const f = await fixture();
    await db.update(issues).set({ conversationAgentId: f.agentId, conversationUserId: "test-user", conversationState: "active", status: "in_progress" }).where(eq(issues.id, f.targetId));
    await expect(f.authority.execute(f.call)).rejects.toThrow("conversation_locked");
    await expect(f.authority.execute({ ...f.call, arguments: { ...f.call.arguments, taskId: f.issueId } })).rejects.toThrow("current_task");
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
  });

  it.each(["planning", "ask", "skill_test"])("denies reassignment from %s mode", async workMode => {
    const f = await fixture();
    await db.update(issues).set({ workMode }).where(eq(issues.id, f.issueId));
    if (workMode === "skill_test") await expect(f.authority.execute(f.call)).rejects.toMatchObject({ status: 403 });
    else await expect(f.authority.execute(f.call)).rejects.toThrow("mode_denied");
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
  });

  it("denies foreign targets and unavailable assignees", async () => {
    const f = await fixture(), foreign = await fixture();
    await expect(f.authority.execute({ ...f.call, arguments: { ...f.call.arguments, taskId: foreign.targetId } })).rejects.toThrow("task_not_found");
    await expect(f.authority.execute({ ...f.call, arguments: { ...f.call.arguments, assigneeActorId: foreign.agentId } })).rejects.toThrow();
    await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, f.nextId));
    await expect(f.authority.execute(f.call)).rejects.toThrow();
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
  });
  it("rejects an ownership ABA race through the existing issue service", async () => {
    const f = await fixture();
    await issueService(db).update(f.targetId, { assigneeAgentId: f.nextId });
    await issueService(db).update(f.targetId, { assigneeAgentId: f.agentId });
    expect((await f.target()).statusVersion).toBe(2);
    await expect(f.authority.execute(f.call)).rejects.toThrow("reassignment_conflict");
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
  });

  it("respects protected assignment policies instead of inheriting board authority", async () => {
    const f = await fixture();
    await db.update(agents).set({ permissions: { authorizationPolicy: { protectedAgent: { blockAssignment: true } } } }).where(eq(agents.id, f.nextId));
    await expect(f.authority.execute(f.call)).rejects.toThrow();
    expect((await f.target()).assigneeAgentId).toBe(f.agentId);
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
  });

  it("rejects writes after the caller loses its run binding", async () => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.runId));
    await expect(f.authority.execute(f.call)).rejects.toThrow("binding_not_authorized");
    expect((await f.target()).assigneeAgentId).toBe(f.agentId);
  });

  it("rejects incompatible workspace storage handoffs before stopping active execution", async () => {
    const f = await fixture("in_progress");
    const storage = await createPluginWorkspaceFixture(db, f.companyId);
    const [pluginRow] = await db.select().from(plugins).where(eq(plugins.id, storage.pluginId));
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
    }).where(eq(plugins.id, storage.pluginId));

    const suffix = randomUUID().slice(0, 8);
    const localEnv = await environmentService(db).ensureLocalEnvironment(f.companyId);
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

    const [localProcessAgent] = await db.insert(agents).values({
      companyId: f.companyId,
      name: "Local Process",
      role: "engineer",
      status: "active",
      adapterType: "process",
      defaultEnvironmentId: localEnv.id,
    }).returning();

    await db.update(agents).set({ defaultEnvironmentId: computerEnv!.id }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({ defaultEnvironmentId: sandboxEnv!.id }).where(eq(agents.id, f.nextId));

    const activeTargetRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: activeTargetRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      nativeIssueId: f.targetId,
      runtimeMode: "native",
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "system",
    });
    await db.update(issues).set({
      projectId: storage.input.projectId,
      projectWorkspaceId: storage.input.projectWorkspaceId,
      executionRunId: activeTargetRunId,
    }).where(eq(issues.id, f.targetId));

    await expect(f.authority.execute(f.call)).rejects.toMatchObject({
      status: 409,
      details: { code: "project_environment_incompatible" },
    });
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
    expect(await f.target()).toMatchObject({
      assigneeAgentId: f.agentId,
      status: "in_progress",
      executionRunId: activeTargetRunId,
    });

    // Reverse direction: Core-storage repository task handed to storage-plugin agent.
    const [coreProject] = await db.insert(projects).values({
      companyId: f.companyId,
      name: "Core Repo",
      executionWorkspacePolicy: { enabled: true },
    }).returning();
    const [coreWorkspace] = await db.insert(projectWorkspaces).values({
      companyId: f.companyId,
      projectId: coreProject!.id,
      name: "Core Git",
      sourceType: "git_repo",
      repoUrl: "https://github.com/example/core.git",
      isPrimary: true,
    }).returning();
    await db.update(agents).set({ defaultEnvironmentId: sandboxEnv!.id }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({ defaultEnvironmentId: computerEnv!.id }).where(eq(agents.id, f.nextId));
    await db.update(issues).set({
      projectId: coreProject!.id,
      projectWorkspaceId: coreWorkspace!.id,
    }).where(eq(issues.id, f.targetId));

    await expect(f.authority.execute({
      ...f.call,
      callId: "reverse-handoff",
      arguments: { ...f.call.arguments, idempotencyKey: "reverse-handoff" },
    })).rejects.toMatchObject({
      status: 409,
      details: { code: "project_environment_incompatible" },
    });
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();

    // Enrolled remote workspace handed to an incompatible local/process agent.
    const [remoteWs] = await db.insert(executionWorkspaces).values({
      companyId: f.companyId,
      sourceIssueId: f.targetId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Remote sandbox workspace",
      status: "active",
      providerType: "cloud_sandbox",
      cwd: `/workspaces/${f.targetId}`,
      metadata: {
        remoteWorkspace: {
          schema: "paperclip.remote-workspace.v1",
          epoch: 1,
          dirty: false,
          source: { kind: "empty" },
          snapshotId: randomUUID(),
          writerRunId: null,
          location: null,
        },
      },
    }).returning();
    await db.update(issues).set({
      projectId: null,
      projectWorkspaceId: null,
      executionWorkspaceId: remoteWs!.id,
    }).where(eq(issues.id, f.targetId));

    await expect(f.authority.execute({
      ...f.call,
      callId: "remote-handoff",
      arguments: {
        ...f.call.arguments,
        idempotencyKey: "remote-handoff",
        assigneeActorId: localProcessAgent!.id,
      },
    })).rejects.toMatchObject({
      status: 409,
      details: { code: "remote_workspace_environment_incompatible" },
    });
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();

    // Task-directory task (not bound to repository storage) can still be handed off across environments.
    await db.update(issues).set({
      projectId: storage.input.projectId,
      projectWorkspaceId: null,
      executionWorkspaceId: null,
      executionRunId: null,
      status: "todo",
      workspaceSelection: {
        version: 1,
        source: "task_default",
        selection: { kind: "task_directory" },
      },
    }).where(eq(issues.id, f.targetId));
    await db.update(agents).set({ defaultEnvironmentId: computerEnv!.id }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({ defaultEnvironmentId: sandboxEnv!.id }).where(eq(agents.id, f.nextId));

    const refreshedTarget = await f.target();
    await expect(f.authority.execute({
      ...f.call,
      callId: "task-dir-handoff",
      arguments: {
        ...f.call.arguments,
        idempotencyKey: "task-dir-handoff",
        expectedStatusVersion: refreshedTarget?.statusVersion ?? 0,
      },
    })).resolves.toMatchObject({ disposition: "applied" });

    // A valid pending task_directory selection supersedes a previous incompatible executionWorkspaceId.
    await db.update(issues).set({
      assigneeAgentId: f.agentId,
      executionWorkspaceId: remoteWs!.id,
      workspaceBindingRevision: 3,
      workspacePendingSelection: {
        version: 1,
        requestKey: "pending-task-dir-1",
        expectedBindingRevision: 3,
        intent: {
          version: 1,
          source: "explicit",
          selection: { kind: "task_directory" },
        },
      },
    }).where(eq(issues.id, f.targetId));

    const pendingTarget = await f.target();
    await expect(f.authority.execute({
      ...f.call,
      callId: "pending-task-dir-handoff",
      arguments: {
        ...f.call.arguments,
        idempotencyKey: "pending-task-dir-handoff",
        assigneeActorId: localProcessAgent!.id,
        expectedStatusVersion: pendingTarget?.statusVersion ?? 0,
      },
    })).resolves.toMatchObject({ disposition: "applied" });

    // An adapter_managed plugin task workspace can be handed to another agent in the SAME plugin environment,
    // while handing it to an agent in a different environment fails with plugin_workspace_owner_mismatch.
    const [sameEnvPeer] = await db.insert(agents).values({
      companyId: f.companyId,
      name: "Same Computer Peer",
      role: "general",
      status: "active",
      adapterType: "paperclip_runner",
      defaultEnvironmentId: computerEnv!.id,
    }).returning();
    const computerEnvConfig = (computerEnv!.config ?? {}) as Record<string, unknown>;
    const [adapterManagedWs] = await db.insert(executionWorkspaces).values({
      companyId: f.companyId,
      sourceIssueId: f.targetId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Adapter-managed plugin workspace",
      status: "active",
      providerType: "adapter_managed",
      cwd: `/workspaces/${f.targetId}`,
      metadata: {
        runnerTaskWorkspaceOwner: {
          agentId: f.agentId,
          environmentId: computerEnv!.id,
          pluginKey: computerEnvConfig.pluginKey ?? null,
          driverKey: computerEnvConfig.driverKey ?? null,
        },
      },
    }).returning();
    await db.update(issues).set({
      projectId: null,
      projectWorkspaceId: null,
      assigneeAgentId: f.agentId,
      executionWorkspaceId: adapterManagedWs!.id,
      workspaceSelection: null,
      workspacePendingSelection: null,
    }).where(eq(issues.id, f.targetId));

    f.stopTaskForReassignment.mockClear();
    const mismatchTarget = await f.target();
    await expect(f.authority.execute({
      ...f.call,
      callId: "plugin-owner-mismatch",
      arguments: {
        ...f.call.arguments,
        idempotencyKey: "plugin-owner-mismatch",
        assigneeActorId: f.nextId,
        expectedStatusVersion: mismatchTarget?.statusVersion ?? 0,
      },
    })).rejects.toMatchObject({
      status: 409,
      details: { code: "plugin_workspace_owner_mismatch" },
    });
    expect(f.stopTaskForReassignment).not.toHaveBeenCalled();

    await expect(f.authority.execute({
      ...f.call,
      callId: "same-env-adapter-managed-handoff",
      arguments: {
        ...f.call.arguments,
        idempotencyKey: "same-env-adapter-managed-handoff",
        assigneeActorId: sameEnvPeer!.id,
        expectedStatusVersion: mismatchTarget?.statusVersion ?? 0,
      },
    })).resolves.toMatchObject({ disposition: "applied" });
  });

});
