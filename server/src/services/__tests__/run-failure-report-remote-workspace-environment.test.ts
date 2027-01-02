import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";

const mockCaptureRunFailure = vi.hoisted(() => vi.fn());

vi.mock("../../error-reporter.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../error-reporter.js")>(),
  reportServerRunFailure: mockCaptureRunFailure,
}));

import { reportRunFailure } from "../run-failure-report.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("reportRunFailure remote workspace environment gaps", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let agentId!: string;
  let inheritedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      await applyPendingMigrations(testDatabaseUrl);
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-failure-remote-workspace-environment-");
      db = createDb(tempDb.connectionString);
    }
  }, 20_000);

  beforeEach(async () => {
    inheritedEnv = process.env;
    process.env = Object.fromEntries(
      ["PATH", "HOME", "USER", "USERNAME", "LOGNAME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]
        .flatMap((key) => inheritedEnv[key] === undefined ? [] : [[key, inheritedEnv[key]]]),
    );
    process.env.PAPERCLIP_SENTRY_RUN_FAILURES = "unexpected";
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Runner",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    process.env = inheritedEnv;
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (testDatabaseUrl) await closeRegisteredClients(testDatabaseUrl);
    await tempDb?.cleanup();
  });

  const configurationIncomplete = () => ({
    reason: "remote_workspace_environment_incompatible", executionWorkspaceId: randomUUID(), environmentId: randomUUID(),
    environmentDriver: "plugin", adapterType: "paperclip_runner",
  });

  function remoteWorkspaceEnvironmentRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: "This task's saved workspace is kept in remote workspace storage, which the environment \"Agent Computer\" cannot use.",
      errorCode: "configuration_incomplete",
      executionStage: "preparing",
      nativeIssueId: randomUUID(),
      contextSnapshot: null,
      resultJson: {
        configurationIncomplete: configurationIncomplete(),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps a remote workspace the agent's environment cannot use on the task before dispatch", async () => {
    await reportRunFailure(db, remoteWorkspaceEnvironmentRun(), { phase: "setup" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    { status: "timed_out" }, { errorCode: "setup_failed" }, { executionStage: "executing" }, { exitCode: 1 }, { signal: "SIGTERM" },
    { resultJson: { configurationIncomplete: configurationIncomplete() } },
    { resultJson: { configurationIncomplete: configurationIncomplete(), executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
    { resultJson: { configurationIncomplete: { reason: "something_else" }, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } },
  ])("reports remote workspace environment markers without an exact pre-dispatch outcome: %j", async (overrides) => {
    await reportRunFailure(db, remoteWorkspaceEnvironmentRun(overrides), { phase: "setup" });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "execute"] as const)("reports remote workspace environment markers outside the setup report: %s", async (phase) => {
    await reportRunFailure(db, remoteWorkspaceEnvironmentRun(), { phase });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });

  // Staging PAPERCLIP-BACKEND-D6: the task's saved agent-computer workspace is
  // kept on another agent's computer.
  const retainedWorkspaceEnvironmentRun = (overrides: Partial<typeof heartbeatRuns.$inferSelect> = {}) => remoteWorkspaceEnvironmentRun({
    error: "This task's saved workspace is kept in another environment, which the environment \"Second Computer\" cannot use.",
    resultJson: {
      configurationIncomplete: { reason: "retained_workspace_environment_incompatible", executionWorkspaceId: randomUUID(),
        environmentId: randomUUID(), environmentDriver: "plugin", retainedEnvironmentId: randomUUID(), retainedByAnotherAgent: true },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    },
    ...overrides,
  });

  it("keeps a saved workspace kept in another environment on the task before dispatch", async () => {
    await reportRunFailure(db, retainedWorkspaceEnvironmentRun(), { phase: "setup" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    { errorCode: "plugin_workspace_owner_mismatch" }, { executionStage: "executing" },
    { resultJson: { configurationIncomplete: { reason: "retained_workspace_environment_incompatible" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
  ])("reports saved-workspace environment markers without an exact pre-dispatch outcome: %j", async (overrides) => {
    await reportRunFailure(db, retainedWorkspaceEnvironmentRun(overrides), { phase: "setup" });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });

  // Staging run 4e4e5067: the SSH user could not create
  // the environment's remote workspace path before dispatch.
  const sshWorkspacePathRun = (overrides: Partial<typeof heartbeatRuns.$inferSelect> = {}) => remoteWorkspaceEnvironmentRun({
    error: "Environment \"Operator SSH host\" (ssh) cannot prepare its remote workspace path \"/Users/coder/Paperclip\": "
      + "mkdir: cannot create directory '/Users/coder': Permission denied",
    resultJson: {
      configurationIncomplete: { reason: "ssh_workspace_path_unavailable", environmentId: randomUUID(), environmentDriver: "ssh" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    },
    ...overrides,
  });

  it("keeps an SSH workspace path the SSH user cannot create on the task before dispatch", async () => {
    await reportRunFailure(db, sshWorkspacePathRun(), { phase: "setup" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    { errorCode: "setup_failed" }, { executionStage: "executing" },
    { resultJson: { configurationIncomplete: { reason: "ssh_workspace_path_unavailable" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
  ])("reports SSH workspace path markers without an exact pre-dispatch outcome: %j", async (overrides) => {
    await reportRunFailure(db, sshWorkspacePathRun(overrides), { phase: "setup" });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });

  it("reports the remote workspace environment gap when every run failure is reported", async () => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, remoteWorkspaceEnvironmentRun(), { phase: "setup" });
    expect(mockCaptureRunFailure).toHaveBeenCalledTimes(1);
  });
});
