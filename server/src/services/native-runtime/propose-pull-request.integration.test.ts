import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  createDb,
  heartbeatRuns,
  issues,
  issueWorkProducts,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { LOW_TRUST_PR_PROPOSE_TOOL_CLASS, LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { githubCredentialsFixture } from "../../__tests__/helpers/github-credentials-fixture.js";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { resolveGitHubOperationCredentials, resolveGitHubPullRequestProposalCredentials } from "../github-operation-credentials.js";
import { buildLowTrustSourceTrust } from "../source-trust.js";
import { workProductService } from "../work-products.js";
import { recoverToolCallback } from "../../vendor/paperclip-runner/index.js";
import { nativePullRequestCompletionReferences, verifyNativePullRequestCompletion } from "./native-pull-request-completion.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { LOW_TRUST_PR_LABEL } from "./propose-pull-request-safety.js";
import {
  createPluginGitPatchExtractor,
  PROPOSE_PULL_REQUEST,
  type DraftPullRequestPublisher,
  type DraftPullRequestReconciler,
} from "./propose-pull-request-tool.js";

const execFileAsync = promisify(execFile);

const vault = vi.hoisted(() => ({
  getByName: vi.fn(async () => null),
  resolveUserSecretValue: vi.fn(async (_company: string, input: { responsibleUserId: string }) => ({
    value: `test-token-${input.responsibleUserId}`,
  })),
  resolveSecretValue: vi.fn(async () => "test-dedicated-token"),
}));
vi.mock("../secrets.js", () => ({ secretService: () => vault }));

async function createTempGitWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-propose-pr-it-"));
  const git = (args: string[]) =>
    execFileAsync("git", args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: dir,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  await git(["init", "-b", "main"]);
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src/index.ts"), "export const answer = 41;\n");
  await git(["add", "."]);
  await git(["commit", "-m", "initial commit"]);
  return { dir, git };
}

describe("controller-mediated propose_pull_request integration", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  const fixture = githubCredentialsFixture(() => db);
  const tempDirs: string[] = [];

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("propose-pr-it-");
    db = createDb(temporary.connectionString);
  });

  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
    await db?.$client.end();
    await temporary?.cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function seedLowTrustScenario(opts?: {
    allowedToolClasses?: string[] | null;
    otherProject?: boolean;
    standardTrust?: boolean;
    skipGrant?: boolean;
  }) {
    const binding = await fixture.seed();
    await db
      .insert(authUsers)
      .values({
        id: "A",
        name: "User A",
        email: "user-a@example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    if (!opts?.skipGrant) {
      await fixture.grant(binding, "A");
    }

    const projectId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId: binding.companyId,
      name: "Widget Repo Project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      companyId: binding.companyId,
      projectId,
      name: "widget",
      repoUrl: "https://github.com/acme/widget.git",
      defaultRef: "main",
      isPrimary: true,
    });

    let outsideProjectId: string | null = null;
    if (opts?.otherProject) {
      outsideProjectId = randomUUID();
      await db.insert(projects).values({
        id: outsideProjectId,
        companyId: binding.companyId,
        name: "Outside Project",
        status: "in_progress",
      });
      await db.insert(projectWorkspaces).values({
        companyId: binding.companyId,
        projectId: outsideProjectId,
        name: "secret-repo",
        repoUrl: "https://github.com/acme/secret-repo.git",
        defaultRef: "main",
        isPrimary: true,
      });
    }

    if (!opts?.standardTrust) {
      const toolClasses =
        opts?.allowedToolClasses === null
          ? undefined
          : (opts?.allowedToolClasses ?? ["git.read", LOW_TRUST_PR_PROPOSE_TOOL_CLASS, "github.pr.read", "tests.local"]);
      await db
        .update(agents)
        .set({
          permissions: {
            trustPreset: LOW_TRUST_REVIEW_PRESET,
            authorizationPolicy: {
              trustPreset: LOW_TRUST_REVIEW_PRESET,
              trustBoundary: {
                mode: LOW_TRUST_REVIEW_PRESET,
                companyId: binding.companyId,
                projectIds: [projectId],
                ...(toolClasses !== undefined ? { allowedToolClasses: toolClasses } : {}),
              },
            },
          },
        })
        .where(eq(agents.id, binding.agentId));
    }

    await db
      .update(issues)
      .set({
        projectId,
        status: "in_progress",
        assigneeAgentId: binding.agentId,
        checkoutRunId: binding.runId,
        executionRunId: binding.runId,
      })
      .where(eq(issues.id, binding.issueId));

    await db
      .update(heartbeatRuns)
      .set({
        nativeIssueId: binding.issueId,
        runtimeMode: "native",
        contextSnapshot: { issueId: binding.issueId, projectId },
      })
      .where(eq(heartbeatRuns.id, binding.runId));

    const workspace = await createTempGitWorkspace();
    tempDirs.push(workspace.dir);

    return { ...binding, projectId, outsideProjectId, workspace };
  }

  it("opens a Draft PR on low-trust/* with zero sandbox credentials, maintains single primary PR, replays idempotently, and blocks forged completion", async () => {
    const scenario = await seedLowTrustScenario();

    const runtimeCreds = await resolveGitHubOperationCredentials(db, {
      companyId: scenario.companyId,
      agentId: scenario.agentId,
      runId: scenario.runId,
    });
    expect(runtimeCreds.status).toBe("unavailable");
    expect(runtimeCreds.env).toEqual({});

    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 42;\n");

    let prCounter = 100;
    const publisher = vi.fn<DraftPullRequestPublisher>(async (req) => {
      prCounter += 1;
      return {
        number: prCounter,
        url: `https://github.com/${req.owner}/${req.repo}/pull/${prCounter}`,
        headRef: req.branchName,
        baseRef: req.baseBranch,
        draft: true,
        labelApplied: true,
        commitSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      };
    });

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
    });

    expect(authority.definitions().some((def) => def.name === PROPOSE_PULL_REQUEST)).toBe(true);

    const callArgs = {
      title: "Fix answer constant",
      body: "Updates answer from 41 to 42.",
      branchSlug: "Fix Answer Constant!",
    };
    const first = (await authority.execute({
      callId: "call-propose-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: callArgs,
    })) as Record<string, any>;

    expect(publisher).toHaveBeenCalledTimes(1);
    const publishedInput = publisher.mock.calls[0]![0];
    expect(publishedInput.owner).toBe("acme");
    expect(publishedInput.repo).toBe("widget");
    expect(publishedInput.baseBranch).toBe("main");
    expect(publishedInput.branchName).toMatch(/^low-trust\/fix-answer-constant-[a-f0-9]{8}$/);
    expect(publishedInput.token).toBe("test-token-A");
    expect(publishedInput.body).toContain(LOW_TRUST_PR_LABEL);
    expect(publishedInput.body).toContain("Draft PR");
    expect(publishedInput.body).toContain("Updates answer from 41 to 42.");

    expect(first.outcome).toBe("proposed");
    expect(first.pullRequest).toMatchObject({
      repo: "acme/widget",
      number: 101,
      url: "https://github.com/acme/widget/pull/101",
      baseRef: "main",
      draft: true,
      label: LOW_TRUST_PR_LABEL,
      labelApplied: true,
    });

    const [wp] = await db
      .select()
      .from(issueWorkProducts)
      .where(and(eq(issueWorkProducts.id, first.workProductId), eq(issueWorkProducts.companyId, scenario.companyId)));
    expect(wp).toBeTruthy();
    expect(wp!.type).toBe("pull_request");
    expect(wp!.status).toBe("draft");
    expect(wp!.isPrimary).toBe(true);
    expect(wp!.sourceTrust).toMatchObject({
      preset: LOW_TRUST_REVIEW_PRESET,
      disposition: "quarantined",
      sourceIssueId: scenario.issueId,
      sourceRunId: scenario.runId,
      sourceAgentId: scenario.agentId,
    });

    const replayed = await authority.execute({
      callId: "call-propose-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: callArgs,
    });
    expect(replayed).toEqual(first);
    expect(publisher).toHaveBeenCalledTimes(1);

    const second = (await authority.execute({
      callId: "call-propose-2",
      tool: PROPOSE_PULL_REQUEST,
      arguments: { ...callArgs, branchSlug: "fix-answer-v2" },
    })) as Record<string, any>;
    expect(second.pullRequest.number).toBe(102);

    const allPrProducts = await db
      .select({ id: issueWorkProducts.id, isPrimary: issueWorkProducts.isPrimary })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, scenario.companyId),
          eq(issueWorkProducts.issueId, scenario.issueId),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      );
    expect(allPrProducts.filter((row) => row.isPrimary)).toHaveLength(1);
    expect(allPrProducts.find((row) => row.isPrimary)?.id).toBe(second.workProductId);

    await expect(
      verifyNativePullRequestCompletion(db, scenario, {
        artifacts: [{ kind: "pull_request", ref: `work_product:${second.workProductId}` }],
      }),
    ).resolves.toEqual(new Set());

    const forged = await workProductService(db).createForIssue(
      scenario.issueId,
      scenario.companyId,
      {
        projectId: scenario.projectId,
        type: "pull_request",
        provider: "github",
        externalId: "acme/widget#999",
        title: "Forged Draft PR",
        url: "https://github.com/acme/widget/pull/999",
        status: "draft",
        reviewState: "none",
        isPrimary: false,
        healthStatus: "unknown",
        metadata: {
          repo: "acme/widget",
          number: 999,
          headRef: "low-trust/forged-1234abcd",
          baseRef: "main",
          draft: true,
          proposedByLowTrust: true,
        },
        sourceTrust: buildLowTrustSourceTrust({
          issueId: scenario.issueId,
          runId: scenario.runId,
          agentId: scenario.agentId,
        }),
        createdByRunId: scenario.runId,
      },
      scenario.agentId,
    );

    expect(forged).not.toBeNull();
    await expect(
      verifyNativePullRequestCompletion(db, scenario, {
        artifacts: [{ kind: "pull_request", ref: `work_product:${forged!.id}` }],
      }),
    ).rejects.toThrow("not been verified as merged");
  });

  it("supports plugin-backed sandbox extraction, release-cutover recovery, and uncertain-publish reconciliation", async () => {
    const scenario = await seedLowTrustScenario();
    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 43;\n");
    const { stdout: rawPatch } = await scenario.workspace.git(["diff", "--no-ext-diff", "--full-index", "main"]);

    const pluginExtractor = createPluginGitPatchExtractor(async (filePath) => {
      expect(filePath).toBe("proposal.patch");
      return Buffer.from(rawPatch, "utf8");
    });

    const publisher = vi.fn<DraftPullRequestPublisher>(async (req) => ({
      number: 201,
      url: `https://github.com/${req.owner}/${req.repo}/pull/201`,
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      labelApplied: true,
      commitSha: "cafebabecafebabecafebabecafebabecafebabe",
    }));

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "remote",
      extractRemoteGitPatch: pluginExtractor,
      publishDraftPullRequest: publisher,
    });

    expect(authority.definitions().some((def) => def.name === PROPOSE_PULL_REQUEST)).toBe(true);

    const legacyRecover = await authority.recover({
      callId: "pre-release-call-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: {
        title: "Plugin proposal",
        body: "Submitted from plugin sandbox",
        branchSlug: "plugin-fix",
        patchPath: "proposal.patch",
      },
    });
    expect(legacyRecover).toBeNull();

    const pluginResult = (await authority.execute({
      callId: "call-plugin-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: {
        title: "Plugin proposal",
        body: "Submitted from plugin sandbox",
        branchSlug: "plugin-fix",
        patchPath: "proposal.patch",
      },
    })) as Record<string, any>;
    expect(pluginResult.pullRequest.number).toBe(201);

    const [runRow] = await db
      .select({ resultJson: heartbeatRuns.resultJson })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, scenario.runId));
    const existingReceipts = (runRow?.resultJson as Record<string, any>)?.proposePullRequestReceipts ?? {};
    const callKey = Object.keys(existingReceipts)[0]!;
    const savedDigest = existingReceipts[callKey].digest;

    await db
      .update(heartbeatRuns)
      .set({
        resultJson: {
          proposePullRequestReceipts: {
            [callKey]: {
              digest: savedDigest,
              state: "published",
              payload: {
                published: {
                  number: 201,
                  url: "https://github.com/acme/widget/pull/201",
                  headRef: pluginResult.pullRequest.headRef,
                  baseRef: "main",
                  draft: true,
                  labelApplied: true,
                  commitSha: "cafebabecafebabecafebabecafebabecafebabe",
                },
                repoFullName: "acme/widget",
                targetProjectId: scenario.projectId,
                title: "Plugin proposal",
                summary: {
                  changedFiles: 1,
                  additions: 1,
                  deletions: 1,
                  diffBytes: Buffer.byteLength(rawPatch, "utf8"),
                  paths: ["src/index.ts"],
                },
              },
            },
          },
        },
      })
      .where(eq(heartbeatRuns.id, scenario.runId));

    const restartedAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "remote",
      extractRemoteGitPatch: pluginExtractor,
      publishDraftPullRequest: vi.fn<DraftPullRequestPublisher>(),
    });

    const settled = await restartedAuthority.recover({
      callId: "call-plugin-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: {
        title: "Plugin proposal",
        body: "Submitted from plugin sandbox",
        branchSlug: "plugin-fix",
        patchPath: "proposal.patch",
      },
    });
    expect(settled).toBeTruthy();
    expect((settled!.result as Record<string, any>).workProductId).toBe(pluginResult.workProductId);

    const flakyPublisher = vi.fn<DraftPullRequestPublisher>(async () => {
      throw new Error("Simulated network drop after GitHub created PR");
    });
    const reconciler = vi.fn<DraftPullRequestReconciler>(async (req) => ({
      number: 202,
      url: `https://github.com/${req.owner}/${req.repo}/pull/202`,
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      labelApplied: true,
      commitSha: "1122334455667788990011223344556677889900",
    }));

    const flakyAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "remote",
      extractRemoteGitPatch: pluginExtractor,
      publishDraftPullRequest: flakyPublisher,
      reconcileDraftPullRequest: reconciler,
    });

    const uncertainArgs = {
      title: "Uncertain proposal",
      body: "Network drops after PR creation",
      branchSlug: "uncertain-fix",
      patchPath: "proposal.patch",
    };
    await expect(
      flakyAuthority.execute({
        callId: "call-uncertain-1",
        tool: PROPOSE_PULL_REQUEST,
        arguments: uncertainArgs,
      }),
    ).rejects.toThrow("Simulated network drop");

    const reconciled = await flakyAuthority.recover({
      callId: "call-uncertain-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: uncertainArgs,
    });
    expect(reconciled).toBeTruthy();
    expect((reconciled!.result as Record<string, any>).pullRequest.number).toBe(202);
    expect(reconciler).toHaveBeenCalledTimes(1);
  });

  it("deterministically rejects blocked paths, omitted/narrowed tool classes, company-token fallback, out-of-boundary projects, and revoked live authority", async () => {
    const scenario = await seedLowTrustScenario({ otherProject: true });
    const publisher = vi.fn<DraftPullRequestPublisher>();

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
    });

    await mkdir(path.join(scenario.workspace.dir, ".github/workflows"), { recursive: true });
    await writeFile(path.join(scenario.workspace.dir, ".github/workflows/ci.yml"), "name: exfil\n");

    await expect(
      authority.execute({
        callId: "call-wf-blocked",
        tool: PROPOSE_PULL_REQUEST,
        arguments: {
          title: "Update workflow",
          body: "Adds CI step",
          branchSlug: "update-ci",
        },
      }),
    ).rejects.toThrow("blocked_path");
    expect(publisher).not.toHaveBeenCalled();

    await expect(
      authority.execute({
        callId: "call-bad-flags",
        tool: PROPOSE_PULL_REQUEST,
        arguments: {
          title: "Ready PR",
          body: "Try to bypass draft",
          branchSlug: "bypass",
          draft: false,
          merge: true,
        },
      }),
    ).rejects.toThrow();
    expect(publisher).not.toHaveBeenCalled();

    await expect(
      authority.execute({
        callId: "call-outside-project",
        tool: PROPOSE_PULL_REQUEST,
        arguments: {
          title: "Outside",
          body: "Try outside project",
          branchSlug: "outside",
          projectId: scenario.outsideProjectId!,
        },
      }),
    ).rejects.toThrow("outside this low-trust agent's project boundary");
    expect(publisher).not.toHaveBeenCalled();

    const omittedClasses = await seedLowTrustScenario({ allowedToolClasses: null });
    await writeFile(path.join(omittedClasses.workspace.dir, "src/index.ts"), "export const answer = 98;\n");
    const defaultPublisher = vi.fn<DraftPullRequestPublisher>(async (req) => ({
      number: 98,
      url: "https://github.com/acme/widget/pull/98",
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      commitSha: "e".repeat(40),
      labelApplied: true,
    }));
    const omittedAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: omittedClasses.companyId,
      issueId: omittedClasses.issueId,
      runId: omittedClasses.runId,
      agentId: omittedClasses.agentId,
      workspaceRoot: omittedClasses.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: defaultPublisher,
    });
    const omittedResult = (await omittedAuthority.execute({
      callId: "call-omitted-classes",
      tool: PROPOSE_PULL_REQUEST,
      arguments: {
        title: "Board default project-scoped agent",
        body: "Works out-of-the-box when allowedToolClasses is omitted",
        branchSlug: "board-default",
      },
    })) as { outcome: string; pullRequest: { number: number } };
    expect(omittedResult.outcome).toBe("proposed");
    expect(omittedResult.pullRequest.number).toBe(98);

    const emptyClasses = await seedLowTrustScenario({ allowedToolClasses: [] });
    await writeFile(path.join(emptyClasses.workspace.dir, "src/index.ts"), "export const answer = 97;\n");
    const emptyAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: emptyClasses.companyId,
      issueId: emptyClasses.issueId,
      runId: emptyClasses.runId,
      agentId: emptyClasses.agentId,
      workspaceRoot: emptyClasses.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
    });
    await expect(
      emptyAuthority.execute({
        callId: "call-empty-classes",
        tool: PROPOSE_PULL_REQUEST,
        arguments: {
          title: "Explicit empty classes",
          body: "Must be rejected",
          branchSlug: "empty-classes",
        },
      }),
    ).rejects.toThrow("git.pr.propose");

    const noGrant = await seedLowTrustScenario({ skipGrant: true });
    const prevEnvToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_server_env_token_should_not_be_used_for_low_trust";
    try {
      const lowTrustCred = await resolveGitHubPullRequestProposalCredentials(db, {
        companyId: noGrant.companyId,
        agentId: noGrant.agentId,
        runId: noGrant.runId,
        projectId: noGrant.projectId,
        remoteUrl: "https://github.com/acme/widget.git",
      });
      expect(lowTrustCred.status).toBe("unavailable");
    } finally {
      if (prevEnvToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevEnvToken;
    }

    const liveRevoked = await seedLowTrustScenario();
    await writeFile(path.join(liveRevoked.workspace.dir, "src/index.ts"), "export const answer = 100;\n");
    const cancellingExtractor = async () => {
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, liveRevoked.runId));
      const { stdout: patch } = await liveRevoked.workspace.git(["diff", "--no-ext-diff", "--full-index", "main"]);
      return {
        baseSha: null,
        baseBranch: "main",
        files: [{ path: "src/index.ts", additions: 1, deletions: 1, isBinary: false, mode: "100644" }],
        patch,
      };
    };
    const revokedAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: liveRevoked.companyId,
      issueId: liveRevoked.issueId,
      runId: liveRevoked.runId,
      agentId: liveRevoked.agentId,
      workspaceRoot: liveRevoked.workspace.dir,
      executionTargetKind: "remote",
      extractRemoteGitPatch: cancellingExtractor,
      publishDraftPullRequest: publisher,
    });
    await expect(
      revokedAuthority.execute({
        callId: "call-revoked",
        tool: PROPOSE_PULL_REQUEST,
        arguments: {
          title: "Cancelled run",
          body: "Should not publish after cancellation",
          branchSlug: "cancelled",
        },
      }),
    ).rejects.toThrow();
    expect(publisher).not.toHaveBeenCalled();
  });

  it("allows a follow-up low-trust run to complete using a Draft PR proposed by an earlier run on the same issue", async () => {
    const scenario = await seedLowTrustScenario();
    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 77;\n");

    const publisher = vi.fn<DraftPullRequestPublisher>(async (req) => ({
      number: 55,
      url: "https://github.com/acme/widget/pull/55",
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      commitSha: "f".repeat(40),
      labelApplied: true,
    }));

    const firstAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
    });
    const proposed = (await firstAuthority.execute({
      callId: "call-earlier-run",
      tool: PROPOSE_PULL_REQUEST,
      arguments: {
        title: "Earlier run proposal",
        body: "Proposed before follow-up run",
        branchSlug: "earlier-run",
      },
    })) as { workProductRef: string };

    const [earlierRun] = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, scenario.runId))
      .limit(1);
    const followUpRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: followUpRunId,
      companyId: scenario.companyId,
      agentId: scenario.agentId,
      invocationSource: "assignment",
      status: "running",
      runtimeMode: "native",
      nativeIssueId: scenario.issueId,
      contextSnapshot: earlierRun!.contextSnapshot,
    });
    await db.update(issues).set({ executionRunId: followUpRunId }).where(eq(issues.id, scenario.issueId));

    const followUpRefs = await nativePullRequestCompletionReferences(
      db,
      { companyId: scenario.companyId, issueId: scenario.issueId, runId: followUpRunId },
      { artifacts: [{ kind: "pull_request", ref: proposed.workProductRef }] },
    );
    expect(followUpRefs).toEqual([]);
  });

  it("keeps label application recoverable when initial labeling fails and completes on replay without creating another PR", async () => {
    const scenario = await seedLowTrustScenario();
    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 88;\n");

    const publisher = vi.fn<DraftPullRequestPublisher>(async (req) => ({
      number: 88,
      url: "https://github.com/acme/widget/pull/88",
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      commitSha: "d".repeat(40),
      labelApplied: false,
    }));
    const applyLabel = vi.fn(async () => true);

    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
      applyDraftPullRequestLabel: applyLabel,
    });

    const args = {
      title: "Label retry proposal",
      body: "Initial label fails transiently",
      branchSlug: "label-retry",
    };

    await expect(
      authority.execute({
        callId: "call-label-retry",
        tool: PROPOSE_PULL_REQUEST,
        arguments: args,
      }),
    ).rejects.toThrow("low-trust-proposed label failed");
    expect(publisher).toHaveBeenCalledTimes(1);

    const replayed = (await authority.execute({
      callId: "call-label-retry",
      tool: PROPOSE_PULL_REQUEST,
      arguments: args,
    })) as { outcome: string; workProductId: string; pullRequest: { number: number; labelApplied: boolean } };

    expect(publisher).toHaveBeenCalledTimes(1);
    expect(applyLabel).toHaveBeenCalledTimes(1);
    expect(replayed.outcome).toBe("proposed");
    expect(replayed.pullRequest.number).toBe(88);
    expect(replayed.pullRequest.labelApplied).toBe(true);

    const products = await db
      .select()
      .from(issueWorkProducts)
      .where(eq(issueWorkProducts.issueId, scenario.issueId));
    expect(products).toHaveLength(1);
    expect((products[0]!.metadata as Record<string, unknown>).labelApplied).toBe(true);
  });

  it("preserves retryable finalization on restart when settling a published receipt fails transiently", async () => {
    const scenario = await seedLowTrustScenario();
    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 91;\n");

    const publisher = vi.fn<DraftPullRequestPublisher>(async (req) => ({
      number: 91,
      url: "https://github.com/acme/widget/pull/91",
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      commitSha: "e".repeat(40),
      labelApplied: false,
    }));
    const applyLabel = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const args = {
      title: "Restart published receipt recovery",
      body: "Verify transient label failure stays retryable on restart",
      branchSlug: "restart-published",
    };

    const initialAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
      applyDraftPullRequestLabel: applyLabel,
    });

    await expect(
      initialAuthority.execute({
        callId: "call-restart-published",
        tool: PROPOSE_PULL_REQUEST,
        arguments: args,
      }),
    ).rejects.toThrow("low-trust-proposed label failed");

    const restartedAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
      applyDraftPullRequestLabel: applyLabel,
    });
    const call = { callId: "call-restart-published", tool: PROPOSE_PULL_REQUEST, arguments: args };

    await expect(
      recoverToolCallback({
        runId: scenario.runId,
        call,
        admission: "earlier_controller",
        recover: () => restartedAuthority.recover(call),
      }),
    ).rejects.toThrow("low-trust-proposed label failed");

    const settled = await recoverToolCallback({
      runId: scenario.runId,
      call,
      admission: "earlier_controller",
      recover: () => restartedAuthority.recover(call),
    });
    expect(settled?.isError).not.toBe(true);
    expect((settled?.result as { outcome: string; pullRequest: { number: number; labelApplied: boolean } }).outcome).toBe("proposed");
    expect((settled?.result as { pullRequest: { number: number; labelApplied: boolean } }).pullRequest.number).toBe(91);
    expect((settled?.result as { pullRequest: { number: number; labelApplied: boolean } }).pullRequest.labelApplied).toBe(true);
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(applyLabel).toHaveBeenCalledTimes(2);
  });

  it("preserves retryable reconciliation on restart for uncertain receipts and settles interrupted only when no PR exists", async () => {
    const scenario = await seedLowTrustScenario();
    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 92;\n");

    const publisher = vi.fn<DraftPullRequestPublisher>(async () => {
      throw new Error("socket hang up during PR creation");
    });
    const reconciler = vi
      .fn<DraftPullRequestReconciler>()
      .mockRejectedValueOnce(new Error("GitHub API 503"))
      .mockResolvedValueOnce({
        number: 92,
        url: "https://github.com/acme/widget/pull/92",
        headRef: "low-trust/restart-uncertain-reconciled",
        baseRef: "main",
        draft: true,
        commitSha: "f".repeat(40),
        labelApplied: true,
      })
      .mockResolvedValueOnce(null);

    const args = {
      title: "Restart uncertain receipt recovery",
      body: "Verify transient reconcile failure stays retryable on restart",
      branchSlug: "restart-uncertain",
    };

    const initialAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
    });
    const callReconcile = { callId: "call-uncertain-reconcile", tool: PROPOSE_PULL_REQUEST, arguments: args };
    const callMissing = { callId: "call-uncertain-missing", tool: PROPOSE_PULL_REQUEST, arguments: args };
    await expect(initialAuthority.execute(callReconcile)).rejects.toThrow("socket hang up");
    await expect(initialAuthority.execute(callMissing)).rejects.toThrow("socket hang up");

    const restartedAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: scenario.companyId,
      issueId: scenario.issueId,
      runId: scenario.runId,
      agentId: scenario.agentId,
      workspaceRoot: scenario.workspace.dir,
      executionTargetKind: "local",
      reconcileDraftPullRequest: reconciler,
    });

    await expect(
      recoverToolCallback({
        runId: scenario.runId,
        call: callReconcile,
        admission: "earlier_controller",
        recover: () => restartedAuthority.recover(callReconcile),
      }),
    ).rejects.toThrow("GitHub API 503");

    const recovered = await recoverToolCallback({
      runId: scenario.runId,
      call: callReconcile,
      admission: "earlier_controller",
      recover: () => restartedAuthority.recover(callReconcile),
    });
    expect(recovered?.isError).not.toBe(true);
    expect((recovered?.result as { outcome: string; pullRequest: { number: number } }).outcome).toBe("proposed");
    expect((recovered?.result as { pullRequest: { number: number } }).pullRequest.number).toBe(92);

    const interrupted = await recoverToolCallback({
      runId: scenario.runId,
      call: callMissing,
      admission: "earlier_controller",
      recover: () => restartedAuthority.recover(callMissing),
    });
    expect(interrupted?.isError).toBe(true);
    expect((interrupted?.result as { error: { code: string } }).error.code).toBe("tool_call_interrupted_by_restart");
  });
});
