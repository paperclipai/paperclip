import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { unprocessable } from "../../errors.js";
import { buildGitAuthInvocation, scrubGitCredentialText } from "../git-credentials.js";
import { ghFetch, gitHubApiBase, isGitHubDotCom } from "../github-fetch.js";
import { normalizeProjectRepositoryUrl } from "../project-repositories.js";
import { serverGit } from "../server-git.js";
import {
  parseNumstatAndRaw,
  SAFE_READONLY_GIT_ARGS,
  SANDBOX_SAFE_PATH,
} from "./propose-pull-request-extractors.js";
import {
  assertLowTrustProposalBranchName,
  LOW_TRUST_PR_LABEL,
  validateBaseBranchName,
  validateProposedPullRequestPatch,
  type ProposedPatchValidationSummary,
} from "./propose-pull-request-safety.js";

const GIT_NETWORK_TIMEOUT_MS = 120_000;
const GITHUB_API_TIMEOUT_MS = 30_000;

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
  if (!response.ok) {
    throw unprocessable(`GitHub returned HTTP ${response.status} while reconciling an existing Draft PR.`);
  }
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
