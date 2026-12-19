import { execFile } from "node:child_process";
import { copyFile, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { agents, heartbeatRuns, issues, issueWorkProducts, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { isLowTrustPullRequestProposalToolAllowed, isUuidLike } from "@paperclipai/shared";
import { badRequest, forbidden, unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { buildGitAuthInvocation, scrubGitCredentialText } from "../git-credentials.js";
import { ghFetch, gitHubApiBase, isGitHubDotCom } from "../github-fetch.js";
import { resolveGitHubPullRequestProposalCredentials } from "../github-operation-credentials.js";
import { normalizeProjectRepositoryUrl } from "../project-repositories.js";
import { buildLowTrustSourceTrust } from "../source-trust.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import {
  assertLowTrustProposalBranchName,
  buildLowTrustProposalBranchName,
  buildLowTrustPullRequestBody,
  deriveShortProposalId,
  LOW_TRUST_PR_LABEL,
  MAX_PROPOSED_PR_DIFF_BYTES,
  validateBaseBranchName,
  validateProposedPullRequestPatch,
  type ProposedPatchFileEntry,
} from "./propose-pull-request-safety.js";

const execFileAsync = promisify(execFile);

export const PROPOSE_PULL_REQUEST = "propose_pull_request" as const;

const GIT_READ_TIMEOUT_MS = 30_000;
const GIT_NETWORK_TIMEOUT_MS = 120_000;
const GITHUB_API_TIMEOUT_MS = 30_000;
const MAX_PATCH_CAPTURE_BYTES = MAX_PROPOSED_PR_DIFF_BYTES + 64 * 1024;

export const proposePullRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).describe("Short, descriptive pull request title."),
  body: z.string().trim().min(1).max(30_000).describe("Pull request description explaining the change and verification."),
  branchSlug: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("Short lowercase slug for the proposal branch. The controller enforces the low-trust/<slug>-<id> prefix."),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Target base branch in the repository. Defaults to the repository's configured base branch."),
  projectId: z
    .uuid()
    .optional()
    .describe("Authorized Paperclip project UUID. Defaults to the active task's project."),
  repository: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional GitHub repository disambiguator (owner/repo, HTTPS URL, or workspace name) when a project has multiple repositories."),
  workspacePath: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional workspace-relative path to the git checkout if it is in a subdirectory of the task workspace."),
}).strict();

export type ProposePullRequestInput = z.infer<typeof proposePullRequestSchema>;

export const PROPOSE_PULL_REQUEST_DEFINITION = {
  name: PROPOSE_PULL_REQUEST,
  description:
    "Propose a Draft Pull Request from your isolated workspace changes using controller-managed GitHub credentials. "
    + "The controller reads and validates your diff (blocking .github/workflows/**, .git/**, binary files, oversized diffs, and secret patterns), "
    + "pushes to a controller-enforced low-trust/* branch, opens a Draft PR with the low-trust-proposed provenance banner/label, "
    + "and registers it as a quarantined pull_request work product on this task. Low-trust agents never receive GitHub tokens and cannot mark PRs ready or merge them.",
  inputSchema: z.toJSONSchema(proposePullRequestSchema),
};

export interface ExtractedWorkspaceGitPatch {
  readonly baseSha: string;
  readonly baseBranch: string | null;
  readonly files: readonly ProposedPatchFileEntry[];
  readonly patch: string;
}

export type RemoteGitPatchExtractor = (input: {
  workspacePath?: string;
  baseBranch?: string;
}) => Promise<ExtractedWorkspaceGitPatch>;

export interface PublishedDraftPullRequest {
  readonly number: number;
  readonly url: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly draft: true;
  readonly labelApplied: boolean;
  readonly commitSha: string;
}

export type DraftPullRequestPublisher = (input: {
  repoUrl: string;
  hostname: string;
  owner: string;
  repo: string;
  baseBranch: string;
  baseSha: string;
  branchName: string;
  title: string;
  body: string;
  patch: string;
  token: string;
  authorName: string;
  authorEmail: string;
}) => Promise<PublishedDraftPullRequest>;

export interface ParsedGitHubRepo {
  readonly hostname: string;
  readonly owner: string;
  readonly repo: string;
  readonly httpsUrl: string;
  readonly fullName: string;
}

export function parseGitHubRepositoryUrl(rawUrl: string): ParsedGitHubRepo | null {
  const trimmed = rawUrl.trim();
  let candidate = trimmed;
  const scpMatch = /^git@(?:www\.)?github\.com:([^\s]+)$/i.exec(trimmed);
  if (scpMatch) {
    candidate = `https://github.com/${scpMatch[1]!.replace(/^\/+/, "")}`;
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    candidate = `https://github.com/${trimmed}`;
  }
  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeProjectRepositoryUrl(candidate).url;
  } catch {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return null;
  }
  if (!isGitHubDotCom(parsed.hostname)) return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [owner, repo] = parts;
  return {
    hostname: "github.com",
    owner,
    repo,
    httpsUrl: `https://github.com/${owner}/${repo}.git`,
    fullName: `${owner}/${repo}`,
  };
}

function sanitizeCommitSubject(title: string): string {
  return title.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) || "Low-trust PR proposal";
}

function parseNumstatAndRaw(numstatOutput: string, rawOutput: string): ProposedPatchFileEntry[] {
  const modesByPath = new Map<string, string>();
  if (rawOutput) {
    const rawTokens = rawOutput.split("\0");
    for (let i = 0; i < rawTokens.length; i += 1) {
      const token = rawTokens[i];
      if (!token || !token.startsWith(":")) continue;
      const parts = token.slice(1).split(" ");
      const newMode = parts[1] ?? null;
      const status = parts[4] ?? "";
      const pathA = rawTokens[i + 1] ?? "";
      if (status.startsWith("R") || status.startsWith("C")) {
        const pathB = rawTokens[i + 2] ?? "";
        if (newMode && pathB) modesByPath.set(pathB, newMode);
        i += 2;
      } else {
        if (newMode && pathA) modesByPath.set(pathA, newMode);
        i += 1;
      }
    }
  }

  const files: ProposedPatchFileEntry[] = [];
  if (!numstatOutput) return files;
  const tokens = numstatOutput.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const tab1 = entry.indexOf("\t");
    if (tab1 === -1) continue;
    const tab2 = entry.indexOf("\t", tab1 + 1);
    if (tab2 === -1) continue;
    const addStr = entry.slice(0, tab1);
    const delStr = entry.slice(tab1 + 1, tab2);
    const inlinePath = entry.slice(tab2 + 1);
    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    let filePath = inlinePath;
    let oldPath: string | null = null;
    if (inlinePath === "") {
      // Rename/copy entry in -z numstat: next two NUL-delimited tokens are oldPath and newPath.
      oldPath = tokens[i + 1] ?? null;
      filePath = tokens[i + 2] ?? "";
      i += 2;
    }
    if (!filePath) continue;
    files.push({
      path: filePath,
      oldPath,
      additions,
      deletions,
      isBinary,
      mode: modesByPath.get(filePath) ?? null,
    });
  }
  return files;
}

const SAFE_READONLY_GIT_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
] as const;

async function runReadOnlyGit(
  cwd: string,
  args: string[],
  envOverrides: Record<string, string> = {},
): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    [...SAFE_READONLY_GIT_ARGS, ...args],
    {
      cwd,
      timeout: GIT_READ_TIMEOUT_MS,
      maxBuffer: MAX_PATCH_CAPTURE_BYTES,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: os.tmpdir(),
        GIT_TERMINAL_PROMPT: "0",
        ...envOverrides,
      },
    },
  );
  return stdout;
}

async function resolveConfinedRepoDir(workspaceRoot: string, workspacePath?: string): Promise<string> {
  const canonicalRoot = await realpath(workspaceRoot);
  if (!workspacePath) return canonicalRoot;
  if (
    workspacePath.includes("\0") ||
    workspacePath.includes("\\") ||
    path.isAbsolute(workspacePath) ||
    workspacePath.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".paperclip")
  ) {
    throw badRequest("Invalid workspacePath.");
  }
  const candidate = path.resolve(canonicalRoot, workspacePath);
  const canonicalCandidate = await realpath(candidate);
  const rel = path.relative(canonicalRoot, canonicalCandidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw badRequest("workspacePath must stay inside the task workspace.");
  }
  return canonicalCandidate;
}

export async function extractLocalWorkspaceGitPatch(input: {
  workspaceRoot: string;
  workspacePath?: string;
  baseBranch?: string;
}): Promise<ExtractedWorkspaceGitPatch> {
  const repoDir = await resolveConfinedRepoDir(input.workspaceRoot, input.workspacePath);
  const baseBranch = input.baseBranch ? validateBaseBranchName(input.baseBranch) : undefined;

  let baseSha: string | null = null;
  if (baseBranch) {
    for (const ref of [`refs/remotes/origin/${baseBranch}`, baseBranch]) {
      try {
        const merged = (await runReadOnlyGit(repoDir, ["merge-base", "HEAD", ref])).trim();
        if (/^[a-f0-9]{40}$/i.test(merged)) {
          baseSha = merged;
          break;
        }
      } catch {
        // Try next candidate ref.
      }
    }
  }
  if (!baseSha) {
    try {
      const head = (await runReadOnlyGit(repoDir, ["rev-parse", "HEAD"])).trim();
      if (/^[a-f0-9]{40}$/i.test(head)) {
        baseSha = head;
      }
    } catch {
      // Handled below.
    }
  }
  if (!baseSha) {
    throw unprocessable("Could not determine a valid git base commit in the task workspace.");
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pr-index-"));
  const tmpIndex = path.join(tmpDir, "index");
  try {
    try {
      const indexPath = (await runReadOnlyGit(repoDir, ["rev-parse", "--git-path", "index"])).trim();
      const resolvedIndex = path.isAbsolute(indexPath) ? indexPath : path.resolve(repoDir, indexPath);
      const indexStat = await stat(resolvedIndex).catch(() => null);
      if (indexStat?.isFile()) {
        await copyFile(resolvedIndex, tmpIndex);
      }
    } catch {
      // Fresh empty index is fine; git add -A will populate it.
    }
    const indexEnv = { GIT_INDEX_FILE: tmpIndex };
    await runReadOnlyGit(repoDir, ["add", "-A"], indexEnv);
    const numstat = await runReadOnlyGit(
      repoDir,
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z", baseSha],
      indexEnv,
    );
    const raw = await runReadOnlyGit(
      repoDir,
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "-z", baseSha],
      indexEnv,
    );
    const patch = await runReadOnlyGit(
      repoDir,
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--full-index", baseSha],
      indexEnv,
    );
    return {
      baseSha,
      baseBranch: baseBranch ?? null,
      files: parseNumstatAndRaw(numstat, raw),
      patch,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const REMOTE_EXTRACT_SCRIPT = String.raw`
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const input = JSON.parse(process.argv[1]);
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.relative=false'];
const root = fs.realpathSync(input.workspaceRoot);
let repoDir = root;
if (input.workspacePath) {
  if (input.workspacePath.includes('\0') || input.workspacePath.includes('\\') || path.isAbsolute(input.workspacePath)) {
    throw new Error('invalid_workspace_path');
  }
  const segs = input.workspacePath.split('/');
  if (segs.some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.paperclip')) {
    throw new Error('invalid_workspace_path');
  }
  repoDir = fs.realpathSync(path.resolve(root, input.workspacePath));
  const rel = path.relative(root, repoDir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('invalid_workspace_path');
}
const runGit = (args, extraEnv) => execFileSync('git', [...SAFE, ...args], {
  cwd: repoDir,
  encoding: 'utf8',
  maxBuffer: input.maxPatchBytes,
  timeout: 30000,
  env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: '0', ...(extraEnv || {}) },
});
let baseSha = null;
if (input.baseBranch) {
  for (const ref of ['refs/remotes/origin/' + input.baseBranch, input.baseBranch]) {
    try {
      const m = runGit(['merge-base', 'HEAD', ref]).trim();
      if (/^[a-f0-9]{40}$/i.test(m)) { baseSha = m; break; }
    } catch {}
  }
}
if (!baseSha) {
  const h = runGit(['rev-parse', 'HEAD']).trim();
  if (/^[a-f0-9]{40}$/i.test(h)) baseSha = h;
}
if (!baseSha) throw new Error('missing_base_sha');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-pr-index-'));
const tmpIndex = path.join(tmpDir, 'index');
try {
  try {
    const idx = runGit(['rev-parse', '--git-path', 'index']).trim();
    const absIdx = path.isAbsolute(idx) ? idx : path.resolve(repoDir, idx);
    if (fs.existsSync(absIdx) && fs.statSync(absIdx).isFile()) fs.copyFileSync(absIdx, tmpIndex);
  } catch {}
  const env = { GIT_INDEX_FILE: tmpIndex };
  runGit(['add', '-A'], env);
  const numstat = runGit(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--numstat', '-z', baseSha], env);
  const raw = runGit(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--raw', '-z', baseSha], env);
  const patch = runGit(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--full-index', baseSha], env);
  process.stdout.write(JSON.stringify({ baseSha, numstat, raw, patch }));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
`;

export function createRemoteGitPatchExtractor(
  workspaceRoot: string,
  runner: Pick<CommandManagedRuntimeRunner, "execute">,
): RemoteGitPatchExtractor {
  return async ({ workspacePath, baseBranch }) => {
    const validatedBase = baseBranch ? validateBaseBranchName(baseBranch) : undefined;
    const payload = JSON.stringify({
      workspaceRoot,
      workspacePath,
      baseBranch: validatedBase,
      maxPatchBytes: MAX_PATCH_CAPTURE_BYTES,
    });
    const res = await runner.execute({
      command: "node",
      args: ["-e", REMOTE_EXTRACT_SCRIPT, payload],
      timeoutMs: GIT_READ_TIMEOUT_MS + 5_000,
    });
    if (res.exitCode !== 0) {
      throw unprocessable("Failed to read git diff from remote sandbox workspace.");
    }
    let parsed: { baseSha: string; numstat: string; raw: string; patch: string };
    try {
      parsed = JSON.parse(res.stdout) as { baseSha: string; numstat: string; raw: string; patch: string };
    } catch {
      throw unprocessable("Remote sandbox returned malformed git diff output.");
    }
    if (!parsed.baseSha || !/^[a-f0-9]{40}$/i.test(parsed.baseSha)) {
      throw unprocessable("Remote sandbox could not resolve a valid git base commit.");
    }
    return {
      baseSha: parsed.baseSha,
      baseBranch: validatedBase ?? null,
      files: parseNumstatAndRaw(parsed.numstat ?? "", parsed.raw ?? ""),
      patch: parsed.patch ?? "",
    };
  };
}

export async function publishLowTrustDraftPullRequest(
  input: Parameters<DraftPullRequestPublisher>[0] & { fetchImpl?: typeof ghFetch },
): Promise<PublishedDraftPullRequest> {
  // Defense in depth: never push anything outside the controller-enforced prefix.
  assertLowTrustProposalBranchName(input.branchName);
  const baseBranch = validateBaseBranchName(input.baseBranch);

  const auth = buildGitAuthInvocation({
    token: input.token,
    source: "managed_connection",
    secretName: null,
  });

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-propose-pr-"));
  const repoDir = path.join(tmpRoot, "repo");
  const patchFile = path.join(tmpRoot, "proposal.patch");

  const runControllerGit = async (args: string[], cwd: string) => {
    try {
      const { stdout } = await execFileAsync(
        "git",
        [
          ...SAFE_READONLY_GIT_ARGS,
          ...auth.configArgs,
          ...args,
        ],
        {
          cwd,
          timeout: GIT_NETWORK_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmpRoot,
            GIT_TERMINAL_PROMPT: "0",
            ...auth.env,
          },
        },
      );
      return stdout;
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw unprocessable(`Git operation failed: ${scrubGitCredentialText(rawMessage).slice(0, 400)}`);
    }
  };

  try {
    await writeFile(patchFile, input.patch, "utf8");
    await runControllerGit(
      ["clone", "--depth", "1", "--branch", baseBranch, "--single-branch", input.repoUrl, repoDir],
      tmpRoot,
    );
    await runControllerGit(["checkout", "-b", input.branchName], repoDir);

    try {
      await runControllerGit(["apply", "--index", "--whitespace=nowarn", patchFile], repoDir);
    } catch {
      if (!/^[a-f0-9]{40}$/i.test(input.baseSha)) {
        throw unprocessable(
          `Proposed patch does not apply cleanly to base branch "${baseBranch}". Rebase your workspace changes and retry.`,
        );
      }
      await runControllerGit(["fetch", "--depth", "1", "origin", input.baseSha], repoDir);
      await runControllerGit(["checkout", "-B", input.branchName, input.baseSha], repoDir);
      await runControllerGit(["apply", "--index", "--whitespace=nowarn", patchFile], repoDir);
    }

    const commitSubject = sanitizeCommitSubject(input.title);
    await runControllerGit(
      [
        "-c",
        `user.name=${input.authorName}`,
        "-c",
        `user.email=${input.authorEmail}`,
        "commit",
        "--no-verify",
        "-m",
        commitSubject,
      ],
      repoDir,
    );
    const commitSha = (await runControllerGit(["rev-parse", "HEAD"], repoDir)).trim();

    // Never pass --force; always push to refs/heads/low-trust/*.
    assertLowTrustProposalBranchName(input.branchName);
    await runControllerGit(
      ["push", "origin", `refs/heads/${input.branchName}:refs/heads/${input.branchName}`],
      repoDir,
    );

    const apiBase = gitHubApiBase(input.hostname);
    const fetcher = input.fetchImpl ?? ghFetch;
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${input.token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-controller",
    };

    const createResponse = await fetcher(
      `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: commitSubject,
          head: input.branchName,
          base: baseBranch,
          body: input.body,
          // Hardcoded: low-trust proposals must always open as Draft PRs.
          draft: true,
        }),
        signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
      },
    );
    const createText = await createResponse.text();
    if (!createResponse.ok) {
      throw unprocessable(
        `GitHub rejected Draft PR creation (HTTP ${createResponse.status}): ${scrubGitCredentialText(createText).slice(0, 300)}`,
      );
    }
    const created = JSON.parse(createText) as { number?: unknown; html_url?: unknown; draft?: unknown };
    if (typeof created.number !== "number" || typeof created.html_url !== "string") {
      throw unprocessable("GitHub returned an incomplete Draft PR response.");
    }

    let labelApplied = false;
    try {
      const labelResponse = await fetcher(
        `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues/${created.number}/labels`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ labels: [LOW_TRUST_PR_LABEL] }),
          signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
        },
      );
      labelApplied = labelResponse.ok;
    } catch {
      labelApplied = false;
    }

    return {
      number: created.number,
      url: created.html_url,
      headRef: input.branchName,
      baseRef: baseBranch,
      draft: true,
      labelApplied,
      commitSha,
    };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function executeProposePullRequest(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    runId: string;
    agentId: string;
    callId: string;
    args: ProposePullRequestInput;
    workspaceRoot: string;
    executionTargetKind: "local" | "remote";
    extractRemoteGitPatch?: RemoteGitPatchExtractor;
    publishDraftPullRequest?: DraftPullRequestPublisher;
  },
) {
  const [agent] = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
    .limit(1);
  if (!agent) throw forbidden("Agent is unavailable.");

  const [issue] = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      projectId: issues.projectId,
      executionWorkspaceId: issues.executionWorkspaceId,
      executionPolicy: issues.executionPolicy,
    })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
    .limit(1);
  if (!issue) throw forbidden("Active task is unavailable.");

  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
    .limit(1);
  if (!run) throw forbidden("Active run is unavailable.");

  const targetProjectId = input.args.projectId ?? issue.projectId;
  if (!targetProjectId || !isUuidLike(targetProjectId)) {
    throw badRequest("propose_pull_request requires a projectId (either on the task or as an explicit argument).");
  }

  const [project] = await db
    .select({
      id: projects.id,
      companyId: projects.companyId,
      executionWorkspacePolicy: projects.executionWorkspacePolicy,
    })
    .from(projects)
    .where(and(eq(projects.id, targetProjectId), eq(projects.companyId, input.companyId)))
    .limit(1);
  if (!project) throw forbidden("Target project is unavailable.");

  const trust = resolveCoreTrustPreset({
    companyId: input.companyId,
    agent,
    project,
    issue,
    run: {
      companyId: run.companyId,
      executionPolicy: run.contextSnapshot?.executionPolicy,
    },
  });
  if (trust.kind === "denied") {
    throw forbidden(trust.detail);
  }

  if (trust.kind === "low_trust_review") {
    if (!isLowTrustPullRequestProposalToolAllowed(trust.boundary)) {
      throw forbidden("This low-trust agent boundary does not permit git.pr.propose.");
    }
    if (!(trust.boundary.projectIds ?? []).includes(targetProjectId)) {
      throw forbidden("Target project is outside this low-trust agent's project boundary.");
    }
  }

  const configuredWorkspaces = await db
    .select({
      id: projectWorkspaces.id,
      name: projectWorkspaces.name,
      repoUrl: projectWorkspaces.repoUrl,
      repoRef: projectWorkspaces.repoRef,
      defaultRef: projectWorkspaces.defaultRef,
      isPrimary: projectWorkspaces.isPrimary,
    })
    .from(projectWorkspaces)
    .where(
      and(
        eq(projectWorkspaces.companyId, input.companyId),
        eq(projectWorkspaces.projectId, targetProjectId),
      ),
    );

  const githubWorkspaces = configuredWorkspaces
    .map((ws) => ({
      ...ws,
      parsed: ws.repoUrl ? parseGitHubRepositoryUrl(ws.repoUrl) : null,
    }))
    .filter((ws): ws is typeof ws & { parsed: ParsedGitHubRepo } => ws.parsed !== null);

  if (githubWorkspaces.length === 0) {
    throw unprocessable("No GitHub repository is configured on the target project.");
  }

  let selectedWorkspace = githubWorkspaces.find((ws) => ws.isPrimary) ?? githubWorkspaces[0]!;
  if (input.args.repository) {
    const requestedParsed = parseGitHubRepositoryUrl(input.args.repository);
    const requestedLower = input.args.repository.trim().toLowerCase();
    const matched = githubWorkspaces.find(
      (ws) =>
        (requestedParsed && ws.parsed.fullName.toLowerCase() === requestedParsed.fullName.toLowerCase()) ||
        ws.name.toLowerCase() === requestedLower ||
        ws.id.toLowerCase() === requestedLower,
    );
    if (!matched) {
      throw forbidden("Requested repository is not configured on the authorized project.");
    }
    selectedWorkspace = matched;
  } else if (githubWorkspaces.length > 1 && !githubWorkspaces.some((ws) => ws.isPrimary)) {
    throw badRequest(
      `Multiple GitHub repositories are configured on this project (${githubWorkspaces.map((ws) => ws.parsed.fullName).join(", ")}). Specify the repository parameter.`,
    );
  }

  const baseBranch = validateBaseBranchName(
    input.args.baseBranch ?? selectedWorkspace.defaultRef ?? selectedWorkspace.repoRef ?? "main",
  );

  // Extract patch from the isolated workspace without passing any credentials into the sandbox.
  const extracted =
    input.executionTargetKind === "remote"
      ? await (async () => {
          if (!input.extractRemoteGitPatch) {
            throw unprocessable("Remote workspace diff extraction is unavailable for this execution target.");
          }
          return input.extractRemoteGitPatch({
            workspacePath: input.args.workspacePath,
            baseBranch,
          });
        })()
      : await extractLocalWorkspaceGitPatch({
          workspaceRoot: input.workspaceRoot,
          workspacePath: input.args.workspacePath,
          baseBranch,
        });

  const validation = validateProposedPullRequestPatch({
    files: extracted.files,
    patch: extracted.patch,
  });
  if (!validation.ok) {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      runId: input.runId,
      action: "runner.propose_pull_request_rejected",
      entityType: "issue",
      entityId: input.issueId,
      details: {
        code: validation.code,
        reason: validation.reason,
        ...(validation.details ?? {}),
        repo: selectedWorkspace.parsed.fullName,
      },
    });
    throw unprocessable(`Pull request proposal rejected by safety gate (${validation.code}): ${validation.reason}`, {
      code: validation.code,
      ...(validation.details ?? {}),
    });
  }

  const credential = await resolveGitHubPullRequestProposalCredentials(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    projectId: targetProjectId,
    remoteUrl: selectedWorkspace.parsed.httpsUrl,
  });
  if (credential.status !== "available") {
    throw forbidden(credential.reason);
  }

  const shortId = deriveShortProposalId(`${input.runId}:${input.callId}:${input.args.branchSlug}`);
  const branchName = buildLowTrustProposalBranchName(input.args.branchSlug, shortId);
  const fullBody = buildLowTrustPullRequestBody(input.args.body, {
    issueIdentifier: issue.identifier,
    issueId: issue.id,
    agentName: agent.name,
    agentId: agent.id,
    branchName,
    baseBranch,
    changedFiles: validation.summary.changedFiles,
    additions: validation.summary.additions,
    deletions: validation.summary.deletions,
  });

  const publisher = input.publishDraftPullRequest ?? publishLowTrustDraftPullRequest;
  const published = await publisher({
    repoUrl: selectedWorkspace.parsed.httpsUrl,
    hostname: selectedWorkspace.parsed.hostname,
    owner: selectedWorkspace.parsed.owner,
    repo: selectedWorkspace.parsed.repo,
    baseBranch,
    baseSha: extracted.baseSha,
    branchName,
    title: input.args.title,
    body: fullBody,
    patch: extracted.patch,
    token: credential.token,
    authorName: agent.name || "Paperclip Low-Trust Agent",
    authorEmail: "paperclip-low-trust[bot]@users.noreply.github.com",
  });

  const sourceTrust = buildLowTrustSourceTrust({
    issueId: input.issueId,
    runId: input.runId,
    agentId: input.agentId,
  });

  const [workProduct] = await db
    .insert(issueWorkProducts)
    .values({
      companyId: input.companyId,
      projectId: targetProjectId,
      issueId: input.issueId,
      executionWorkspaceId: issue.executionWorkspaceId ?? null,
      type: "pull_request",
      provider: "github",
      externalId: `${selectedWorkspace.parsed.fullName}#${published.number}`,
      title: input.args.title,
      url: published.url,
      status: "draft",
      reviewState: "none",
      isPrimary: true,
      healthStatus: "unknown",
      summary: `Low-trust Draft PR proposal on ${published.headRef} -> ${published.baseRef} (${validation.summary.changedFiles} files, +${validation.summary.additions}/-${validation.summary.deletions})`,
      metadata: {
        repo: selectedWorkspace.parsed.fullName,
        number: published.number,
        baseRef: published.baseRef,
        headRef: published.headRef,
        draft: true,
        state: "draft",
        proposedByLowTrust: true,
        label: LOW_TRUST_PR_LABEL,
        labelApplied: published.labelApplied,
        commitSha: published.commitSha,
        changedFiles: validation.summary.changedFiles,
        additions: validation.summary.additions,
        deletions: validation.summary.deletions,
      },
      sourceTrust,
      createdByRunId: input.runId,
    })
    .returning({ id: issueWorkProducts.id });

  await logActivity(db, {
    companyId: input.companyId,
    actorType: "agent",
    actorId: input.agentId,
    runId: input.runId,
    action: "runner.propose_pull_request",
    entityType: "issue",
    entityId: input.issueId,
    details: {
      workProductId: workProduct!.id,
      repo: selectedWorkspace.parsed.fullName,
      number: published.number,
      url: published.url,
      headRef: published.headRef,
      baseRef: published.baseRef,
      draft: true,
      labelApplied: published.labelApplied,
      changedFiles: validation.summary.changedFiles,
      additions: validation.summary.additions,
      deletions: validation.summary.deletions,
    },
  });

  return {
    outcome: "proposed" as const,
    workProductId: workProduct!.id,
    workProductRef: `work_product:${workProduct!.id}`,
    pullRequest: {
      repo: selectedWorkspace.parsed.fullName,
      number: published.number,
      url: published.url,
      headRef: published.headRef,
      baseRef: published.baseRef,
      draft: true as const,
      label: LOW_TRUST_PR_LABEL,
      labelApplied: published.labelApplied,
      commitSha: published.commitSha,
    },
    diff: {
      changedFiles: validation.summary.changedFiles,
      additions: validation.summary.additions,
      deletions: validation.summary.deletions,
      paths: validation.summary.paths,
    },
    guidance:
      "Draft PR opened and registered as a quarantined pull_request work product. Cite work_product:" +
      `${workProduct!.id} in paperclip_finish. Do not attempt to mark this PR ready for review or merge it.`,
  };
}
