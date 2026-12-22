import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { authUsers, companyMemberships, executionWorkspaces, heartbeatRuns, issueComments, issues, projects, projectWorkspaces } from "@paperclipai/db";
import { asc, eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { heartbeatService } from "../services/heartbeat.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { closeIdleWarmNativeSessionsForRestart } from "../services/native-runtime/native-session-executor.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { completingBackend } from "./helpers/completing-native-backend.js";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./helpers/native-restart.js";

describeEmbeddedPostgres("a restart that interrupts a run in a folder that is no longer used", () => {
  const fixture = nativeRestartFixture();
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  it.each([true, false])("continues the task (folder still there=%s)", async (present) => {
    const f = await fixture.seedRun(`SAVED-FOLDER-${present}`);
    const { companyId } = fixture.current;
    const userId = randomUUID();
    await instanceSettingsService(f.db).updateExperimental({ enableNativeRunner: true });
    await f.db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.invalid`, createdAt: new Date(), updatedAt: new Date() });
    await f.db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner" });
    const folder = await mkdtemp(path.join(tmpdir(), "saved-folder-"));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await writeFile(path.join(folder, "notes.txt"), "work");
    const [project] = await f.db.insert(projects).values({ companyId, name: "Saved folder" }).returning();
    const [source] = await f.db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: "Saved", isPrimary: true, cwd: folder }).returning();
    const [workspace] = await f.db.insert(executionWorkspaces).values({ companyId, projectId: project!.id, projectWorkspaceId: source!.id, sourceIssueId: f.issueId,
      mode: "shared_workspace", strategyType: "project_primary", name: "Saved", status: "active", providerType: "local_fs", cwd: folder, providerRef: folder }).returning();
    await f.db.update(issues).set({ projectId: project!.id, projectWorkspaceId: source!.id, executionWorkspaceId: workspace!.id, executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, f.issueId));
    const profile = { ...f.preparedProfile, nativeExecutionInput: buildNativeExecutionInput({
      companyId, agentId: fixture.current.agentId, runId: f.runId, provider: "codex",
      issue: { id: f.issueId, identifier: null, title: "Recover", description: null, workMode: "standard" },
      taskPrompt: "Continue", normalizedSessionId: null,
      workspace: { id: workspace!.id, cwd: folder, repoUrl: null, repoRef: null, branchName: null },
      completionContract: { id: f.runId, sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Continue", criteria: [{ id: "objective", requirement: "Finish" }] } },
      runtimeContext: nativeRuntimeContextFixture(),
    }) };
    await f.db.update(heartbeatRuns).set({ responsibleUserId: userId, completionContractId: null, completionContractSha256: null, runnerProfileJson: profile })
      .where(eq(heartbeatRuns.id, f.runId));
    if (!present) await rm(folder, { recursive: true });
    cleanups.push(setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) }));
    const heartbeat = heartbeatService(f.db, { nativeSessionBackendFactory: completingBackend(f.db, { finishesTask: true }) });
    await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
    await heartbeat.drainActiveRunExecutions();
    const runs = () => f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId)).orderBy(asc(heartbeatRuns.createdAt));
    expect((await runs())[0]).toMatchObject({ id: f.runId, status: "failed", errorCode: "setup_failed" });

    await vi.waitFor(async () => {
      await settleUnrecoverableExecutions(f.db);
      await deliverReconciledExecutions(f.db, heartbeat.wakeup);
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect((await runs()).map((run) => [run.status, run.error])).toEqual([["failed", expect.any(String)], ["succeeded", null]]);
    }, { timeout: 60_000, interval: 500 });
    const [interrupted, next] = await runs();
    expect(next!.retryOfRunId).toBe(interrupted!.id);
    const [issue] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue!.executionWorkspaceId).not.toBe(workspace!.id);
    const [used] = await f.db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, issue!.executionWorkspaceId!));
    expect(used!.cwd).toContain(path.join("projects", companyId));
    const comments = await f.db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    const notices = comments.filter((comment) => comment.presentation?.title === "Saved folder not used");
    expect(notices).toHaveLength(1);
    if (present) {
      expect(notices[0]!.body).toContain("The results of this task's earlier runs");
      expect(notices[0]!.body).not.toContain(folder);
      expect(await readFile(path.join(folder, "notes.txt"), "utf8")).toBe("work");
    }
    await settleUnrecoverableExecutions(f.db);
    await deliverReconciledExecutions(f.db, heartbeat.wakeup);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await runs()).toHaveLength(2);
    const [after] = await f.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(after!.status).toBe(issue!.status);
    await closeIdleWarmNativeSessionsForRestart();
  }, 90_000);
});
