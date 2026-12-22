import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { environmentRunOrchestrator } from "../../environment-run-orchestrator.js";
import { environmentService } from "../../environments.js";
import { executionWorkspaceService } from "../../execution-workspaces.js";
import { instanceSettingsService } from "../../instance-settings.js";
import { workspaceOperationService } from "../../workspace-operations.js";
import {
  createHeartbeatWorkspaceResolver,
  resolveExecutionWorkspaceReuseRequestForIssue,
} from "../workspaces.js";
import {
  prepareHeartbeatWorkspace,
  type HeartbeatWorkspacePreparationInput,
} from "../workspace-preparation.js";
import { buildNativeExecutionInput } from "../../native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../../native-runtime/runtime-context.test-fixture.js";

const execFile = promisify(execFileCallback);

export const externalDatabaseUrl = resolveExternalTestDatabaseUrl(
  "PAPERCLIP_WORKSPACE_PREPARATION_TEST_DATABASE_URL",
);
export const support = externalDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();

export let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
export let db: Db;
export let home: string;

const persistenceKeys = [
  "PAPERCLIP_EPHEMERAL_SERVER",
  "DATABASE_URL",
  "PAPERCLIP_STORAGE_PROVIDER",
  "PAPERCLIP_SECRETS_MASTER_KEY",
  "PAPERCLIP_SECRETS_MASTER_KEY_FILE",
];

export const configureRemotePersistence = () =>
  Object.assign(process.env, {
    DATABASE_URL: database.connectionString,
    PAPERCLIP_STORAGE_PROVIDER: "s3",
    PAPERCLIP_SECRETS_MASTER_KEY: "remote-workspace-preparation-fixture",
  });

export function useWorkspacePreparationHarness() {
  let persistenceBefore = new Map<string, string | undefined>();

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "paperclip-workspace-preparation-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    const external = externalDatabaseUrl;
    if (external) await applyPendingMigrations(external);
    database = external
      ? { connectionString: external, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("paperclip-workspace-preparation");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
    if (external) await db.execute(sql`truncate table environments restart identity cascade`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    persistenceBefore = new Map(persistenceKeys.map((key) => [key, process.env[key]]));
    vi.restoreAllMocks();
    await db.execute(sql`truncate table companies, plugins restart identity cascade`);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
  });

  afterEach(() => {
    for (const [key, value] of persistenceBefore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export async function fixture(isolated = false) {
  const [company] = await db
    .insert(companies)
    .values({ name: "Workspace preparation", issuePrefix: "WSP" })
    .returning();
  const [agent] = await db
    .insert(agents)
    .values({ companyId: company.id, name: "Workspace agent", status: "running", adapterType: "process" })
    .returning();
  const [project] = await db
    .insert(projects)
    .values({ companyId: company.id, name: "Source project" })
    .returning();
  const source = join(home, project.id);
  await mkdir(source);
  await execFile("git", ["init", "--initial-branch=main", source]);
  await execFile("git", ["-C", source, "config", "user.email", "test@example.com"]);
  await execFile("git", ["-C", source, "config", "user.name", "Workspace test"]);
  await writeFile(join(source, "README.md"), "source content\n");
  await execFile("git", ["-C", source, "add", "."]);
  await execFile("git", ["-C", source, "commit", "-m", "Source"]);
  const [projectWorkspace] = await db
    .insert(projectWorkspaces)
    .values({
      companyId: company.id,
      projectId: project.id,
      name: "Source",
      cwd: source,
      isPrimary: true,
    })
    .returning();
  const [issue] = await db
    .insert(issues)
    .values({
      companyId: company.id,
      title: "Prepare this workspace",
      identifier: "WSP-1",
      projectId: project.id,
      projectWorkspaceId: projectWorkspace.id,
      assigneeAgentId: agent.id,
    })
    .returning();
  const [run] = await db
    .insert(heartbeatRuns)
    .values({
      companyId: company.id,
      agentId: agent.id,
      issueId: issue.id,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "legacy",
    })
    .returning();
  const localEnvironment = await environmentService(db).ensureLocalEnvironment(company.id);
  const envOrchestrator = environmentRunOrchestrator(db);
  const resolver = createHeartbeatWorkspaceResolver(db);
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
        ? { workspaceStrategy: { type: "git_worktree", baseRef: "main", branchTemplate: "test-{{issue.identifier}}" } }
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
      executionWorkspacesSvc: executionWorkspaceService(db),
      workspaceOperationsSvc: workspaceOperationService(db),
      ...resolver,
      appendRunEvent: vi.fn(),
    },
    controllerLease: { assertOwned: vi.fn(async () => {}) },
    nativeRunnerPreparationSpans: [],
  };
  return { input, source, issue, run, envOrchestrator };
}

export const readIssue = (id: string) =>
  db
    .select()
    .from(issues)
    .where(eq(issues.id, id))
    .then((rows) => rows[0]!);

export const readRun = (id: string) =>
  db
    .select()
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, id))
    .then((rows) => rows[0]!);

export const leases = (id: string) =>
  db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, id));

export async function reuse(
  input: HeartbeatWorkspacePreparationInput,
  workspace: NonNullable<Awaited<ReturnType<typeof prepareHeartbeatWorkspace>>["persistedExecutionWorkspace"]>,
) {
  input.reuse.requestedShouldReuseExisting = true;
  input.reuse.existingExecutionWorkspace = workspace;
  input.reuse.reusableExistingExecutionWorkspace = workspace;
  input.reuse.workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
    issueExecutionWorkspaceId: workspace.id,
    issueExecutionWorkspacePreference: "reuse_existing",
    existingExecutionWorkspaceStatus: workspace.status,
  });
  input.task.issueRef = {
    ...input.task.issueRef!,
    executionWorkspaceId: workspace.id,
    executionWorkspacePreference: "reuse_existing",
  };
  const [run] = await db
    .insert(heartbeatRuns)
    .values({
      companyId: input.run.companyId,
      agentId: input.agent.id,
      issueId: input.task.issueId,
      scopeKind: "issue",
      status: "running",
      runtimeMode: "legacy",
    })
    .returning();
  input.run = run;
}

export async function persistRecoveryInput(
  input: HeartbeatWorkspacePreparationInput,
  workspaceId: string,
  cwd: string,
) {
  const issue = await readIssue(input.task.issueId!);
  const admitted = buildNativeExecutionInput({
    companyId: input.agent.companyId,
    agentId: input.agent.id,
    runId: input.run.id,
    provider: "codex",
    issue: { id: issue.id, identifier: issue.identifier, title: issue.title, description: null, workMode: "standard" },
    taskPrompt: "Continue admitted task",
    normalizedSessionId: null,
    workspace: { id: workspaceId, cwd, repoUrl: null, repoRef: null, branchName: null },
    completionContract: {
      id: input.run.id,
      sha256: `sha256:${"a".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: {
        revision: "1",
        objective: "Continue admitted task",
        criteria: [{ id: "objective", requirement: "Finish" }],
      },
    },
    runtimeContext: nativeRuntimeContextFixture(),
  });
  input.run.runtimeMode = "native";
  input.run.nativeIssueId = issue.id;
  input.run.runnerProfileJson = { nativeExecutionInput: admitted };
  input.reuse.persistedNativeExecutionInput = admitted;
  await db
    .update(heartbeatRuns)
    .set({
      runtimeMode: "native",
      nativeIssueId: issue.id,
      runnerProfileJson: input.run.runnerProfileJson,
    })
    .where(eq(heartbeatRuns.id, input.run.id));
  return admitted;
}
