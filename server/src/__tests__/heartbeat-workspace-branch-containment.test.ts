import { subscribeDatabaseWork } from "@paperclipai/db";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  costEvents,
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  authUsers,
  companyMemberships,
  companySkills,
  createDb,
  closeRegisteredClients,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issuePlanDecompositions,
  issueRecoveryActions,
  issueRelations,
  issues,
  projects,
  projectWorkspaces,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { buildEffectiveRunWorkspaceConfigMetadata, heartbeatService } from "../services/heartbeat.ts";
import { resolveManagedProjectWorkspaceDir } from "../home-paths.js";
import { noticeMetadataReferencesRecoveryAction } from "../services/recovery/index.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import * as productTelemetry from "../services/product-telemetry.ts";
import { waitForPendingRunFailureReports } from "../services/run-failure-report.ts";
import {
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
} from "../services/execution-workspace-policy.ts";

const execFileAsync = promisify(execFile);

function stableStringifyForTest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringifyForTest(entry)).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringifyForTest(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprintWorkspaceBranchIncoherenceForTest(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: "clean" | "dirty" | "unknown";
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringifyForTest({
      version: 1,
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness: input.cleanliness,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

const adapterExecute = vi.hoisted(() =>
  vi.fn(async (_input?: unknown) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    summary: "Branch-containment test run.",
    provider: "test",
    model: "test-model",
  })),
);

const mockCaptureRunFailure = vi.hoisted(() => vi.fn());

vi.mock("../sentry.ts", async () => {
  const actual = await vi.importActual<typeof import("../sentry.ts")>("../sentry.ts");
  return { ...actual, captureRunFailure: mockCaptureRunFailure };
});

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  runningProcesses: new Map(),
}));

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
const embeddedPostgresSupport = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat workspace branch containment tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;
type Heartbeat = ReturnType<typeof heartbeatService>;
type BranchContainmentCallSite = "fresh_realize" | "persisted_restore" | "finalize";

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function readGit(cwd: string, args: string[]) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function createGitRepo() {
  // realpath: on macOS os.tmpdir() is a symlink (/tmp -> /private/tmp) and the
  // runtime persists resolved worktree paths, so unresolved fixtures never match.
  const repoRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-branch-containment-repo-")));
  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["config", "user.email", "paperclip-test@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await writeFile(path.join(repoRoot, "README.md"), "branch containment\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "initial"]);
  return repoRoot;
}

async function createForwardBranchMismatch(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string;
  divergeRecordedBranch?: boolean;
}) {
  await mkdir(path.dirname(input.worktreePath), { recursive: true });
  await runGit(input.repoRoot, ["branch", input.expectedBranch]);
  await runGit(input.repoRoot, ["worktree", "add", "-b", input.actualBranch, input.worktreePath, input.expectedBranch]);
  if (input.divergeRecordedBranch) {
    await runGit(input.repoRoot, ["checkout", input.expectedBranch]);
    await writeFile(path.join(input.repoRoot, "recorded-branch.txt"), "recorded branch work\n", "utf8");
    await runGit(input.repoRoot, ["add", "recorded-branch.txt"]);
    await runGit(input.repoRoot, ["commit", "-m", "Add recorded branch work"]);
  }
  await writeFile(path.join(input.worktreePath, "actual-branch.txt"), "actual branch work\n", "utf8");
  await runGit(input.worktreePath, ["add", "actual-branch.txt"]);
  await runGit(input.worktreePath, ["commit", "-m", "Add actual branch work"]);
}

async function waitForRunToFinish(heartbeat: Heartbeat, runId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return heartbeat.getRun(runId);
}

async function deleteHeartbeatRunsForCleanup(db: Db) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    try {
      await db.delete(costEvents);
      await db.delete(heartbeatRuns);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

async function waitForContainmentSideEffects(input: {
  db: Db;
  companyId: string;
  sourceIssueId: string;
  sameWorkspaceSiblingId: string;
  otherWorkspaceSiblingId: string;
  timeoutMs?: number;
}) {
  const issueIds = [
    input.sourceIssueId,
    input.sameWorkspaceSiblingId,
    input.otherWorkspaceSiblingId,
  ];
  const deadline = Date.now() + (input.timeoutMs ?? 10_000);
  let latest: {
    issueRows: Awaited<ReturnType<typeof readContainmentIssueRows>>;
    actionRows: Awaited<ReturnType<typeof readContainmentActionRows>>;
    comments: Awaited<ReturnType<typeof readContainmentComments>>;
  } | null = null;
  while (Date.now() < deadline) {
    const [issueRows, actionRows, comments] = await Promise.all([
      readContainmentIssueRows(input.db, issueIds),
      readContainmentActionRows(input.db, input.companyId, issueIds),
      readContainmentComments(input.db, issueIds),
    ]);
    latest = { issueRows, actionRows, comments };
    const issueById = new Map(issueRows.map((issue) => [issue.id, issue]));
    const source = issueById.get(input.sourceIssueId);
    const sameWorkspaceSibling = issueById.get(input.sameWorkspaceSiblingId);
    const otherWorkspaceSibling = issueById.get(input.otherWorkspaceSiblingId);
    const recoveryActionId = actionRows.length === 1 ? actionRows[0]?.id : null;
    const hasRecoveryActionComment = recoveryActionId
      ? comments.some((comment) =>
          comment.issueId === input.sourceIssueId &&
          noticeMetadataReferencesRecoveryAction(comment.metadata, recoveryActionId))
      : false;
    if (
      source?.status === "blocked" &&
      source.executionRunId === null &&
      source.checkoutRunId === null &&
      sameWorkspaceSibling?.status === "in_progress" &&
      sameWorkspaceSibling.executionRunId === null &&
      sameWorkspaceSibling.checkoutRunId === null &&
      otherWorkspaceSibling?.status === "in_progress" &&
      otherWorkspaceSibling.executionRunId === null &&
      otherWorkspaceSibling.checkoutRunId === null &&
      actionRows.length === 1 &&
      hasRecoveryActionComment
    ) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return latest ?? {
    issueRows: await readContainmentIssueRows(input.db, issueIds),
    actionRows: await readContainmentActionRows(input.db, input.companyId, issueIds),
    comments: await readContainmentComments(input.db, issueIds),
  };
}

function readContainmentIssueRows(db: Db, issueIds: string[]) {
  return db
    .select({
      id: issues.id,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      executionRunId: issues.executionRunId,
      checkoutRunId: issues.checkoutRunId,
      executionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issues)
    .where(inArray(issues.id, issueIds));
}

function readContainmentActionRows(db: Db, companyId: string, issueIds: string[]) {
  return db
    .select()
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, companyId),
      inArray(issueRecoveryActions.sourceIssueId, issueIds),
    ));
}

function readContainmentComments(db: Db, issueIds: string[]) {
  return db
    .select()
    .from(issueComments)
    .where(inArray(issueComments.issueId, issueIds));
}

function readAdapterWorkspace(input: unknown) {
  const context = (input as { context?: Record<string, unknown> }).context ?? {};
  const workspace = context.paperclipWorkspace as Record<string, unknown> | undefined;
  const cwd = typeof workspace?.cwd === "string" ? workspace.cwd : null;
  const branchName = typeof workspace?.branchName === "string" ? workspace.branchName : null;
  const executionWorkspaceId =
    typeof context.executionWorkspaceId === "string" ? context.executionWorkspaceId : null;
  if (!cwd || !branchName || !executionWorkspaceId) {
    throw new Error("Adapter input is missing execution workspace context");
  }
  const wake = context.paperclipWake as { executionWorkspace?: { branchName?: string } } | undefined;
  if (wake?.executionWorkspace?.branchName !== branchName) {
    throw new Error("Adapter wake payload is missing the execution workspace branch pin");
  }
  return { cwd, branchName, executionWorkspaceId };
}

async function seedBranchContainmentRun(
  db: Db,
  repoRoot: string,
  callSite: BranchContainmentCallSite,
  opts: { enableWorkspaceBranchReconcileForward?: boolean } = {},
) {
  const companyId = randomUUID();
  const projectId = randomUUID();
  const projectWorkspaceId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();
  const wakeupRequestId = randomUUID();
  const sourceIssueId = randomUUID();
  const sameWorkspaceSiblingId = randomUUID();
  const otherWorkspaceSiblingId = randomUUID();
  const sourceExecutionWorkspaceId = randomUUID();
  const otherExecutionWorkspaceId = randomUUID();
  const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const sourceIdentifier = `${issuePrefix}-1`;
  const sameSiblingIdentifier = `${issuePrefix}-2`;
  const otherSiblingIdentifier = `${issuePrefix}-3`;
  const expectedBranch = `${sourceIdentifier}-recorded`;
  const actualBranch = `${sourceIdentifier}-actual`;
  const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
  const now = new Date("2026-07-07T00:00:00.000Z");

  await instanceSettingsService(db).updateExperimental({
    enableIsolatedWorkspaces: true,
    enableWorkspaceBranchReconcileForward: opts.enableWorkspaceBranchReconcileForward === true,
  });
  await db.insert(companies).values({
    id: companyId,
    name: "Acme",
    issuePrefix,
    status: "active",
    defaultResponsibleUserId: "responsible-user",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
  await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
  await db.insert(projects).values({
    id: projectId,
    companyId,
    name: "Branch containment",
    status: "active",
    executionWorkspacePolicy: {
      enabled: true,
      defaultMode: "isolated_workspace",
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "HEAD",
        branchTemplate: "{{issue.identifier}}-recorded",
      },
    },
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(projectWorkspaces).values({
    id: projectWorkspaceId,
    companyId,
    projectId,
    name: "Primary",
    cwd: repoRoot,
    isPrimary: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "CodexCoder",
    role: "engineer",
    status: "idle",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {
      heartbeat: {
        wakeOnDemand: true,
        maxConcurrentRuns: 1,
      },
    },
    permissions: {},
    createdAt: now,
    updatedAt: now,
  });

  if (callSite === "fresh_realize" || callSite === "persisted_restore") {
    await createForwardBranchMismatch({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      divergeRecordedBranch: opts.enableWorkspaceBranchReconcileForward !== true,
    });
  }

  await db.insert(executionWorkspaces).values([
    {
      id: sourceExecutionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: expectedBranch,
      status: "active",
      cwd: worktreePath,
      repoUrl: null,
      baseRef: "HEAD",
      branchName: expectedBranch,
      providerType: "git_worktree",
      providerRef: worktreePath,
      metadata: {
        createdByRuntime: true,
        gitBranchOwnershipVersion: 1,
      },
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: otherExecutionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "other-workspace",
      status: "active",
      cwd: path.join(repoRoot, ".paperclip", "worktrees", "other-workspace"),
      repoUrl: null,
      baseRef: "HEAD",
      branchName: "other-workspace",
      providerType: "git_worktree",
      providerRef: path.join(repoRoot, ".paperclip", "worktrees", "other-workspace"),
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId,
    companyId,
    agentId,
    source: "assignment",
    triggerDetail: "system",
    reason: "issue_assigned",
    payload: { issueId: sourceIssueId },
    status: "queued",
    runId,
    requestedAt: now,
    updatedAt: now,
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    invocationSource: "assignment",
    triggerDetail: "system",
    status: "queued",
    wakeupRequestId,
    contextSnapshot: {
      issueId: sourceIssueId,
      taskId: sourceIssueId,
      wakeReason: "issue_assigned",
    },
    responsibleUserId: "responsible-user",
    createdAt: now,
    updatedAt: now,
  });

  await db.insert(issues).values([
    {
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: `Source ${callSite}`,
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: sourceIdentifier,
      executionWorkspaceId: callSite === "fresh_realize" ? sourceExecutionWorkspaceId : callSite === "persisted_restore" ? sourceExecutionWorkspaceId : null,
      executionWorkspacePreference: callSite === "persisted_restore" ? "reuse_existing" : null,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: sameWorkspaceSiblingId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Same-workspace sibling",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: sameSiblingIdentifier,
      executionWorkspaceId: callSite === "finalize" ? null : sourceExecutionWorkspaceId,
      executionWorkspacePreference: callSite === "finalize" ? null : "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: otherWorkspaceSiblingId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Other-workspace sibling",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 3,
      identifier: otherSiblingIdentifier,
      executionWorkspaceId: otherExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db
    .update(executionWorkspaces)
    .set({
      sourceIssueId,
      updatedAt: now,
    })
    .where(eq(executionWorkspaces.id, sourceExecutionWorkspaceId));

  return {
    companyId,
    agentId,
    runId,
    sourceIssueId,
    sameWorkspaceSiblingId,
    otherWorkspaceSiblingId,
    sourceExecutionWorkspaceId,
    otherExecutionWorkspaceId,
    expectedBranch,
    actualBranch,
    worktreePath,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function expectContainedWorkspaceBranchFailure(input: {
  db: Db;
  heartbeat: Heartbeat;
  runId: string;
  companyId: string;
  sourceIssueId: string;
  sameWorkspaceSiblingId: string;
  otherWorkspaceSiblingId: string;
  sourceExecutionWorkspaceId?: string | null;
  expectedBranch: string;
  actualBranch: string;
}) {
  const finishedRun = await waitForRunToFinish(input.heartbeat, input.runId, 10_000);
  expect(finishedRun).toMatchObject({
    status: "failed",
    errorCode: "workspace_validation_failed",
  });

  const workspaceValidation = asRecord(asRecord(finishedRun?.resultJson).workspaceValidation);
  const provenance = asRecord(workspaceValidation.provenance);
  expect(workspaceValidation).toMatchObject({
    reason: "git_worktree_branch_incoherence",
    sourceIssueId: input.sourceIssueId,
    expectedBranch: input.expectedBranch,
    actualBranch: input.actualBranch,
    cleanliness: "clean",
    safeRepair: expect.objectContaining({
      eligible: false,
      attempted: false,
      succeeded: false,
      reason: "expected branch and current HEAD differ",
    }),
  });
  if (input.sourceExecutionWorkspaceId !== undefined) {
    expect(workspaceValidation.executionWorkspaceId).toBe(input.sourceExecutionWorkspaceId);
  }
  expect(workspaceValidation.fingerprint).toEqual(expect.stringMatching(/^workspace_incoherence:v1:sha256:[a-f0-9]{64}$/));
  expect(provenance).toMatchObject({
    expectedBranchRef: `refs/heads/${input.expectedBranch}`,
    actualBranchRef: `refs/heads/${input.actualBranch}`,
    expectedBranchExists: true,
    actualBranchExists: true,
    sameHead: false,
    ancestryVerdict: "diverged",
  });
  expect(provenance.expectedHeadSha).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/));
  expect(provenance.actualHeadSha).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/));
  expect(provenance.expectedHeadSha).not.toBe(provenance.actualHeadSha);
  expect(provenance.plainLanguageReason).toEqual(expect.stringContaining("cannot prove a forward-only reconciliation"));

  const { issueRows, actionRows, comments } = await waitForContainmentSideEffects({
    db: input.db,
    companyId: input.companyId,
    sourceIssueId: input.sourceIssueId,
    sameWorkspaceSiblingId: input.sameWorkspaceSiblingId,
    otherWorkspaceSiblingId: input.otherWorkspaceSiblingId,
  });
  const issueById = new Map(issueRows.map((issue) => [issue.id, issue]));
  expect(issueById.get(input.sourceIssueId)).toMatchObject({
    status: "blocked",
    executionRunId: null,
    checkoutRunId: null,
  });
  const sourceAssigneeAgentId = issueById.get(input.sourceIssueId)?.assigneeAgentId;
  expect(sourceAssigneeAgentId).toEqual(expect.any(String));
  expect(issueById.get(input.sameWorkspaceSiblingId)).toMatchObject({
    status: "in_progress",
    executionRunId: null,
    checkoutRunId: null,
  });
  expect(issueById.get(input.otherWorkspaceSiblingId)).toMatchObject({
    status: "in_progress",
    executionRunId: null,
    checkoutRunId: null,
  });

  expect(actionRows).toHaveLength(1);
  const action = actionRows[0]!;
  expect(action).toMatchObject({
    sourceIssueId: input.sourceIssueId,
    kind: "workspace_validation",
    cause: "workspace_validation_failed",
    status: "active",
    ownerType: "board",
    ownerAgentId: null,
    ownerUserId: null,
    previousOwnerAgentId: sourceAssigneeAgentId,
    returnOwnerAgentId: sourceAssigneeAgentId,
    fingerprint: expect.stringContaining(String(workspaceValidation.fingerprint)),
    attemptCount: 1,
    evidence: expect.objectContaining({
      sourceIssueId: input.sourceIssueId,
      latestRunId: input.runId,
      latestRunErrorCode: "workspace_validation_failed",
      recoveryCause: "workspace_validation_failed",
      routingPolicy: "board_escalation_no_takeover_v1",
      workspaceValidation: expect.objectContaining({
        fingerprint: workspaceValidation.fingerprint,
        expectedBranch: input.expectedBranch,
        actualBranch: input.actualBranch,
        cleanliness: "clean",
        provenance: expect.objectContaining({
          expectedHeadSha: provenance.expectedHeadSha,
          actualHeadSha: provenance.actualHeadSha,
          ancestryVerdict: "diverged",
          plainLanguageReason: provenance.plainLanguageReason,
        }),
      }),
    }),
    nextAction: expect.stringContaining("workspace no longer matches its branch"),
    wakePolicy: expect.objectContaining({
      type: "board_escalation",
      reason: "workspace_validation_failed",
      preservesSourceAssignee: true,
    }),
  });

  expect(comments.filter((comment) =>
    comment.issueId === input.sourceIssueId &&
    noticeMetadataReferencesRecoveryAction(comment.metadata, action.id),
  )).toHaveLength(1);
  expect(comments.filter((comment) => comment.issueId === input.sameWorkspaceSiblingId)).toHaveLength(0);
  expect(comments.filter((comment) => comment.issueId === input.otherWorkspaceSiblingId)).toHaveLength(0);
}

async function expectForwardBranchReconciled(input: {
  db: Db;
  heartbeat: Heartbeat;
  runId: string;
  sourceIssueId: string;
  sourceExecutionWorkspaceId: string;
  expectedBranch: string;
  actualBranch: string;
  expectedWorktreeStateAfterReconcile: {
    head: string;
    status: string;
  };
  worktreePath: string;
  expectsExistingRecordUpdate: boolean;
  expectedResolvedRecoveryActionFingerprint?: string | null;
}) {
  const finishedRun = await waitForRunToFinish(input.heartbeat, input.runId, 10_000);
  expect(finishedRun).toMatchObject({
    status: "succeeded",
    errorCode: null,
  });

  expect(input.expectedWorktreeStateAfterReconcile.head).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/));
  await expect(readGit(input.worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(input.expectedWorktreeStateAfterReconcile.head);
  await expect(readGit(input.worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe(input.expectedWorktreeStateAfterReconcile.status);

  const [sourceIssue] = await input.db
    .select({
      status: issues.status,
      executionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issues)
    .where(eq(issues.id, input.sourceIssueId));
  expect(sourceIssue?.status).toBe("done");
  expect(sourceIssue?.executionWorkspaceId).toEqual(expect.any(String));

  const activeWorkspaceId = sourceIssue?.executionWorkspaceId!;
  const [activeWorkspace] = await input.db
    .select({
      id: executionWorkspaces.id,
      name: executionWorkspaces.name,
      branchName: executionWorkspaces.branchName,
      providerRef: executionWorkspaces.providerRef,
    })
    .from(executionWorkspaces)
    .where(eq(executionWorkspaces.id, activeWorkspaceId));
  const expectedDurableBranch = input.expectsExistingRecordUpdate ? input.actualBranch : input.expectedBranch;
  expect(activeWorkspace).toMatchObject({
    name: expectedDurableBranch,
    branchName: expectedDurableBranch,
    providerRef: input.worktreePath,
  });

  const recoveryRows = await input.db
    .select()
    .from(issueRecoveryActions)
    .where(eq(issueRecoveryActions.sourceIssueId, input.sourceIssueId));
  if (input.expectedResolvedRecoveryActionFingerprint) {
    expect(recoveryRows).toEqual([
      expect.objectContaining({
        status: "resolved",
        outcome: "restored",
        fingerprint: input.expectedResolvedRecoveryActionFingerprint,
        resolutionNote: expect.stringContaining("Execution workspace branch record reconciled"),
        resolvedAt: expect.any(Date),
      }),
    ]);
  } else {
    expect(recoveryRows).toHaveLength(0);
  }

  const operations = await input.db
    .select()
    .from(workspaceOperations)
    .where(eq(workspaceOperations.heartbeatRunId, input.runId));
  if (input.expectsExistingRecordUpdate) {
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "succeeded",
          metadata: expect.objectContaining({
            branchIncoherenceReconcileForward: true,
            expectedBranchName: input.expectedBranch,
            actualBranchName: input.actualBranch,
            fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          }),
        }),
      ]),
    );
  }

  if (input.expectsExistingRecordUpdate) {
    const [updatedWorkspace] = await input.db
      .select({
        name: executionWorkspaces.name,
        branchName: executionWorkspaces.branchName,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, activeWorkspaceId));
    expect(updatedWorkspace).toMatchObject({
      name: input.actualBranch,
      branchName: input.actualBranch,
    });
    if (activeWorkspaceId !== input.sourceExecutionWorkspaceId) {
      const [sourceWorkspace] = await input.db
        .select({ branchName: executionWorkspaces.branchName })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, input.sourceExecutionWorkspaceId));
      expect(sourceWorkspace?.branchName).toBe(input.expectedBranch);
    }

    const comments = await readContainmentComments(input.db, [input.sourceIssueId]);
    const resolvedRecoveryActionId = recoveryRows.length === 1 ? recoveryRows[0]?.id : null;
    expect(comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          authorType: "system",
          body: expect.stringContaining("Execution workspace branch reconciled."),
        }),
      ]),
    );
    if (resolvedRecoveryActionId) {
      expect(comments.some((comment) =>
        comment.authorType === "system" &&
        noticeMetadataReferencesRecoveryAction(comment.metadata, resolvedRecoveryActionId),
      )).toBe(true);
    }

    const activities = await input.db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, activeWorkspaceId));
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorType: "system",
          actorId: "workspace_runtime",
          action: "execution_workspace.branch_reconciled",
          details: expect.objectContaining({
            mode: "forward",
            fromBranch: input.expectedBranch,
            toBranch: input.actualBranch,
            ancestryVerdict: "ancestor",
          }),
        }),
      ]),
    );
  } else {
    const [sourceWorkspace] = await input.db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, input.sourceExecutionWorkspaceId));
    expect(sourceWorkspace?.branchName).toBe(input.expectedBranch);
  }
}

describeEmbeddedPostgres("heartbeat workspace branch containment", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    if (externalTestDatabaseUrl) db = createDb(externalTestDatabaseUrl, { maxConnections: 6 });
    else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-branch-containment-");
      db = createDb(tempDb.connectionString);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    // Await every in-flight background heartbeat run to quiescence before the
    // deletes below. resumeQueuedRuns claims a run and dispatches its execution
    // fire-and-forget, and the containment path can dispatch a follow-up
    // recovery wakeup, so a run or wakeup can still write heartbeat_runs and
    // issues rows when teardown starts. The shared drain also awaits an
    // in-flight wakeup that is still before run registration, which a plain run
    // table status poll cannot see.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    adapterExecute.mockReset();
    adapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      summary: "Branch-containment test run.",
      provider: "test",
      model: "test-model",
    }));
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(issueRecoveryActions);
    await db.delete(issueRelations);
    await db.delete(issuePlanDecompositions);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(environmentLeases);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    // Heartbeat failure/finalization paths can emit run-linked events and
    // activity after the first cleanup pass observes all runs as non-active.
    await deleteHeartbeatRunsForCleanup(db);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(workspaceOperations);
    await db.delete(environments);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers).where(eq(authUsers.id, "responsible-user"));
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (externalTestDatabaseUrl) await closeRegisteredClients(externalTestDatabaseUrl);
    await db.$client.end();
    await tempDb?.cleanup();
  }, 60_000);

  async function seedRetainedSourceRun(kind: "deleted" | "explicit_conflict" | "foreign_project" | "foreign_company" | "unproven") {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-retained-source-home-")));
    tempRoots.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);
    const original = await createGitRepo();
    const replacement = await createGitRepo();
    tempRoots.push(original, replacement);
    const companyId = randomUUID(), projectId = randomUUID(), oldWorkspaceId = randomUUID(), newWorkspaceId = randomUUID();
    const agentId = randomUUID(), issueId = randomUUID(), executionWorkspaceId = randomUUID(), runId = randomUUID(), wakeupId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const repoUrl = pathToFileURL(original).href;
    const replacementUrl = pathToFileURL(replacement).href;
    const owner = kind === "unproven" ? original : resolveManagedProjectWorkspaceDir({ companyId, projectId, repoName: path.basename(original) });
    if (owner !== original) {
      await mkdir(path.dirname(owner), { recursive: true });
      await runGit(original, ["clone", repoUrl, owner]);
    }
    const branch = "retained-task";
    const worktree = path.join(owner, ".paperclip", "worktrees", branch);
    await runGit(owner, ["worktree", "add", "-b", branch, worktree]);
    await writeFile(path.join(worktree, "retained.txt"), "unexported original task edits\n");
    await writeFile(path.join(replacement, "replacement.txt"), "replacement source must stay untouched\n");
    const snapshot = { provisionCommand: null, runtimeProvisionCommand: null };
    const fingerprint = buildEffectiveRunWorkspaceConfigMetadata({
      mode: "isolated_workspace", projectId, projectWorkspaceId: oldWorkspaceId, strategyType: "git_worktree",
      workspaceStrategy: { type: "git_worktree", baseRef: "HEAD" }, repoUrl, repoRef: "HEAD", configSnapshot: snapshot,
      environment: null, realization: null,
    });
    const metadata = {
      createdByRuntime: false, config: snapshot,
      configFingerprint: { version: fingerprint.version, workspaceHash: fingerprint.fingerprint, categories: fingerprint.categories,
        categoryFingerprints: fingerprint.categoryFingerprints, lastEvaluatedAt: fingerprint.evaluatedAt },
    };
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({ id: companyId, name: "Retained source", issuePrefix, status: "active", defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Repository replacement", status: "active",
      executionWorkspacePolicy: { enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "HEAD" } } });
    await db.insert(projectWorkspaces).values([
      { id: oldWorkspaceId, companyId, projectId, name: "Original", cwd: owner, repoUrl: kind === "unproven" ? null : repoUrl, isPrimary: true },
      { id: newWorkspaceId, companyId, projectId, name: "Replacement", cwd: replacement, repoUrl: replacementUrl, isPrimary: false },
    ]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Source tester", role: "engineer", status: "idle", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(executionWorkspaces).values({ id: executionWorkspaceId, companyId, projectId, projectWorkspaceId: oldWorkspaceId,
      mode: "isolated_workspace", strategyType: "git_worktree", name: branch, status: "active", cwd: worktree, providerRef: worktree,
      providerType: "git_worktree", branchName: branch, repoUrl: kind === "unproven" ? null : repoUrl, baseRef: "HEAD", metadata });
    await db.insert(agentWakeupRequests).values({ id: wakeupId, companyId, agentId, source: "assignment", triggerDetail: "system",
      reason: "issue_assigned", payload: { issueId }, status: "queued", runId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
      wakeupRequestId: wakeupId, responsibleUserId: "responsible-user", contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" } });
    await db.insert(issues).values({ id: issueId, companyId, projectId, projectWorkspaceId: oldWorkspaceId, title: "Continue retained work",
      status: "in_progress", workMode: "standard", assigneeAgentId: agentId, responsibleUserId: "responsible-user", issueNumber: 1,
      identifier: `${issuePrefix}-1`, executionWorkspaceId, executionWorkspacePreference: "reuse_existing", executionWorkspaceSettings: { mode: "isolated_workspace" },
      checkoutRunId: runId, executionRunId: runId, executionAgentNameKey: "source-tester", executionLockedAt: new Date() });
    await db.update(executionWorkspaces).set({ sourceIssueId: issueId }).where(eq(executionWorkspaces.id, executionWorkspaceId));
    // Exercise the real FK deletion semantics, rather than manufacturing nulls.
    await db.delete(projectWorkspaces).where(eq(projectWorkspaces.id, oldWorkspaceId));
    await db.update(projectWorkspaces).set({ isPrimary: true }).where(eq(projectWorkspaces.id, newWorkspaceId));
    if (kind === "explicit_conflict") await db.update(issues).set({ projectWorkspaceId: newWorkspaceId }).where(eq(issues.id, issueId));
    if (kind === "foreign_project" || kind === "foreign_company") {
      const foreignCompanyId = kind === "foreign_company" ? randomUUID() : companyId;
      if (foreignCompanyId !== companyId) await db.insert(companies).values({ id: foreignCompanyId, name: "Other company", issuePrefix: `F${foreignCompanyId.slice(0, 7)}` });
      const foreignProjectId = randomUUID();
      await db.insert(projects).values({ id: foreignProjectId, companyId: foreignCompanyId, name: "Other project", status: "active" });
      await db.update(executionWorkspaces).set({ companyId: foreignCompanyId, projectId: foreignProjectId }).where(eq(executionWorkspaces.id, executionWorkspaceId));
    }
    return { companyId, projectId, newWorkspaceId, issueId, agentId, runId, executionWorkspaceId, worktree, branch, owner, replacement, repoUrl, metadata };
  }

  it("preserves a retained task source after its project repository is replaced and the original FK is deleted", async () => {
    const seeded = await seedRetainedSourceRun("deleted");
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToFinish(heartbeat, seeded.runId);
    await heartbeat.waitForRunExecutionDrain(seeded.runId);
    expect(run).toMatchObject({ status: "succeeded" });
    expect(adapterExecute).toHaveBeenCalledTimes(1);
    expect(readAdapterWorkspace(adapterExecute.mock.calls[0]?.[0])).toEqual({ cwd: seeded.worktree, branchName: seeded.branch, executionWorkspaceId: seeded.executionWorkspaceId });
    expect(adapterExecute.mock.calls[0]?.[0]).toMatchObject({ context: { paperclipWorkspace: {
      projectId: seeded.projectId, workspaceId: null, repoUrl: seeded.repoUrl, repoRef: "HEAD", source: "task_session",
    } } });
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(workspace).toMatchObject({ companyId: seeded.companyId, projectId: seeded.projectId, projectWorkspaceId: null,
      cwd: seeded.worktree, providerRef: seeded.worktree, branchName: seeded.branch, repoUrl: seeded.repoUrl, metadata: seeded.metadata });
    expect(issue).toMatchObject({ projectWorkspaceId: null, executionWorkspaceId: seeded.executionWorkspaceId, executionWorkspacePreference: "reuse_existing" });
    expect(await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.companyId, seeded.companyId))).toHaveLength(1);
    expect(run?.resultJson).toMatchObject({ configFreshness: { workspace: { action: "replace", reuseRequested: true, workspaceReused: true, configSnapshotRefreshed: false,
      changedCategories: expect.arrayContaining(["projectWorkspace", "repo"]) } } });
    expect(await readFile(path.join(seeded.worktree, "retained.txt"), "utf8")).toBe("unexported original task edits\n");
    expect(await readFile(path.join(seeded.replacement, "replacement.txt"), "utf8")).toBe("replacement source must stay untouched\n");
    expect(await readGit(seeded.worktree, ["branch", "--show-current"])).toBe(seeded.branch);
    expect(await readGit(seeded.owner, ["worktree", "list", "--porcelain"])).toContain(`worktree ${seeded.worktree}`);
  });

  it.each(["explicit_conflict", "foreign_project", "foreign_company", "unproven"] as const)(
    "does not dispatch or rebind a retained source with %s authority", async (kind) => {
      const seeded = await seedRetainedSourceRun(kind);
      const heartbeat = heartbeatService(db);
      await heartbeat.resumeQueuedRuns();
      const run = await waitForRunToFinish(heartbeat, seeded.runId);
      await heartbeat.waitForRunExecutionDrain(seeded.runId);
      if (kind === "foreign_company") {
        expect(run).toMatchObject({ status: "failed", errorCode: "setup_failed", error: "Task workspace access is no longer available" });
      } else {
        expect(run).toMatchObject({ status: "failed", errorCode: "workspace_validation_failed" });
        expect(run?.resultJson).toMatchObject({ workspaceValidation: { reason: "persisted_workspace_source_conflict",
          reasonCode: kind === "explicit_conflict" ? "explicit_project_workspace_conflict" : "source_registration_unproven" } });
      }
      expect(adapterExecute).not.toHaveBeenCalled();
      const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      expect(workspace).toMatchObject({ projectWorkspaceId: null, cwd: seeded.worktree, providerRef: seeded.worktree, branchName: seeded.branch, metadata: seeded.metadata });
      const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
      expect(issue).toMatchObject({ executionWorkspaceId: seeded.executionWorkspaceId,
        projectWorkspaceId: kind === "explicit_conflict" ? seeded.newWorkspaceId : null });
      if (kind === "explicit_conflict" || kind === "unproven") expect(issue.status).toBe("blocked");
      expect(await readFile(path.join(seeded.worktree, "retained.txt"), "utf8")).toBe("unexported original task edits\n");
      expect(await readFile(path.join(seeded.replacement, "replacement.txt"), "utf8")).toBe("replacement source must stay untouched\n");
    },
  );

  it.each(["git_worktree", "project_primary"] as const)("reuses a %s workspace when a private historical task worktree shares its Git root", async (strategyType) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "unexpected");
    const seeded = await seedRetainedSourceRun("deleted");
    if (strategyType === "project_primary") {
      await db.update(projectWorkspaces).set({ cwd: seeded.owner, repoUrl: seeded.repoUrl }).where(eq(projectWorkspaces.id, seeded.newWorkspaceId));
      await db.update(executionWorkspaces).set({ mode: "shared_workspace", strategyType,
        projectWorkspaceId: seeded.newWorkspaceId, cwd: seeded.owner, providerRef: null,
        providerType: "local_fs", branchName: null, metadata: null }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await db.update(issues).set({ projectWorkspaceId: seeded.newWorkspaceId,
        executionWorkspaceSettings: { mode: "shared_workspace" } }).where(eq(issues.id, seeded.issueId));
    }
    const [privateIssue] = await db.insert(issues).values({ companyId: seeded.companyId, projectId: seeded.projectId,
      title: "Private work", visibility: "private" }).returning();
    const privateCwd = path.join(seeded.owner, ".paperclip", "worktrees", "restricted-task");
    await runGit(seeded.owner, ["worktree", "add", "-b", "restricted-task", privateCwd]);
    const [privateWorkspace] = await db.insert(executionWorkspaces).values({ companyId: seeded.companyId, projectId: seeded.projectId,
      sourceIssueId: privateIssue.id, name: "Private workspace", mode: "isolated_workspace", strategyType: "git_worktree",
      providerType: "git_worktree", cwd: privateCwd, providerRef: privateCwd, branchName: "restricted-task", status: "idle" }).returning();
    await db.update(issues).set({ executionWorkspaceId: privateWorkspace.id }).where(eq(issues.id, privateIssue.id));

    adapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.issueId));
      return { exitCode: 0, signal: null, timedOut: false, summary: "Completed shared-root work.", provider: "test", model: "test-model" };
    });
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToFinish(heartbeat, seeded.runId);
    await heartbeat.waitForRunExecutionDrain(seeded.runId);
    await waitForPendingRunFailureReports();

    expect(run).toMatchObject({ status: "succeeded", errorCode: null });
    expect(adapterExecute).toHaveBeenCalledTimes(1);
    expect(adapterExecute.mock.calls[0]?.[0]).toMatchObject({ context: {
      paperclipWorkspace: { cwd: strategyType === "project_primary" ? seeded.owner : seeded.worktree },
      executionWorkspaceId: seeded.executionWorkspaceId,
    } });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(issue).toMatchObject({ status: "done", executionWorkspaceId: seeded.executionWorkspaceId });
    const comments = await db.select({ body: issueComments.body }).from(issueComments).where(eq(issueComments.issueId, seeded.issueId));
    expect(comments.map(comment => comment.body).join("\n")).not.toContain("The task couldn’t start.");
    const actions = await db.select({ cause: issueRecoveryActions.cause }).from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, seeded.issueId));
    expect(actions).toHaveLength(0);
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.companyId, seeded.companyId))).toHaveLength(1);
    expect(await readFile(path.join(seeded.worktree, "retained.txt"), "utf8")).toBe("unexported original task edits\n");
  });

  async function seedProjectlessWorktreeIssue() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Projectless isolated worktree",
      status: "todo",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: issueIdentifier,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree" },
      },
    });
    return { companyId, agentId, issueId };
  }

  it("blocks projectless isolated git-worktree issues before dispatch", async () => {
    const { companyId, agentId, issueId } = await seedProjectlessWorktreeIssue();

    const routineEvents: string[] = [];
    const unsubscribeRoutine = subscribeDatabaseWork(db, DELIVERY_QUEUES.routineExecutionStatus, event => routineEvents.push(event));
    const heartbeat = heartbeatService(db);
    const blockedTelemetry = vi.spyOn(productTelemetry, "emitSystemTaskBlockedAfterCommit");
    let run;
    try {
      run = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
    } finally { unsubscribeRoutine(); }
    expect(blockedTelemetry.mock.calls.map(([, task, previousStatus]) => [task.id, task.companyId, previousStatus]))
      .toEqual([[issueId, companyId, "todo"]]);
    blockedTelemetry.mockRestore();
    expect(routineEvents).toContain("intent"); expect(routineEvents).toContain("settled");
    expect(run).toBeNull();
    expect(adapterExecute).not.toHaveBeenCalled();

    const runRows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    expect(runRows).toEqual([]);

    const blockedIssue = await db
      .select({
        status: issues.status,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(blockedIssue).toEqual({
      status: "blocked",
      checkoutRunId: null,
      executionRunId: null,
      executionAgentNameKey: null,
    });

    const wakeup = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
    });
    expect(asRecord(asRecord(wakeup?.payload).heartbeatSkip)).toEqual({
      code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
      reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
    });

    const comment = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .then((rows) => rows[0] ?? null);
    expect(comment?.body).toContain(WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE);

    const activity = await db
      .select({
        action: activityLog.action,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows[0] ?? null);
    expect(activity?.action).toBe("issue.workspace_preflight_blocked");
    expect(activity?.details).toMatchObject({
      code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
      reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
      resolvedMode: "isolated_workspace",
      resolvedStrategy: "git_worktree",
      hasResolvablePriorSessionWorkspace: false,
    });
  });

  it("admits an issue wake when every pool connection is held by a wake transaction", async () => {
    // Live 2026-12-04: ten concurrent wakes each held a pool connection inside
    // the admission transaction and then read the task session on the pool, so
    // all ten waited on each other inside Node. A one-connection pool is the
    // single-wake version of that deadlock.
    const { issueId, agentId } = await seedProjectlessWorktreeIssue();
    const narrowDb = createDb(externalTestDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        // issue_assigned starts a fresh session and skips the task-session read.
        heartbeatService(narrowDb).wakeup(agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
          payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_commented" } }).then(run => ({ run })),
        new Promise<"deadlocked">(resolve => { timer = setTimeout(() => resolve("deadlocked"), 15_000); }),
      ]);
      expect(outcome).toEqual({ run: null });
    } finally {
      clearTimeout(timer);
      await narrowDb.$client.end({ timeout: 1 });
    }
    const [issue] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("blocked");
  }, 30_000);

  it("resolves a comment wake's responsible user on the wake transaction", async () => {
    // Same deadlock, one step later: a fresh issue run resolves its responsible
    // user from the wake comment's author inside the admission transaction.
    const { issueId, agentId, companyId } = await seedProjectlessWorktreeIssue();
    await db.update(issues).set({ executionWorkspaceSettings: null, responsibleUserId: null }).where(eq(issues.id, issueId));
    const [comment] = await db.insert(issueComments).values({ companyId, issueId, authorType: "user",
      authorUserId: "responsible-user", body: "Please take another look" }).returning();
    const narrowDb = createDb(externalTestDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 1 });
    const heartbeat = heartbeatService(narrowDb);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
          payload: { issueId, commentId: comment.id },
          contextSnapshot: { issueId, wakeReason: "issue_commented", wakeCommentId: comment.id } }).then(run => ({ run })),
        new Promise<"deadlocked">(resolve => { timer = setTimeout(() => resolve("deadlocked"), 15_000); }),
      ]);
      expect(outcome).not.toBe("deadlocked");
      const run = outcome === "deadlocked" ? null : outcome.run;
      expect(run?.responsibleUserId).toBe("responsible-user");
      await drainHeartbeatRunsToQuiescence(narrowDb, heartbeat);
    } finally {
      clearTimeout(timer);
      await narrowDb.$client.end({ timeout: 1 });
    }
  }, 60_000);

  it.each([
    ["workspace-runtime fresh worktree reuse", "fresh_realize" as const, null],
    ["workspace-runtime persisted restore", "persisted_restore" as const, "source-workspace"],
  ])("contains mid-change branch divergence at %s", async (_name, callSite, expectedWorkspaceId) => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, callSite);

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();

    await expectContainedWorkspaceBranchFailure({
      db,
      heartbeat,
      runId: seeded.runId,
      companyId: seeded.companyId,
      sourceIssueId: seeded.sourceIssueId,
      sameWorkspaceSiblingId: seeded.sameWorkspaceSiblingId,
      otherWorkspaceSiblingId: seeded.otherWorkspaceSiblingId,
      sourceExecutionWorkspaceId:
        expectedWorkspaceId === "source-workspace"
          ? seeded.sourceExecutionWorkspaceId
          : expectedWorkspaceId === "runtime-workspace"
            ? undefined
            : null,
      expectedBranch: seeded.expectedBranch,
      actualBranch: seeded.actualBranch,
    });
    expect(adapterExecute).toHaveBeenCalledTimes(0);
  }, 30_000);

  it.each([
    ["workspace-runtime fresh worktree reuse", "fresh_realize" as const, false],
    ["workspace-runtime persisted restore", "persisted_restore" as const, false],
    ["heartbeat finalization", "finalize" as const, false],
  ])("auto-reconciles forward branch divergence at %s when the flag is enabled", async (_name, callSite, expectsExistingRecordUpdate) => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, callSite, {
      enableWorkspaceBranchReconcileForward: true,
    });

    const expectedWorktreeStateAfterReconcile = {
      head: callSite === "finalize" ? "" : await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]),
      status: callSite === "finalize" ? "" : await readGit(seeded.worktreePath, ["status", "--porcelain", "--untracked-files=all"]),
    };
    let expectedResolvedRecoveryActionFingerprint: string | null = null;
    if (callSite === "fresh_realize" && expectsExistingRecordUpdate) {
      const expectedHeadSha = await readGit(seeded.worktreePath, ["rev-parse", seeded.expectedBranch]);
      const actualHeadSha = await readGit(seeded.worktreePath, ["rev-parse", seeded.actualBranch]);
      expectedResolvedRecoveryActionFingerprint = fingerprintWorkspaceBranchIncoherenceForTest({
        sourceIssueId: seeded.sourceIssueId,
        executionWorkspaceId: null,
        worktreePath: seeded.worktreePath,
        expectedBranch: seeded.expectedBranch,
        actualBranch: seeded.actualBranch,
        cleanliness: "clean",
        expectedHeadSha,
        actualHeadSha,
      });
      const now = new Date("2026-07-07T00:00:01.000Z");
      await db.insert(issueRecoveryActions).values({
        id: randomUUID(),
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        kind: "workspace_validation",
        status: "active",
        ownerType: "agent",
        ownerAgentId: seeded.agentId,
        cause: "workspace_validation_failed",
        fingerprint: expectedResolvedRecoveryActionFingerprint,
        evidence: {},
        nextAction: "Retry after fresh worktree branch adoption can be audited.",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      });
    }

    adapterExecute.mockImplementationOnce(async (adapterInput) => {
      if (callSite === "finalize") {
        const workspace = readAdapterWorkspace(adapterInput);
        const actualBranch = `${workspace.branchName.replace(/-recorded$/, "")}-actual`;
        await db
          .update(issues)
          .set({
            executionWorkspaceId: workspace.executionWorkspaceId,
            executionWorkspacePreference: "reuse_existing",
            executionWorkspaceSettings: { mode: "isolated_workspace" },
            updatedAt: new Date(),
          })
          .where(eq(issues.id, seeded.sameWorkspaceSiblingId));
        await runGit(workspace.cwd, ["checkout", "-b", actualBranch]);
        await writeFile(path.join(workspace.cwd, "actual-branch.txt"), "actual branch work\n", "utf8");
        await runGit(workspace.cwd, ["add", "actual-branch.txt"]);
        await runGit(workspace.cwd, ["commit", "-m", "Add actual branch work"]);
        expectedWorktreeStateAfterReconcile.head = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);
        expectedWorktreeStateAfterReconcile.status = await readGit(workspace.cwd, ["status", "--porcelain", "--untracked-files=all"]);
      }
      await db
        .update(issues)
        .set({
          status: "done",
          completedAt: new Date(),
          checkoutRunId: null,
          executionRunId: null,
          updatedAt: new Date(),
        })
        .where(eq(issues.id, seeded.sourceIssueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        summary: callSite === "finalize"
          ? "Adapter completed after switching to an unrecorded branch."
          : "Adapter completed after branch reconciliation.",
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();

    await expectForwardBranchReconciled({
      db,
      heartbeat,
      runId: seeded.runId,
      sourceIssueId: seeded.sourceIssueId,
      sourceExecutionWorkspaceId: seeded.sourceExecutionWorkspaceId,
      expectedBranch: seeded.expectedBranch,
      actualBranch: seeded.actualBranch,
      expectedWorktreeStateAfterReconcile,
      worktreePath: seeded.worktreePath,
      expectsExistingRecordUpdate,
      expectedResolvedRecoveryActionFingerprint,
    });
    expect(adapterExecute).toHaveBeenCalledTimes(1);
  }, 30_000);
});
