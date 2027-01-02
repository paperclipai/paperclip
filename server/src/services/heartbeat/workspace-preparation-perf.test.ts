import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { environmentService } from "../environments.js";
import { executionWorkspaceService, toExecutionWorkspace } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { workspaceOperationService } from "../workspace-operations.js";
import { createHeartbeatWorkspaceResolver, resolveExecutionWorkspaceReuseRequestForIssue } from "./workspaces.js";
import { prepareHeartbeatWorkspace, type HeartbeatWorkspacePreparationInput } from "./workspace-preparation.js";

const execFile = promisify(execFileCallback);
const WORKSPACE_PREPARATION_WAIT_TIMEOUT_MS = 20_000;
const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WORKSPACE_PREPARATION_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported && !externalDatabaseUrl)("workspace-preparation parallelization and DB dedupe", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "paperclip-workspace-prep-perf-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("paperclip-workspace-prep-perf");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.execute(sql`truncate table companies, plugins restart identity cascade`);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
  });

  async function createFixture(isolated = false) {
    const [company] = await db.insert(companies).values({ name: "Workspace perf", issuePrefix: "WPP" }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Perf agent",
      status: "running",
      adapterType: "process",
    }).returning();
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Perf project" }).returning();
    const source = join(home, project.id);
    await mkdir(source, { recursive: true });
    await execFile("git", ["init", "--initial-branch=main", source]);
    await execFile("git", ["-C", source, "config", "user.email", "test@example.com"]);
    await execFile("git", ["-C", source, "config", "user.name", "Workspace Perf"]);
    await writeFile(join(source, "README.md"), "perf fixture\n");
    await execFile("git", ["-C", source, "add", "."]);
    await execFile("git", ["-C", source, "commit", "-m", "Initial"]);
    const [projectWorkspace] = await db.insert(projectWorkspaces).values({
      companyId: company.id,
      projectId: project.id,
      name: "Primary",
      cwd: source,
      isPrimary: true,
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company.id,
      title: "Perf task",
      identifier: "WPP-1",
      projectId: project.id,
      projectWorkspaceId: projectWorkspace.id,
      assigneeAgentId: agent.id,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      issueId: issue.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "legacy",
    }).returning();
    const localEnvironment = await environmentService(db).ensureLocalEnvironment(company.id);
    const envOrchestrator = environmentRunOrchestrator(db);
    const resolver = createHeartbeatWorkspaceResolver(db);
    const executionWorkspacesSvc = executionWorkspaceService(db);
    const workspaceOperationsSvc = workspaceOperationService(db);
    const input: HeartbeatWorkspacePreparationInput = {
      run,
      agent,
      task: {
        issueRef: issue,
        issueId: issue.id,
        wasIssueAssignee: true,
        context: { issueId: issue.id, projectId: project.id },
        responsibleUserId: null,
        previousSessionParams: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        isolatedWorkspacesEnabled: true,
        effectiveExecutionWorkspaceMode: isolated ? "isolated_workspace" : "shared_workspace",
        requestedExecutionWorkspaceMode: isolated ? "isolated_workspace" : "shared_workspace",
        useIsolatedTaskDirectory: false,
        nativeChatWorkspaceScope: null,
        projectExecutionWorkspacePolicy: null,
        issueExecutionWorkspaceSettings: null,
        environmentExecutionWorkspaceSettings: null,
        executionPolicy: { executionMode: "any" },
      },
      environment: {
        selectedEnvironmentId: localEnvironment.id,
        localEnvironment,
        selectedEnvironmentForConfig: localEnvironment,
        environmentResolution: { environmentId: localEnvironment.id, source: "default" },
        resolvedInstanceSettings: await instanceSettingsService(db).get(),
      },
      config: {
        mergedConfig: isolated
          ? { workspaceStrategy: { type: "git_worktree", baseRef: "main", branchTemplate: "perf-{{issue.identifier}}" } }
          : {},
        configSnapshot: null,
        secretManifest: [],
      },
      reuse: {
        requestedShouldReuseExisting: false,
        existingExecutionWorkspace: null,
        reusableExistingExecutionWorkspace: null,
        workspaceReuseRequest: resolveExecutionWorkspaceReuseRequestForIssue({
          issueExecutionWorkspaceId: null,
          issueExecutionWorkspacePreference: null,
          existingExecutionWorkspaceStatus: null,
        }),
        nativeRecoveryExecutionWorkspaceId: null,
        persistedNativeExecutionInput: null,
        isDotRun: false,
        runOptions: {},
      },
      services: {
        envOrchestrator,
        executionWorkspacesSvc,
        workspaceOperationsSvc,
        ...resolver,
        appendRunEvent: vi.fn(),
      },
      controllerLease: { assertOwned: vi.fn(async () => {}) },
      nativeRunnerPreparationSpans: [],
    };
    return { input, company, agent, project, projectWorkspace, issue, run, source };
  }

  it("overlaps post-persistence operation/config recording with issue binding on cold and reused workspaces", async () => {
    const f = await createFixture(true);
    const delayMs = 45;
    let maxConcurrent = 0;
    let active = 0;
    const trackOverlap = async <T>(fn: () => Promise<T>): Promise<T> => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await fn();
      } finally {
        active -= 1;
      }
    };

    const origCreateRecorder = f.input.services.workspaceOperationsSvc.createRecorder.bind(
      f.input.services.workspaceOperationsSvc,
    );
    f.input.services.workspaceOperationsSvc = {
      createRecorder: (recorderInput) => {
        const recorder = origCreateRecorder(recorderInput);
        const origAttach = recorder.attachExecutionWorkspaceId.bind(recorder);
        return {
          ...recorder,
          attachExecutionWorkspaceId: (workspaceId) => trackOverlap(() => origAttach(workspaceId)),
        };
      },
    };
    const origBindTaskWorkspace = f.input.services.executionWorkspacesSvc.bindTaskWorkspace.bind(
      f.input.services.executionWorkspacesSvc,
    );
    f.input.services.executionWorkspacesSvc = {
      ...f.input.services.executionWorkspacesSvc,
      bindTaskWorkspace: (...args) => trackOverlap(() => origBindTaskWorkspace(...args)),
    };

    const started = performance.now();
    const cold = await prepareHeartbeatWorkspace(db, f.input);
    const coldMs = performance.now() - started;

    expect(cold.persistedExecutionWorkspace).not.toBeNull();
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(updatedIssue?.executionWorkspaceId).toBe(cold.persistedExecutionWorkspace!.id);

    const [storedRow] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, cold.persistedExecutionWorkspace!.id));
    const reusable = toExecutionWorkspace(storedRow!);
    const [run2] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id,
      agentId: f.agent.id,
      issueId: f.issue.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "legacy",
    }).returning();
    const warmInput: HeartbeatWorkspacePreparationInput = {
      ...f.input,
      run: run2,
      task: {
        ...f.input.task,
        issueRef: { ...updatedIssue!, executionWorkspacePreference: null },
        context: { issueId: f.issue.id, projectId: f.project.id },
      },
      reuse: {
        ...f.input.reuse,
        requestedShouldReuseExisting: true,
        existingExecutionWorkspace: reusable,
        reusableExistingExecutionWorkspace: reusable,
        workspaceReuseRequest: resolveExecutionWorkspaceReuseRequestForIssue({
          issueExecutionWorkspaceId: reusable.id,
          issueExecutionWorkspacePreference: "reuse_existing",
          existingExecutionWorkspaceStatus: reusable.status,
        }),
      },
    };
    maxConcurrent = 0;
    const warmStarted = performance.now();
    const warm = await prepareHeartbeatWorkspace(db, warmInput);
    const warmMs = performance.now() - warmStarted;
    expect(warm.persistedExecutionWorkspace?.id).toBe(reusable.id);
    expect(Boolean(warm.reusedExecutionWorkspace)).toBe(true);
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);

    console.info(
      `[workspace-prep-perf] cold=${coldMs.toFixed(1)}ms, warm=${warmMs.toFixed(1)}ms (warmMaxConcurrent=${maxConcurrent})`,
    );
  });

  it("propagates task repository admission errors cleanly when projectWorkspaces read runs in parallel", async () => {
    const f = await createFixture(false);
    const admissionError = new Error("repository_admission_denied");
    f.input.services.executionWorkspacesSvc = {
      ...f.input.services.executionWorkspacesSvc,
      prepareTaskRepositoriesForAdmission: vi.fn(async () => {
        throw admissionError;
      }),
    };

    await expect(prepareHeartbeatWorkspace(db, f.input)).rejects.toThrow("repository_admission_denied");
    const [runRow] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect((runRow?.contextSnapshot as Record<string, unknown> | null)?.executionWorkspaceId).toBeUndefined();
  });

  it("holds prepareHeartbeatWorkspace open until deferred activityLogPromise resolves after realizeForRun", async () => {
    const f = await createFixture(false);
    let releaseActivity!: () => void;
    const activityLogPromise = new Promise<void>((resolve) => {
      releaseActivity = resolve;
    });
    let realizeFinished = false;
    const origAcquire = f.input.services.envOrchestrator.acquireForRun;
    const origRealize = f.input.services.envOrchestrator.realizeForRun;
    const acquireSpy = vi.fn(async (acquireInput: Parameters<typeof origAcquire>[0]) => {
      const result = await origAcquire(acquireInput);
      return { ...result, activityLogPromise };
    });
    const realizeSpy = vi.fn(async (realizeInput: Parameters<typeof origRealize>[0]) => {
      const result = await origRealize(realizeInput);
      realizeFinished = true;
      return result;
    });
    f.input.services.envOrchestrator = {
      ...f.input.services.envOrchestrator,
      acquireForRun: acquireSpy,
      realizeForRun: realizeSpy,
    };

    let prepSettled = false;
    const prepPromise = prepareHeartbeatWorkspace(db, f.input).finally(() => {
      prepSettled = true;
    });

    await vi.waitFor(() => expect(realizeFinished).toBe(true), { timeout: WORKSPACE_PREPARATION_WAIT_TIMEOUT_MS });
    expect(acquireSpy).toHaveBeenCalledWith(expect.objectContaining({ deferActivityLog: true }));
    // Flush microtasks/timers: prepareHeartbeatWorkspace must not return while activityLogPromise is open.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(prepSettled).toBe(false);

    releaseActivity();
    const prepared = await prepPromise;
    expect(prepSettled).toBe(true);
    expect(prepared.persistedExecutionWorkspace).not.toBeNull();
  });

  it("waits for deferred activityLogPromise to settle before rethrowing a realizeForRun failure", async () => {
    const f = await createFixture(false);
    let releaseActivity!: () => void;
    let activitySettled = false;
    const activityLogPromise = new Promise<void>((resolve) => {
      releaseActivity = () => {
        activitySettled = true;
        resolve();
      };
    });
    let realizeRejected = false;
    const origAcquire = f.input.services.envOrchestrator.acquireForRun;
    f.input.services.envOrchestrator = {
      ...f.input.services.envOrchestrator,
      acquireForRun: vi.fn(async (acquireInput: Parameters<typeof origAcquire>[0]) => {
        const result = await origAcquire(acquireInput);
        return { ...result, activityLogPromise };
      }),
      realizeForRun: vi.fn(async () => {
        realizeRejected = true;
        throw new Error("realize_boom");
      }),
    };

    let prepSettled = false;
    const prepPromise = prepareHeartbeatWorkspace(db, f.input)
      .then(
        () => ({ ok: true as const, error: null }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      .finally(() => {
        prepSettled = true;
      });

    await vi.waitFor(() => expect(realizeRejected).toBe(true), { timeout: WORKSPACE_PREPARATION_WAIT_TIMEOUT_MS });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(prepSettled).toBe(false);
    expect(activitySettled).toBe(false);

    releaseActivity();
    const outcome = await prepPromise;
    expect(activitySettled).toBe(true);
    expect(outcome.ok).toBe(false);
    expect((outcome.error as Error).message).toContain("realize_boom");
  });
});
