import { copyFile, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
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
import { serverGit } from "../server-git.js";
import { buildLowTrustSourceTrust } from "../source-trust.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import { workProductService } from "../work-products.js";
import {
  assertLowTrustProposalBranchName,
  buildLowTrustProposalBranchName,
  buildLowTrustPullRequestBody,
  deriveShortProposalId,
  LOW_TRUST_PR_LABEL,
  MAX_PROPOSED_PR_DIFF_BYTES,
  parsePatchFileEntries,
  validateBaseBranchName,
  validateProposedPullRequestPatch,
  type ProposedPatchFileEntry,
  type ProposedPatchValidationSummary,
} from "./propose-pull-request-safety.js";

export const PROPOSE_PULL_REQUEST = "propose_pull_request" as const;

const GIT_READ_TIMEOUT_MS = 30_000;
const GIT_NETWORK_TIMEOUT_MS = 120_000;
const GITHUB_API_TIMEOUT_MS = 30_000;
const MAX_PATCH_CAPTURE_BYTES = MAX_PROPOSED_PR_DIFF_BYTES + 64 * 1024;
const SANDBOX_SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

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
  patchPath: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional workspace-relative path to a unified git diff file (used in plugin-backed sandboxes that expose a file-read channel)."),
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
  readonly baseSha: string | null;
  readonly baseBranch: string | null;
  readonly files: readonly ProposedPatchFileEntry[];
  readonly patch: string;
}

export type RemoteGitPatchExtractor = (input: {
  workspacePath?: string;
  baseBranch?: string;
  patchPath?: string;
}) => Promise<ExtractedWorkspaceGitPatch>;

export interface PublishedDraftPullRequest {
  readonly number: number;
  readonly url: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly draft: true;
  readonly labelApplied: boolean;
  readonly commitSha: string;
  readonly summary?: ProposedPatchValidationSummary;
}

export type DraftPullRequestPublisher = (input: {
  repoUrl: string;
  hostname: string;
  owner: string;
  repo: string;
  baseBranch: string;
  baseSha: string | null;
  branchName: string;
  title: string;
  body: string;
  patch: string;
  token: string;
  authorName: string;
  authorEmail: string;
  authorizeBeforeRemoteWrite?: () => Promise<void>;
}) => Promise<PublishedDraftPullRequest>;

export type DraftPullRequestReconciler = (input: {
  hostname: string;
  owner: string;
  repo: string;
  branchName: string;
  baseBranch: string;
  token: string;
}) => Promise<PublishedDraftPullRequest | null>;

export type DraftPullRequestLabelApplier = (input: {
  hostname: string;
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
}) => Promise<boolean>;

export interface PublishedProposalReceiptPayload {
  readonly published: PublishedDraftPullRequest;
  readonly repoFullName: string;
  readonly targetProjectId: string;
  readonly title: string;
  readonly summary: ProposedPatchValidationSummary;
  readonly hostname?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly repoUrl?: string;
}

export interface UncertainProposalReceiptPayload {
  readonly hostname: string;
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly repoUrl: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly targetProjectId: string;
  readonly title: string;
  readonly summary: ProposedPatchValidationSummary;
}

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

export function parseNumstatAndRaw(numstatOutput: string, rawOutput: string): ProposedPatchFileEntry[] {
  const modesByPath = new Map<string, { oldMode: string | null; mode: string | null }>();
  if (rawOutput) {
    const rawTokens = rawOutput.split("\0");
    for (let i = 0; i < rawTokens.length; i += 1) {
      const token = rawTokens[i];
      if (!token || !token.startsWith(":")) continue;
      const parts = token.slice(1).split(" ");
      const oldMode = parts[0] && parts[0] !== "000000" ? parts[0] : null;
      const newMode = parts[1] && parts[1] !== "000000" ? parts[1] : null;
      const status = parts[4] ?? "";
      const pathA = rawTokens[i + 1] ?? "";
      if (status.startsWith("R") || status.startsWith("C")) {
        const pathB = rawTokens[i + 2] ?? "";
        if (pathB) modesByPath.set(pathB, { oldMode, mode: newMode });
        i += 2;
      } else {
        if (pathA) modesByPath.set(pathA, { oldMode, mode: newMode });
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
      oldPath = tokens[i + 1] ?? null;
      filePath = tokens[i + 2] ?? "";
      i += 2;
    }
    if (!filePath) continue;
    const modeInfo = modesByPath.get(filePath);
    files.push({
      path: filePath,
      oldPath,
      additions,
      deletions,
      isBinary,
      mode: modeInfo?.mode ?? null,
      oldMode: modeInfo?.oldMode ?? null,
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
  const { stdout } = await serverGit(
    [...SAFE_READONLY_GIT_ARGS, ...args],
    {
      cwd,
      timeout: GIT_READ_TIMEOUT_MS,
      maxBuffer: MAX_PATCH_CAPTURE_BYTES,
      env: {
        PATH: process.env.PATH ?? SANDBOX_SAFE_PATH,
        HOME: os.tmpdir(),
        GIT_TERMINAL_PROMPT: "0",
        ...envOverrides,
      },
    },
  );
  return stdout;
}

function validateRelativeWorkspacePath(rawPath: string, label: string): string {
  if (
    !rawPath ||
    rawPath.includes("\0") ||
    rawPath.includes("\\") ||
    path.isAbsolute(rawPath) ||
    rawPath.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".paperclip")
  ) {
    throw badRequest(`Invalid ${label}.`);
  }
  return rawPath;
}

async function resolveConfinedRepoDir(workspaceRoot: string, workspacePath?: string): Promise<string> {
  const canonicalRoot = await realpath(workspaceRoot);
  if (!workspacePath) return canonicalRoot;
  validateRelativeWorkspacePath(workspacePath, "workspacePath");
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
      }
    }
    if (!baseSha) {
      throw unprocessable(
        `Could not resolve base branch "${baseBranch}" in the workspace. Fetch or check out "${baseBranch}" before proposing a pull request.`,
      );
    }
  } else {
    try {
      const head = (await runReadOnlyGit(repoDir, ["rev-parse", "HEAD"])).trim();
      if (/^[a-f0-9]{40}$/i.test(head)) {
        baseSha = head;
      }
    } catch {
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

const MAX_REMOTE_EXTRACT_FIELD_BASE64_CHARS = Math.ceil((MAX_PATCH_CAPTURE_BYTES * 4) / 3) + 16;
const MAX_REMOTE_EXTRACT_STDOUT_CHARS = MAX_REMOTE_EXTRACT_FIELD_BASE64_CHARS * 3 + 4096;

const REMOTE_EXTRACT_SHELL = [
  "set -eu",
  `export PATH="${SANDBOX_SAFE_PATH}"`,
  'export HOME="${TMPDIR:-/tmp}"',
  "export GIT_TERMINAL_PROMPT=0",
  'ROOT=$(cd "$1" && pwd -P)',
  'SUB="$2"',
  'BASE_BRANCH="$3"',
  'MAX_BYTES="$4"',
  'LIMIT=$((MAX_BYTES + 1))',
  'REPO_DIR="$ROOT"',
  'if [ -n "$SUB" ]; then',
  '  REPO_DIR=$(cd "$ROOT/$SUB" && pwd -P)',
  '  case "$REPO_DIR" in',
  '    "$ROOT"|"$ROOT"/*) ;;',
  '    *) echo "invalid_workspace_path" >&2; exit 2 ;;',
  "  esac",
  "fi",
  'cd "$REPO_DIR"',
  'run_git() { git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.ext.allow=never -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false "$@"; }',
  'BASE_SHA=""',
  'if [ -n "$BASE_BRANCH" ]; then',
  '  BASE_SHA=$(run_git merge-base HEAD "refs/remotes/origin/$BASE_BRANCH" 2>/dev/null || run_git merge-base HEAD "$BASE_BRANCH" 2>/dev/null || true)',
  '  if [ -z "$BASE_SHA" ]; then echo "missing_base_branch" >&2; exit 3; fi',
  "else",
  '  BASE_SHA=$(run_git rev-parse HEAD 2>/dev/null || true)',
  "fi",
  'if [ -z "$BASE_SHA" ]; then echo "missing_base_sha" >&2; exit 3; fi',
  'TMPD=$(mktemp -d "${TMPDIR:-/tmp}/paperclip-pr-index-XXXXXX")',
  'trap \'rm -rf "$TMPD"\' EXIT',
  'IDX=$(run_git rev-parse --git-path index 2>/dev/null || true)',
  'if [ -n "$IDX" ] && [ -f "$IDX" ]; then cp "$IDX" "$TMPD/index"; fi',
  'export GIT_INDEX_FILE="$TMPD/index"',
  "run_git add -A",
  'run_git diff --cached --no-ext-diff --no-textconv --numstat -z "$BASE_SHA" | head -c "$LIMIT" > "$TMPD/numstat"',
  'run_git diff --cached --no-ext-diff --no-textconv --raw -z "$BASE_SHA" | head -c "$LIMIT" > "$TMPD/raw"',
  'run_git diff --cached --no-ext-diff --no-textconv --full-index "$BASE_SHA" | head -c "$LIMIT" > "$TMPD/patch"',
  'for f in "$TMPD/numstat" "$TMPD/raw" "$TMPD/patch"; do',
  '  SZ=$(wc -c < "$f" | tr -d "[:space:]")',
  '  if [ "$SZ" -gt "$MAX_BYTES" ]; then echo "patch_too_large" >&2; exit 4; fi',
  "done",
  'printf "BASE_SHA=%s\\n" "$BASE_SHA"',
  'printf "NUMSTAT=%s\\n" "$(base64 < "$TMPD/numstat" | tr -d "\\r\\n")"',
  'printf "RAW=%s\\n" "$(base64 < "$TMPD/raw" | tr -d "\\r\\n")"',
  'printf "PATCH=%s\\n" "$(base64 < "$TMPD/patch" | tr -d "\\r\\n")"',
].join("\n");

export function createRemoteGitPatchExtractor(
  workspaceRoot: string,
  runner: Pick<CommandManagedRuntimeRunner, "execute">,
): RemoteGitPatchExtractor {
  return async ({ workspacePath, baseBranch }) => {
    const validatedWorkspacePath = workspacePath
      ? validateRelativeWorkspacePath(workspacePath, "workspacePath")
      : "";
    const validatedBase = baseBranch ? validateBaseBranchName(baseBranch) : "";
    const res = await runner.execute({
      command: "/bin/sh",
      args: [
        "-c",
        REMOTE_EXTRACT_SHELL,
        "paperclip-extract-patch",
        workspaceRoot,
        validatedWorkspacePath,
        validatedBase,
        String(MAX_PATCH_CAPTURE_BYTES),
      ],
      timeoutMs: GIT_READ_TIMEOUT_MS + 5_000,
      bypassSession: true,
    });
    if (res.exitCode !== 0) {
      if (res.stderr.includes("patch_too_large")) {
        throw unprocessable(
          `Proposed diff exceeds the maximum capture size of ${MAX_PATCH_CAPTURE_BYTES} bytes.`,
        );
      }
      if (res.stderr.includes("missing_base_branch")) {
        throw unprocessable(
          `Could not resolve base branch "${validatedBase}" in the remote workspace. Fetch or check out "${validatedBase}" before proposing a pull request.`,
        );
      }
      throw unprocessable("Failed to read git diff from remote sandbox workspace.");
    }
    if (res.stdout.length > MAX_REMOTE_EXTRACT_STDOUT_CHARS) {
      throw unprocessable(
        `Proposed diff output exceeded the maximum capture size of ${MAX_PATCH_CAPTURE_BYTES} bytes.`,
      );
    }
    const fields = new Map<string, string>();
    for (const line of res.stdout.split(/\r?\n/)) {
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      fields.set(line.slice(0, eqIdx), line.slice(eqIdx + 1));
    }
    const baseSha = (fields.get("BASE_SHA") ?? "").trim();
    if (!/^[a-f0-9]{40}$/i.test(baseSha)) {
      throw unprocessable("Remote sandbox could not resolve a valid git base commit.");
    }
    const decodeField = (name: string): string => {
      const encoded = fields.get(name) ?? "";
      if (encoded.length > MAX_REMOTE_EXTRACT_FIELD_BASE64_CHARS) {
        throw unprocessable(
          `Proposed diff exceeds the maximum capture size of ${MAX_PATCH_CAPTURE_BYTES} bytes.`,
        );
      }
      const decoded = Buffer.from(encoded, "base64");
      if (decoded.byteLength > MAX_PATCH_CAPTURE_BYTES) {
        throw unprocessable(
          `Proposed diff exceeds the maximum capture size of ${MAX_PATCH_CAPTURE_BYTES} bytes.`,
        );
      }
      return decoded.toString("utf8");
    };
    const numstat = decodeField("NUMSTAT");
    const raw = decodeField("RAW");
    const patch = decodeField("PATCH");
    return {
      baseSha,
      baseBranch: validatedBase || null,
      files: parseNumstatAndRaw(numstat, raw),
      patch,
    };
  };
}

export function createPluginGitPatchExtractor(
  readWorkspaceFile: (filePath: string, maxBytes: number) => Promise<Buffer>,
): RemoteGitPatchExtractor {
  return async ({ patchPath, baseBranch }) => {
    const validatedBase = baseBranch ? validateBaseBranchName(baseBranch) : null;
    if (!patchPath) {
      throw badRequest(
        "Plugin-backed workspaces require patchPath pointing to a workspace-relative unified git diff file (for example, run `git diff origin/main > proposal.patch` and pass patchPath: \"proposal.patch\").",
      );
    }
    const safePatchPath = validateRelativeWorkspacePath(patchPath, "patchPath");
    const bytes = await readWorkspaceFile(safePatchPath, MAX_PATCH_CAPTURE_BYTES);
    const patch = bytes.toString("utf8");
    return {
      baseSha: null,
      baseBranch: validatedBase,
      files: parsePatchFileEntries(patch),
      patch,
    };
  };
}

function buildGitHubHeaders(token: string) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "paperclip-controller",
  };
}

async function applyLowTrustLabel(
  fetcher: typeof ghFetch,
  apiBase: string,
  owner: string,
  repo: string,
  prNumber: number,
  headers: Record<string, string>,
): Promise<boolean> {
  try {
    const labelResponse = await fetcher(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/labels`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ labels: [LOW_TRUST_PR_LABEL] }),
        signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
      },
    );
    return labelResponse.ok;
  } catch {
    return false;
  }
}

export async function ensureLowTrustPullRequestLabel(
  input: Parameters<DraftPullRequestLabelApplier>[0] & { fetchImpl?: typeof ghFetch },
): Promise<boolean> {
  const apiBase = gitHubApiBase(input.hostname);
  const fetcher = input.fetchImpl ?? ghFetch;
  const headers = buildGitHubHeaders(input.token);
  return applyLowTrustLabel(fetcher, apiBase, input.owner, input.repo, input.prNumber, headers);
}

export async function findExistingLowTrustDraftPullRequest(
  input: Parameters<DraftPullRequestReconciler>[0] & { fetchImpl?: typeof ghFetch },
): Promise<PublishedDraftPullRequest | null> {
  assertLowTrustProposalBranchName(input.branchName);
  const baseBranch = validateBaseBranchName(input.baseBranch);
  const apiBase = gitHubApiBase(input.hostname);
  const fetcher = input.fetchImpl ?? ghFetch;
  const headers = buildGitHubHeaders(input.token);
  const query = new URLSearchParams({
    state: "open",
    head: `${input.owner}:${input.branchName}`,
    base: baseBranch,
  });
  const response = await fetcher(
    `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls?${query.toString()}`,
    {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    },
  );
  if (!response.ok) return null;
  const rows = (await response.json()) as Array<{
    number?: unknown;
    html_url?: unknown;
    draft?: unknown;
    head?: { ref?: unknown; sha?: unknown };
    base?: { ref?: unknown };
    labels?: Array<{ name?: unknown }>;
  }>;
  if (!Array.isArray(rows)) return null;
  const match = rows.find(
    (row) =>
      typeof row.number === "number" &&
      typeof row.html_url === "string" &&
      row.draft === true &&
      row.head?.ref === input.branchName,
  );
  if (!match || typeof match.number !== "number" || typeof match.html_url !== "string") return null;
  const hasLabel = Array.isArray(match.labels) && match.labels.some((label) => label?.name === LOW_TRUST_PR_LABEL);
  const labelApplied = hasLabel || (await applyLowTrustLabel(fetcher, apiBase, input.owner, input.repo, match.number, headers));
  return {
    number: match.number,
    url: match.html_url,
    headRef: input.branchName,
    baseRef: typeof match.base?.ref === "string" ? match.base.ref : baseBranch,
    draft: true,
    labelApplied,
    commitSha: typeof match.head?.sha === "string" ? match.head.sha : "",
  };
}

export async function publishLowTrustDraftPullRequest(
  input: Parameters<DraftPullRequestPublisher>[0] & { fetchImpl?: typeof ghFetch },
): Promise<PublishedDraftPullRequest> {
  assertLowTrustProposalBranchName(input.branchName);
  const baseBranch = validateBaseBranchName(input.baseBranch);

  const apiBase = gitHubApiBase(input.hostname);
  const fetcher = input.fetchImpl ?? ghFetch;
  const headers = buildGitHubHeaders(input.token);

  const existing = await findExistingLowTrustDraftPullRequest({
    hostname: input.hostname,
    owner: input.owner,
    repo: input.repo,
    branchName: input.branchName,
    baseBranch,
    token: input.token,
    fetchImpl: fetcher,
  }).catch(() => null);
  if (existing) {
    return existing;
  }

  const auth = buildGitAuthInvocation({
    token: input.token,
    source: "managed_connection",
    secretName: null,
  });

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-propose-pr-"));
  const repoDir = path.join(tmpRoot, "repo");
  const patchFile = path.join(tmpRoot, "proposal.patch");

  const runControllerGit = async (args: string[], cwd: string, network = false) => {
    try {
      const { stdout } = await serverGit(
        [
          ...SAFE_READONLY_GIT_ARGS,
          ...auth.configArgs,
          ...args,
        ],
        {
          cwd,
          network,
          timeout: GIT_NETWORK_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
          env: {
            PATH: process.env.PATH ?? SANDBOX_SAFE_PATH,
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

  let pushedBranch = false;
  let attemptedPrCreate = false;
  try {
    await writeFile(patchFile, input.patch, "utf8");
    await runControllerGit(
      ["clone", "--depth", "1", "--branch", baseBranch, "--single-branch", input.repoUrl, repoDir],
      tmpRoot,
      true,
    );
    const trustedBaseSha = (await runControllerGit(["rev-parse", "HEAD"], repoDir)).trim();
    await runControllerGit(["checkout", "-b", input.branchName], repoDir);

    try {
      await runControllerGit(["apply", "--index", "--whitespace=nowarn", patchFile], repoDir);
    } catch {
      throw unprocessable(
        `Proposed patch does not apply cleanly to base branch "${baseBranch}". Rebase your workspace changes onto "${baseBranch}" and retry.`,
      );
    }

    const controllerNumstat = await runControllerGit(
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z", trustedBaseSha],
      repoDir,
    );
    const controllerRaw = await runControllerGit(
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "-z", trustedBaseSha],
      repoDir,
    );
    const controllerPatch = await runControllerGit(
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--full-index", trustedBaseSha],
      repoDir,
    );
    const controllerFiles = parseNumstatAndRaw(controllerNumstat, controllerRaw);
    const controllerValidation = validateProposedPullRequestPatch({
      files: controllerFiles,
      patch: controllerPatch,
    });
    if (!controllerValidation.ok) {
      throw unprocessable(
        `Controller safety verification rejected proposed patch (${controllerValidation.code}): ${controllerValidation.reason}`,
        {
          code: controllerValidation.code,
          ...(controllerValidation.details ?? {}),
        },
      );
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

    assertLowTrustProposalBranchName(input.branchName);
    if (input.authorizeBeforeRemoteWrite) {
      await input.authorizeBeforeRemoteWrite();
    }
    await runControllerGit(
      ["push", "origin", `refs/heads/${input.branchName}:refs/heads/${input.branchName}`],
      repoDir,
      true,
    );
    pushedBranch = true;

    if (input.authorizeBeforeRemoteWrite) {
      try {
        await input.authorizeBeforeRemoteWrite();
      } catch (authError) {
        await runControllerGit(["push", "origin", `:refs/heads/${input.branchName}`], repoDir, true).catch(() => undefined);
        pushedBranch = false;
        throw authError;
      }
    }

    attemptedPrCreate = true;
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
          draft: true,
        }),
        signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
      },
    );
    const createText = await createResponse.text();
    if (!createResponse.ok) {
      await runControllerGit(["push", "origin", `:refs/heads/${input.branchName}`], repoDir, true).catch(() => undefined);
      pushedBranch = false;
      throw unprocessable(
        `GitHub rejected Draft PR creation (HTTP ${createResponse.status}): ${scrubGitCredentialText(createText).slice(0, 300)}`,
      );
    }
    const created = JSON.parse(createText) as { number?: unknown; html_url?: unknown; draft?: unknown };
    if (typeof created.number !== "number" || typeof created.html_url !== "string") {
      throw unprocessable("GitHub returned an incomplete Draft PR response.");
    }

    const labelApplied = await applyLowTrustLabel(fetcher, apiBase, input.owner, input.repo, created.number, headers);

    return {
      number: created.number,
      url: created.html_url,
      headRef: input.branchName,
      baseRef: baseBranch,
      draft: true,
      labelApplied,
      commitSha,
      summary: controllerValidation.summary,
    };
  } catch (error) {
    if (pushedBranch && attemptedPrCreate) {
      const recovered = await findExistingLowTrustDraftPullRequest({
        hostname: input.hostname,
        owner: input.owner,
        repo: input.repo,
        branchName: input.branchName,
        baseBranch,
        token: input.token,
        fetchImpl: fetcher,
      }).catch(() => null);
      if (recovered) return recovered;
    }
    throw error;
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function finalizePublishedLowTrustPullRequest(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    runId: string;
    agentId: string;
    payload: PublishedProposalReceiptPayload;
  },
) {
  const { published, repoFullName, targetProjectId, title, summary } = input.payload;
  const externalId = `${repoFullName}#${published.number}`;
  const [issue] = await db
    .select({
      executionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
    .limit(1);

  const { workProductId, createdNew } = await db.transaction(async (tx) => {
    const lockKey = `propose_pr_wp:${input.companyId}:${input.issueId}:${externalId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const [existingProduct] = await tx
      .select({ id: issueWorkProducts.id, metadata: issueWorkProducts.metadata })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, input.companyId),
          eq(issueWorkProducts.issueId, input.issueId),
          eq(issueWorkProducts.type, "pull_request"),
          eq(issueWorkProducts.externalId, externalId),
        ),
      )
      .limit(1);

    if (existingProduct) {
      const existingMeta =
        existingProduct.metadata && typeof existingProduct.metadata === "object" && !Array.isArray(existingProduct.metadata)
          ? (existingProduct.metadata as Record<string, unknown>)
          : {};
      if (published.labelApplied && existingMeta.labelApplied !== true) {
        await tx
          .update(issueWorkProducts)
          .set({
            metadata: { ...existingMeta, labelApplied: true },
            updatedAt: new Date(),
          })
          .where(and(eq(issueWorkProducts.id, existingProduct.id), eq(issueWorkProducts.companyId, input.companyId)));
      }
      return { workProductId: existingProduct.id, createdNew: false };
    }

    const sourceTrust = buildLowTrustSourceTrust({
      issueId: input.issueId,
      runId: input.runId,
      agentId: input.agentId,
    });
    const created = await workProductService(tx as unknown as Db).createForIssue(
      input.issueId,
      input.companyId,
      {
        projectId: targetProjectId,
        executionWorkspaceId: issue?.executionWorkspaceId ?? null,
        type: "pull_request",
        provider: "github",
        externalId,
        title,
        url: published.url,
        status: "draft",
        reviewState: "none",
        isPrimary: true,
        healthStatus: "unknown",
        summary: `Low-trust Draft PR proposal on ${published.headRef} -> ${published.baseRef} (${summary.changedFiles} files, +${summary.additions}/-${summary.deletions})`,
        metadata: {
          repo: repoFullName,
          number: published.number,
          baseRef: published.baseRef,
          headRef: published.headRef,
          draft: true,
          state: "draft",
          proposedByLowTrust: true,
          label: LOW_TRUST_PR_LABEL,
          labelApplied: published.labelApplied,
          commitSha: published.commitSha,
          changedFiles: summary.changedFiles,
          additions: summary.additions,
          deletions: summary.deletions,
        },
        sourceTrust,
        createdByRunId: input.runId,
      },
      input.agentId,
    );
    if (!created) {
      throw new Error(`Failed to register proposed pull request work product for issue ${input.issueId}.`);
    }
    return { workProductId: created.id, createdNew: true };
  });

  if (createdNew) {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      runId: input.runId,
      action: "runner.propose_pull_request",
      entityType: "issue",
      entityId: input.issueId,
      details: {
        workProductId,
        repo: repoFullName,
        number: published.number,
        url: published.url,
        headRef: published.headRef,
        baseRef: published.baseRef,
        draft: true,
        labelApplied: published.labelApplied,
        changedFiles: summary.changedFiles,
        additions: summary.additions,
        deletions: summary.deletions,
      },
    });
  }

  return {
    outcome: "proposed" as const,
    workProductId,
    workProductRef: `work_product:${workProductId}`,
    pullRequest: {
      repo: repoFullName,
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
      changedFiles: summary.changedFiles,
      additions: summary.additions,
      deletions: summary.deletions,
      paths: summary.paths,
    },
    guidance:
      "Draft PR opened and registered as a quarantined pull_request work product. Cite work_product:" +
      `${workProductId} in paperclip_finish. Do not attempt to mark this PR ready for review or merge it.`,
  };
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
    authorizeProject?: (projectId: string) => Promise<void>;
    authorizeBeforePublish?: () => Promise<void>;
    onPublishStarted?: (payload: UncertainProposalReceiptPayload) => Promise<void>;
    onPublished?: (payload: PublishedProposalReceiptPayload) => Promise<void>;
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

  const [boundIssueProject] = issue.projectId
    ? await db
        .select({
          id: projects.id,
          companyId: projects.companyId,
          executionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(projects)
        .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, input.companyId)))
        .limit(1)
    : [];

  const [targetProject] =
    boundIssueProject && boundIssueProject.id === targetProjectId
      ? [boundIssueProject]
      : await db
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.id, targetProjectId), eq(projects.companyId, input.companyId)))
          .limit(1);
  if (!targetProject) throw forbidden("Target project is unavailable.");

  const trust = resolveCoreTrustPreset({
    companyId: input.companyId,
    agent,
    project: boundIssueProject ?? null,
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
  } else if (targetProjectId !== issue.projectId) {
    if (input.authorizeProject) {
      await input.authorizeProject(targetProjectId);
    } else {
      throw forbidden("Target project is not bound to this task.");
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

  const extracted =
    input.executionTargetKind === "remote"
      ? await (async () => {
          if (!input.extractRemoteGitPatch) {
            throw unprocessable("Remote workspace diff extraction is unavailable for this execution target.");
          }
          return input.extractRemoteGitPatch({
            workspacePath: input.args.workspacePath,
            baseBranch,
            patchPath: input.args.patchPath,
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
    projectAuthorized: targetProjectId !== issue.projectId,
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

  if (input.authorizeBeforePublish) {
    await input.authorizeBeforePublish();
  }

  const uncertainPayload: UncertainProposalReceiptPayload = {
    hostname: selectedWorkspace.parsed.hostname,
    owner: selectedWorkspace.parsed.owner,
    repo: selectedWorkspace.parsed.repo,
    repoFullName: selectedWorkspace.parsed.fullName,
    repoUrl: selectedWorkspace.parsed.httpsUrl,
    branchName,
    baseBranch,
    targetProjectId,
    title: input.args.title,
    summary: validation.summary,
  };
  if (input.onPublishStarted) {
    await input.onPublishStarted(uncertainPayload);
  }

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
    authorizeBeforeRemoteWrite: input.authorizeBeforePublish,
  });

  const publishedPayload: PublishedProposalReceiptPayload = {
    published,
    repoFullName: selectedWorkspace.parsed.fullName,
    targetProjectId,
    title: input.args.title,
    summary: published.summary ?? validation.summary,
    hostname: selectedWorkspace.parsed.hostname,
    owner: selectedWorkspace.parsed.owner,
    repo: selectedWorkspace.parsed.repo,
    repoUrl: selectedWorkspace.parsed.httpsUrl,
  };
  if (input.onPublished) {
    await input.onPublished(publishedPayload);
  }

  return finalizePublishedLowTrustPullRequest(db, {
    companyId: input.companyId,
    issueId: input.issueId,
    runId: input.runId,
    agentId: input.agentId,
    payload: publishedPayload,
  });
}
