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
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { githubCredentialsFixture } from "../../__tests__/helpers/github-credentials-fixture.js";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { resolveGitHubOperationCredentials } from "../github-operation-credentials.js";
import { verifyNativePullRequestCompletion } from "./native-pull-request-completion.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { LOW_TRUST_PR_LABEL } from "./propose-pull-request-safety.js";
import { PROPOSE_PULL_REQUEST, type DraftPullRequestPublisher } from "./propose-pull-request-tool.js";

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
    allowedToolClasses?: string[];
    otherProject?: boolean;
    standardTrust?: boolean;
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
    await fixture.grant(binding, "A");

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
                ...(opts?.allowedToolClasses !== undefined
                  ? { allowedToolClasses: opts.allowedToolClasses }
                  : {}),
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

  it("opens a Draft PR on low-trust/* with zero sandbox credentials, registers quarantined work product, replays idempotently, and satisfies low-trust completion", async () => {
    const scenario = await seedLowTrustScenario();

    // 1. Verify raw GitHub credentials remain denied for low-trust sandboxes.
    const runtimeCreds = await resolveGitHubOperationCredentials(db, {
      companyId: scenario.companyId,
      agentId: scenario.agentId,
      runId: scenario.runId,
    });
    expect(runtimeCreds.status).toBe("unavailable");
    expect(runtimeCreds.env).toEqual({});

    // 2. Agent edits a file inside its isolated workspace (no GitHub tokens in sandbox).
    await writeFile(path.join(scenario.workspace.dir, "src/index.ts"), "export const answer = 42;\n");

    const publisher = vi.fn<DraftPullRequestPublisher>(async (req) => ({
      number: 101,
      url: `https://github.com/${req.owner}/${req.repo}/pull/101`,
      headRef: req.branchName,
      baseRef: req.baseBranch,
      draft: true,
      labelApplied: true,
      commitSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    }));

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
    expect(first.pullRequest.headRef).toMatch(/^low-trust\/fix-answer-constant-[a-f0-9]{8}$/);

    // 3. Verify quarantined pull_request work product was registered.
    const [wp] = await db
      .select()
      .from(issueWorkProducts)
      .where(and(eq(issueWorkProducts.id, first.workProductId), eq(issueWorkProducts.companyId, scenario.companyId)));
    expect(wp).toBeTruthy();
    expect(wp!.type).toBe("pull_request");
    expect(wp!.status).toBe("draft");
    expect(wp!.url).toBe("https://github.com/acme/widget/pull/101");
    expect(wp!.sourceTrust).toMatchObject({
      preset: LOW_TRUST_REVIEW_PRESET,
      disposition: "quarantined",
      sourceIssueId: scenario.issueId,
      sourceRunId: scenario.runId,
      sourceAgentId: scenario.agentId,
    });
    expect(wp!.metadata).toMatchObject({
      repo: "acme/widget",
      number: 101,
      draft: true,
      proposedByLowTrust: true,
      label: LOW_TRUST_PR_LABEL,
    });

    // 4. Retry with same callId replays durable receipt without calling publisher again.
    const replayed = await authority.execute({
      callId: "call-propose-1",
      tool: PROPOSE_PULL_REQUEST,
      arguments: callArgs,
    });
    expect(replayed).toEqual(first);
    expect(publisher).toHaveBeenCalledTimes(1);

    // 5. Completion contract accepts low-trust Draft PR proposal (by work_product ref or URL) without requiring merge.
    await expect(
      verifyNativePullRequestCompletion(db, scenario, {
        artifacts: [{ kind: "pull_request", ref: `work_product:${first.workProductId}` }],
      }),
    ).resolves.toEqual(new Set());

    await expect(
      verifyNativePullRequestCompletion(db, scenario, {
        artifacts: [{ kind: "pull_request", ref: "https://github.com/acme/widget/pull/101" }],
      }),
    ).resolves.toEqual(new Set());

    // 6. Unproposed arbitrary PR URL on the same low-trust run still fails closed!
    await expect(
      verifyNativePullRequestCompletion(db, scenario, {
        artifacts: [{ kind: "pull_request", ref: "https://github.com/acme/widget/pull/999" }],
      }),
    ).rejects.toThrow("not been verified as merged");
  });

  it("deterministically rejects .github/workflows/** edits, disallowed schema flags, out-of-boundary projects, and narrowed tool classes", async () => {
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

    // Attempt to modify .github/workflows/**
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

    // Attempt to pass draft=false or merge=true or headBranch="main"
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

    // Attempt to target a project outside boundary.projectIds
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

    // Narrowed boundary excluding git.pr.propose
    const restricted = await seedLowTrustScenario({ allowedToolClasses: ["git.read"] });
    await writeFile(path.join(restricted.workspace.dir, "src/index.ts"), "export const answer = 99;\n");
    const restrictedAuthority = new PaperclipRunnerToolAuthority(db, {
      companyId: restricted.companyId,
      issueId: restricted.issueId,
      runId: restricted.runId,
      agentId: restricted.agentId,
      workspaceRoot: restricted.workspace.dir,
      executionTargetKind: "local",
      publishDraftPullRequest: publisher,
    });
    await expect(
      restrictedAuthority.execute({
        callId: "call-restricted",
        tool: PROPOSE_PULL_REQUEST,
        arguments: {
          title: "Restricted",
          body: "Should be denied",
          branchSlug: "restricted",
        },
      }),
    ).rejects.toThrow("git.pr.propose");
    expect(publisher).not.toHaveBeenCalled();
  });
});
