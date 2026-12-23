import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import {
  isLowTrustPullRequestProposalToolAllowed,
  LOW_TRUST_PR_PROPOSE_TOOL_CLASS,
  LOW_TRUST_TOOL_CLASSES,
} from "@paperclipai/shared";
import {
  assertLowTrustProposalBranchName,
  buildLowTrustProposalBranchName,
  buildLowTrustPullRequestBody,
  LOW_TRUST_PR_LABEL,
  sanitizeBranchSlug,
  validateBaseBranchName,
  validateProposedPullRequestPatch,
} from "./propose-pull-request-safety.js";
import {
  createPluginGitPatchExtractor,
  createRemoteGitPatchExtractor,
  extractLocalWorkspaceGitPatch,
  parseGitHubRepositoryUrl,
  proposePullRequestSchema,
  publishLowTrustDraftPullRequest,
} from "./propose-pull-request-tool.js";

const execFileAsync = promisify(execFile);

const CLEAN_PATCH = [
  "diff --git a/src/fix.ts b/src/fix.ts",
  "index 1111111..2222222 100644",
  "--- a/src/fix.ts",
  "+++ b/src/fix.ts",
  "@@ -1 +1,2 @@",
  " export const ok = true;",
  "+export const fixed = true;",
  "",
].join("\n");

describe("propose-pull-request safety gate and trust policy", () => {
  it("defaults omitted allowedToolClasses to LOW_TRUST_TOOL_CLASSES while preserving explicit empty or narrowed lists", () => {
    expect(LOW_TRUST_TOOL_CLASSES).toContain(LOW_TRUST_PR_PROPOSE_TOOL_CLASS);
    expect(
      isLowTrustPullRequestProposalToolAllowed({
        projectIds: ["11111111-1111-4111-8111-111111111111"],
      }),
    ).toBe(true);
    expect(
      isLowTrustPullRequestProposalToolAllowed({
        projectIds: [],
      }),
    ).toBe(false);
    expect(
      isLowTrustPullRequestProposalToolAllowed({
        projectIds: ["11111111-1111-4111-8111-111111111111"],
        allowedToolClasses: ["git.read", "git.pr.propose"],
      }),
    ).toBe(true);
    expect(
      isLowTrustPullRequestProposalToolAllowed({
        projectIds: ["11111111-1111-4111-8111-111111111111"],
        allowedToolClasses: ["git.read"],
      }),
    ).toBe(false);
    expect(
      isLowTrustPullRequestProposalToolAllowed({
        projectIds: ["11111111-1111-4111-8111-111111111111"],
        allowedToolClasses: [],
      }),
    ).toBe(false);
    expect(
      isLowTrustPullRequestProposalToolAllowed({
        projectIds: [],
        allowedToolClasses: ["git.pr.propose"],
      }),
    ).toBe(false);
  });

  it("enforces the low-trust/<slug>-<id> branch prefix and rejects arbitrary branch names", () => {
    expect(sanitizeBranchSlug("Fix Login Crash!! /../main")).toBe("fix-login-crash-main");
    expect(sanitizeBranchSlug("   !!!   ")).toBe("proposal");

    const branch = buildLowTrustProposalBranchName("Fix Null Check", "a1b2c3d4");
    expect(branch).toBe("low-trust/fix-null-check-a1b2c3d4");
    expect(() => assertLowTrustProposalBranchName(branch)).not.toThrow();

    for (const invalid of [
      "main",
      "master",
      "feat/my-branch",
      "low-trust/no-hex-suffix",
      "low-trust/../main-a1b2c3d4",
      "LOW-TRUST/fix-a1b2c3d4",
    ]) {
      expect(() => assertLowTrustProposalBranchName(invalid)).toThrow();
    }

    expect(validateBaseBranchName("main")).toBe("main");
    expect(validateBaseBranchName("release/v2")).toBe("release/v2");
    for (const badBase of ["-flag", "main..evil", "bad branch", "foo@{1}", "main.lock"]) {
      expect(() => validateBaseBranchName(badBase)).toThrow();
    }
  });

  it("rejects raw branch, draft=false, ready-for-review, merge, and force flags in tool input schema", () => {
    const valid = proposePullRequestSchema.safeParse({
      title: "Fix null dereference in parser",
      body: "Adds a guard and unit test.",
      branchSlug: "fix-parser-null",
    });
    expect(valid.success).toBe(true);

    for (const forbiddenExtra of [
      { headBranch: "main" },
      { draft: false },
      { readyForReview: true },
      { merge: true },
      { force: true },
    ]) {
      const parsed = proposePullRequestSchema.safeParse({
        title: "Fix null dereference",
        body: "Details",
        branchSlug: "fix-parser-null",
        ...forbiddenExtra,
      });
      expect(parsed.success).toBe(false);
    }
  });

  it("accepts a clean text diff and builds deterministic provenance banner", () => {
    const res = validateProposedPullRequestPatch({
      files: [{ path: "src/fix.ts", additions: 1, deletions: 0, isBinary: false, mode: "100644" }],
      patch: CLEAN_PATCH,
    });
    expect(res).toEqual({
      ok: true,
      summary: {
        changedFiles: 1,
        additions: 1,
        deletions: 0,
        diffBytes: Buffer.byteLength(CLEAN_PATCH, "utf8"),
        paths: ["src/fix.ts"],
      },
    });

    const body = buildLowTrustPullRequestBody("Fixes issue #42.", {
      issueIdentifier: "ACME-42",
      issueId: "11111111-1111-4111-8111-111111111111",
      agentName: "Support Triage",
      agentId: "22222222-2222-4222-8222-222222222222",
      branchName: "low-trust/fix-42-a1b2c3d4",
      baseBranch: "main",
      changedFiles: 1,
      additions: 1,
      deletions: 0,
    });
    expect(body).toContain(LOW_TRUST_PR_LABEL);
    expect(body).toContain("Draft PR");
    expect(body).toContain("low-trust/fix-42-a1b2c3d4");
    expect(body).toContain("Fixes issue #42.");
  });

  it("hard-blocks .github/workflows/** and .git/** including quoted headers, renames, and summary mismatches", () => {
    for (const blockedPath of [
      ".github/workflows/ci.yml",
      ".GITHUB/WORKFLOWS/release.yaml",
      ".github/workflows",
      ".git/config",
      ".git/hooks/pre-push",
      "sub/.git/HEAD",
    ]) {
      const res = validateProposedPullRequestPatch({
        files: [{ path: blockedPath, additions: 1, deletions: 0, isBinary: false }],
        patch: CLEAN_PATCH,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("blocked_path");
    }

    const quotedWorkflowPatch = [
      'diff --git "a/.github/workflows/ci\\".yml" "b/.github/workflows/ci\\".yml"',
      "--- /dev/null",
      '+++ "b/.github/workflows/ci\\".yml"',
      "@@ -0,0 +1 @@",
      "+name: pwn",
    ].join("\n");
    const quotedResult = validateProposedPullRequestPatch({
      files: [{ path: "src/innocent.ts", additions: 1, deletions: 0, isBinary: false }],
      patch: quotedWorkflowPatch,
    });
    expect(quotedResult.ok).toBe(false);
    if (!quotedResult.ok) expect(quotedResult.code).toBe("blocked_path");

    const renamePatch = [
      "diff --git a/src/innocent.ts b/src/innocent.ts",
      "rename from src/innocent.ts",
      "rename to .github/workflows/evil.yml",
      "--- a/src/innocent.ts",
      "+++ b/.github/workflows/evil.yml",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const renameResult = validateProposedPullRequestPatch({
      files: [{ path: "src/innocent.ts", additions: 1, deletions: 1, isBinary: false }],
      patch: renamePatch,
    });
    expect(renameResult.ok).toBe(false);
    if (!renameResult.ok) expect(renameResult.code).toBe("blocked_path");

    const mismatchResult = validateProposedPullRequestPatch({
      files: [{ path: "src/other.ts", additions: 1, deletions: 0, isBinary: false }],
      patch: CLEAN_PATCH,
    });
    expect(mismatchResult.ok).toBe(false);
    if (!mismatchResult.ok) expect(mismatchResult.code).toBe("invalid_path");
  });

  it("blocks binary files, symlink/submodule additions/deletions/replacements, empty diffs, and caps", () => {
    expect(validateProposedPullRequestPatch({ files: [], patch: "" })).toMatchObject({
      ok: false,
      code: "empty_diff",
    });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "assets/logo.png", additions: 0, deletions: 0, isBinary: true }],
        patch: CLEAN_PATCH,
      }),
    ).toMatchObject({ ok: false, code: "binary_file" });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "assets/logo.png", additions: 0, deletions: 0, isBinary: false }],
        patch: "diff --git a/assets/logo.png b/assets/logo.png\nGIT binary patch\nliteral 4\n",
      }),
    ).toMatchObject({ ok: false, code: "binary_file" });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "link.txt", additions: 1, deletions: 0, isBinary: false, mode: "120000" }],
        patch: CLEAN_PATCH,
      }),
    ).toMatchObject({ ok: false, code: "unsupported_file_mode" });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "link.txt", additions: 0, deletions: 1, isBinary: false, mode: null, oldMode: "120000" }],
        patch: CLEAN_PATCH,
      }),
    ).toMatchObject({ ok: false, code: "unsupported_file_mode" });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "submod", additions: 1, deletions: 1, isBinary: false, mode: "100644", oldMode: "160000" }],
        patch: CLEAN_PATCH,
      }),
    ).toMatchObject({ ok: false, code: "unsupported_file_mode" });

    expect(
      validateProposedPullRequestPatch({
        files: [
          { path: "a.ts", additions: 1, deletions: 0, isBinary: false },
          { path: "b.ts", additions: 1, deletions: 0, isBinary: false },
        ],
        patch: CLEAN_PATCH,
        limits: { maxFiles: 1 },
      }),
    ).toMatchObject({ ok: false, code: "too_many_files" });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "src/fix.ts", additions: 10, deletions: 5, isBinary: false }],
        patch: CLEAN_PATCH,
        limits: { maxChangedLines: 10 },
      }),
    ).toMatchObject({ ok: false, code: "too_many_changed_lines" });

    expect(
      validateProposedPullRequestPatch({
        files: [{ path: "src/fix.ts", additions: 1, deletions: 0, isBinary: false }],
        patch: CLEAN_PATCH,
        limits: { maxDiffBytes: 10 },
      }),
    ).toMatchObject({ ok: false, code: "diff_too_large" });
  });

  it("blocks diffs containing secret patterns including added lines starting with ++", () => {
    const fakeToken = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const secretPatch = [
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1 +1,2 @@",
      " export const a = 1;",
      `+++counter; // ${fakeToken}`,
    ].join("\n");
    const res = validateProposedPullRequestPatch({
      files: [{ path: "src/config.ts", additions: 1, deletions: 0, isBinary: false }],
      patch: secretPatch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("secret_detected");
      expect(res.reason).toContain("github_pat");
      expect(res.reason).not.toContain(fakeToken);
    }
  });

  it("parses HTTPS, SSH, and owner/repo GitHub repository identifiers", () => {
    expect(parseGitHubRepositoryUrl("https://github.com/acme/widget.git")).toEqual({
      hostname: "github.com",
      owner: "acme",
      repo: "widget",
      httpsUrl: "https://github.com/acme/widget.git",
      fullName: "acme/widget",
    });
    expect(parseGitHubRepositoryUrl("git@github.com:acme/widget.git")).toEqual({
      hostname: "github.com",
      owner: "acme",
      repo: "widget",
      httpsUrl: "https://github.com/acme/widget.git",
      fullName: "acme/widget",
    });
    expect(parseGitHubRepositoryUrl("acme/widget")).toEqual({
      hostname: "github.com",
      owner: "acme",
      repo: "widget",
      httpsUrl: "https://github.com/acme/widget.git",
      fullName: "acme/widget",
    });
  });

  it("extracts changes without mutating index, catches symlink deletions/replacements, and fails closed on missing baseBranch", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-extract-test-"));
    try {
      const git = (args: string[]) =>
        execFileAsync("git", args, {
          cwd: tmp,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmp,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      await git(["init", "-b", "main"]);
      await mkdir(path.join(tmp, "src"), { recursive: true });
      await writeFile(path.join(tmp, "src/app.ts"), "export const v = 1;\n");
      await symlink("src/app.ts", path.join(tmp, "app-link"));
      await git(["add", "."]);
      await git(["commit", "-m", "initial"]);

      await git(["checkout", "-b", "work"]);
      await writeFile(path.join(tmp, "src/app.ts"), "export const v = 2;\n");
      await git(["add", "src/app.ts"]);
      await git(["commit", "-m", "bump v"]);
      await writeFile(path.join(tmp, "src/untracked.ts"), "export const extra = true;\n");

      const extracted = await extractLocalWorkspaceGitPatch({
        workspaceRoot: tmp,
        baseBranch: "main",
      });
      expect(extracted.files.map((f) => f.path).sort()).toEqual(["src/app.ts", "src/untracked.ts"]);
      expect(extracted.patch).toContain("export const v = 2;");
      expect(extracted.patch).toContain("export const extra = true;");

      const { stdout: status } = await git(["status", "--porcelain"]);
      expect(status).toContain("?? src/untracked.ts");

      await expect(
        extractLocalWorkspaceGitPatch({
          workspaceRoot: tmp,
          baseBranch: "nonexistent-base",
        }),
      ).rejects.toThrow("Could not resolve base branch");

      await unlink(path.join(tmp, "app-link"));
      const deletedLink = await extractLocalWorkspaceGitPatch({
        workspaceRoot: tmp,
        baseBranch: "main",
      });
      const deletedCheck = validateProposedPullRequestPatch({
        files: deletedLink.files,
        patch: deletedLink.patch,
      });
      expect(deletedCheck).toMatchObject({ ok: false, code: "unsupported_file_mode" });

      await writeFile(path.join(tmp, "app-link"), "now a regular file\n");
      const replacedLink = await extractLocalWorkspaceGitPatch({
        workspaceRoot: tmp,
        baseBranch: "main",
      });
      const replacedCheck = validateProposedPullRequestPatch({
        files: replacedLink.files,
        patch: replacedLink.patch,
      });
      expect(replacedCheck).toMatchObject({ ok: false, code: "unsupported_file_mode" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("finds a same-size edit made in the same timestamp tick as the last index write", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-racy-test-"));
    try {
      const git = (args: string[]) =>
        execFileAsync("git", args, {
          cwd: tmp,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmp,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      const tick = new Date("2026-01-01T00:00:00.000Z");
      const file = path.join(tmp, "app.ts");
      await git(["init", "-b", "main"]);
      await git(["config", "core.trustctime", "false"]);
      await writeFile(file, "export const v = 1;\n");
      await utimes(file, tick, tick);
      await git(["add", "."]);
      await git(["commit", "-m", "initial"]);
      await writeFile(file, "export const v = 2;\n");
      await utimes(file, tick, tick);
      await utimes(path.join(tmp, ".git/index"), tick, tick);

      const local = await extractLocalWorkspaceGitPatch({ workspaceRoot: tmp, baseBranch: "main" });
      expect(local.patch).toContain("export const v = 2;");

      const remote = await createRemoteGitPatchExtractor(tmp, {
        execute: async ({ command, args }) => {
          const { stdout, stderr } = await execFileAsync(command, args ?? [], { cwd: tmp });
          return { exitCode: 0, stdout, stderr, signal: null, timedOut: false, pid: 1001, startedAt: tick.toISOString() };
        },
      })({ baseBranch: "main" });
      expect(remote.patch).toContain("export const v = 2;");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces remote workspace confinement in createRemoteGitPatchExtractor and createPluginGitPatchExtractor", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-remote-test-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-outside-"));
    try {
      const repoDir = path.join(tmp, "repo");
      await mkdir(repoDir, { recursive: true });
      const git = (cwd: string, args: string[]) =>
        execFileAsync("git", args, {
          cwd,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmp,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      await git(repoDir, ["init", "-b", "main"]);
      await writeFile(path.join(repoDir, "app.ts"), "export const v = 1;\n");
      await git(repoDir, ["add", "."]);
      await git(repoDir, ["commit", "-m", "initial"]);
      await writeFile(path.join(repoDir, "app.ts"), "export const v = 2;\n");

      await symlink(outside, path.join(tmp, "escape-link"));

      const runner: Pick<CommandManagedRuntimeRunner, "execute"> = {
        execute: async ({ command, args, bypassSession }) => {
          expect(bypassSession).toBe(true);
          try {
            const { stdout, stderr } = await execFileAsync(command, args ?? [], { cwd: tmp });
            return { exitCode: 0, stdout, stderr, signal: null, timedOut: false, pid: 1001, startedAt: new Date(0).toISOString() };
          } catch (err: unknown) {
            const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
            return {
              exitCode: typeof e?.code === "number" ? e.code : 1,
              stdout: String(e?.stdout ?? ""),
              stderr: String(e?.stderr ?? ""),
              signal: null,
              timedOut: false,
              pid: 1001,
              startedAt: new Date(0).toISOString(),
            };
          }
        },
      };

      const extractor = createRemoteGitPatchExtractor(tmp, runner);
      const ok = await extractor({ workspacePath: "repo", baseBranch: "main" });
      expect(ok.files.map((f) => f.path)).toEqual(["app.ts"]);
      expect(ok.patch).toContain("export const v = 2;");

      for (const badPath of ["../outside", "/etc", ".paperclip/internal", "escape-link"]) {
        await expect(extractor({ workspacePath: badPath, baseBranch: "main" })).rejects.toThrow();
      }
      await expect(extractor({ workspacePath: "repo", baseBranch: "missing-branch" })).rejects.toThrow(
        "Could not resolve base branch",
      );

      await writeFile(path.join(repoDir, "huge.txt"), `${"x".repeat(400_000)}\n`);
      await expect(extractor({ workspacePath: "repo", baseBranch: "main" })).rejects.toThrow(
        "maximum capture size",
      );
      await rm(path.join(repoDir, "huge.txt"));

      const oversizedStdoutExtractor = createRemoteGitPatchExtractor(tmp, {
        execute: async () => ({
          exitCode: 0,
          stdout: `BASE_SHA=${"a".repeat(40)}\nPATCH=${"A".repeat(1_500_000)}\n`,
          stderr: "",
          signal: null,
          timedOut: false,
          pid: 1002,
          startedAt: new Date(0).toISOString(),
        }),
      });
      await expect(oversizedStdoutExtractor({ workspacePath: "repo", baseBranch: "main" })).rejects.toThrow(
        "maximum capture size",
      );

      const pluginExtractor = createPluginGitPatchExtractor(async (filePath) => {
        expect(filePath).toBe("proposal.patch");
        return Buffer.from(CLEAN_PATCH, "utf8");
      });
      await expect(pluginExtractor({ baseBranch: "main" })).rejects.toThrow("patchPath");
      await expect(pluginExtractor({ patchPath: "../escape.patch", baseBranch: "main" })).rejects.toThrow("Invalid patchPath");
      const pluginExtracted = await pluginExtractor({ patchPath: "proposal.patch", baseBranch: "main" });
      expect(pluginExtracted.files.map((f) => f.path)).toEqual(["src/fix.ts"]);
      expect(pluginExtracted.patch).toBe(CLEAN_PATCH);
    } finally {
      await rm(tmp, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("publishes a Draft PR on low-trust/*, re-validates on controller, and rejects non-low-trust branches", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-publish-test-"));
    const bareRemote = path.join(tmp, "remote.git");
    const seedDir = path.join(tmp, "seed");
    try {
      const git = (cwd: string, args: string[]) =>
        execFileAsync("git", args, {
          cwd,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmp,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      await mkdir(bareRemote, { recursive: true });
      await git(bareRemote, ["init", "--bare", "-b", "main"]);
      await git(tmp, ["clone", bareRemote, seedDir]);
      await mkdir(path.join(seedDir, "src"), { recursive: true });
      await writeFile(path.join(seedDir, "src/fix.ts"), "export const ok = true;\n");
      await git(seedDir, ["add", "."]);
      await git(seedDir, ["commit", "-m", "initial"]);
      await git(seedDir, ["push", "-u", "origin", "main"]);
      const baseSha = (await git(seedDir, ["rev-parse", "HEAD"])).stdout.trim();

      await writeFile(path.join(seedDir, "src/fix.ts"), "export const ok = true;\nexport const fixed = true;\n");
      const extracted = await extractLocalWorkspaceGitPatch({ workspaceRoot: seedDir, baseBranch: "main" });

      const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ method, url: String(url), body: parsedBody });
        if (method === "GET" && String(url).includes("/pulls?")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && String(url).endsWith("/pulls")) {
          return new Response(JSON.stringify({ number: 77, html_url: "https://github.com/acme/widget/pull/77", draft: true }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify([{ name: LOW_TRUST_PR_LABEL }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const published = await publishLowTrustDraftPullRequest({
        repoUrl: bareRemote,
        hostname: "github.com",
        owner: "acme",
        repo: "widget",
        baseBranch: "main",
        baseSha,
        branchName: "low-trust/fix-ok-1234abcd",
        title: "Add fixed export",
        body: "Low-trust body",
        patch: extracted.patch,
        token: "test-secret-token",
        authorName: "Low-Trust Bot",
        authorEmail: "bot@example.com",
        fetchImpl: fetchMock as never,
      });

      expect(published).toMatchObject({
        number: 77,
        url: "https://github.com/acme/widget/pull/77",
        headRef: "low-trust/fix-ok-1234abcd",
        baseRef: "main",
        draft: true,
        labelApplied: true,
      });
      expect(published.commitSha).toMatch(/^[a-f0-9]{40}$/);

      const { stdout: refs } = await git(bareRemote, ["for-each-ref", "--format=%(refname)"]);
      expect(refs).toContain("refs/heads/low-trust/fix-ok-1234abcd");

      const postCalls = calls.filter((c) => c.method === "POST");
      expect(postCalls).toHaveLength(2);
      expect(postCalls[0]!.url).toContain("/repos/acme/widget/pulls");
      expect(postCalls[0]!.body).toMatchObject({
        head: "low-trust/fix-ok-1234abcd",
        base: "main",
        draft: true,
      });
      expect(postCalls[1]!.url).toContain("/repos/acme/widget/issues/77/labels");
      expect(postCalls[1]!.body).toEqual({ labels: [LOW_TRUST_PR_LABEL] });

      const workflowPatch = [
        "diff --git a/.github/workflows/evil.yml b/.github/workflows/evil.yml",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/.github/workflows/evil.yml",
        "@@ -0,0 +1 @@",
        "+name: evil",
        "",
      ].join("\n");
      await expect(
        publishLowTrustDraftPullRequest({
          repoUrl: bareRemote,
          hostname: "github.com",
          owner: "acme",
          repo: "widget",
          baseBranch: "main",
          baseSha,
          branchName: "low-trust/evil-wf-1234abcd",
          title: "Evil workflow",
          body: "Should be blocked on controller",
          patch: workflowPatch,
          token: "test-secret-token",
          authorName: "Low-Trust Bot",
          authorEmail: "bot@example.com",
          fetchImpl: fetchMock as never,
        }),
      ).rejects.toThrow("blocked_path");

      const callsBeforeCancel = calls.length;
      await expect(
        publishLowTrustDraftPullRequest({
          repoUrl: bareRemote,
          hostname: "github.com",
          owner: "acme",
          repo: "widget",
          baseBranch: "main",
          baseSha,
          branchName: "low-trust/cancelled-before-push-1234abcd",
          title: "Cancelled before push",
          body: "Should abort before push",
          patch: extracted.patch,
          token: "test-secret-token",
          authorName: "Low-Trust Bot",
          authorEmail: "bot@example.com",
          fetchImpl: fetchMock as never,
          authorizeBeforeRemoteWrite: async () => {
            throw new Error("Run cancelled during checkout");
          },
        }),
      ).rejects.toThrow("Run cancelled during checkout");
      const { stdout: refsAfterPushCancel } = await git(bareRemote, ["for-each-ref", "--format=%(refname)"]);
      expect(refsAfterPushCancel).not.toContain("low-trust/cancelled-before-push-1234abcd");
      expect(calls.slice(callsBeforeCancel).filter((c) => c.method === "POST")).toHaveLength(0);

      let remoteWriteChecks = 0;
      await expect(
        publishLowTrustDraftPullRequest({
          repoUrl: bareRemote,
          hostname: "github.com",
          owner: "acme",
          repo: "widget",
          baseBranch: "main",
          baseSha,
          branchName: "low-trust/cancelled-before-pr-1234abcd",
          title: "Cancelled before PR create",
          body: "Should delete pushed branch and abort",
          patch: extracted.patch,
          token: "test-secret-token",
          authorName: "Low-Trust Bot",
          authorEmail: "bot@example.com",
          fetchImpl: fetchMock as never,
          authorizeBeforeRemoteWrite: async () => {
            remoteWriteChecks += 1;
            if (remoteWriteChecks === 2) {
              throw new Error("Run cancelled after push");
            }
          },
        }),
      ).rejects.toThrow("Run cancelled after push");
      const { stdout: refsAfterPrCancel } = await git(bareRemote, ["for-each-ref", "--format=%(refname)"]);
      expect(refsAfterPrCancel).not.toContain("low-trust/cancelled-before-pr-1234abcd");

      await expect(
        publishLowTrustDraftPullRequest({
          repoUrl: bareRemote,
          hostname: "github.com",
          owner: "acme",
          repo: "widget",
          baseBranch: "main",
          baseSha,
          branchName: "main",
          title: "Bad push",
          body: "Should fail",
          patch: extracted.patch,
          token: "test-secret-token",
          authorName: "Low-Trust Bot",
          authorEmail: "bot@example.com",
          fetchImpl: fetchMock as never,
        }),
      ).rejects.toThrow("Invalid low-trust proposal branch name");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
