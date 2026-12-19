import { createHash } from "node:crypto";

export const LOW_TRUST_PR_BRANCH_PREFIX = "low-trust/" as const;
export const LOW_TRUST_PR_LABEL = "low-trust-proposed" as const;

export const MAX_PROPOSED_PR_FILES = 50;
export const MAX_PROPOSED_PR_DIFF_BYTES = 256 * 1024; // 256 KiB
export const MAX_PROPOSED_PR_CHANGED_LINES = 5_000;

export interface ProposedPatchFileEntry {
  readonly path: string;
  readonly oldPath?: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
  readonly mode?: string | null;
}

export interface ProposedPatchValidationSummary {
  readonly changedFiles: number;
  readonly additions: number;
  readonly deletions: number;
  readonly diffBytes: number;
  readonly paths: readonly string[];
}

export type ProposedPatchValidationResult =
  | { readonly ok: true; readonly summary: ProposedPatchValidationSummary }
  | {
      readonly ok: false;
      readonly code:
        | "empty_diff"
        | "blocked_path"
        | "invalid_path"
        | "binary_file"
        | "unsupported_file_mode"
        | "too_many_files"
        | "diff_too_large"
        | "too_many_changed_lines"
        | "secret_detected";
      readonly reason: string;
      readonly details?: Record<string, unknown>;
    };

const LOW_TRUST_BRANCH_PATTERN = /^low-trust\/[a-z0-9][a-z0-9-]{0,39}-[a-f0-9]{8}$/;

export function sanitizeBranchSlug(rawSlug: string): string {
  const cleaned = rawSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return cleaned || "proposal";
}

export function deriveShortProposalId(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 8);
}

export function buildLowTrustProposalBranchName(rawSlug: string, shortId: string): string {
  const sanitized = sanitizeBranchSlug(rawSlug);
  const hexId = shortId.trim().toLowerCase().replace(/[^a-f0-9]/g, "").slice(0, 8);
  const branch = `${LOW_TRUST_PR_BRANCH_PREFIX}${sanitized}-${hexId}`;
  assertLowTrustProposalBranchName(branch);
  return branch;
}

export function assertLowTrustProposalBranchName(branch: string): void {
  if (!LOW_TRUST_BRANCH_PATTERN.test(branch)) {
    throw new Error(
      `Invalid low-trust proposal branch name "${branch}": must match ${LOW_TRUST_BRANCH_PATTERN.source}`,
    );
  }
}

export function validateBaseBranchName(rawBranch: string): string {
  const branch = rawBranch.trim();
  if (
    branch.length === 0 ||
    branch.length > 128 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    /[\u0000-\u0020\u007f~^:?*[\]\\]/.test(branch)
  ) {
    throw new Error("Invalid baseBranch name.");
  }
  return branch;
}

function normalizeRepoRelativePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
  const trimmed = rawPath.replace(/^\.\/+/, "");
  if (!trimmed || trimmed.startsWith("/")) return null;
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return segments.join("/");
}

export function classifyBlockedPath(rawPath: string): {
  valid: boolean;
  blocked: boolean;
  normalized: string | null;
  reason?: string;
} {
  const normalized = normalizeRepoRelativePath(rawPath);
  if (!normalized) {
    return {
      valid: false,
      blocked: true,
      normalized: null,
      reason: `Invalid repository path "${rawPath}".`,
    };
  }
  const lower = normalized.toLowerCase();
  const segments = lower.split("/");
  if (segments.includes(".git")) {
    return {
      valid: true,
      blocked: true,
      normalized,
      reason: `Modifications under .git/** are blocked (${normalized}).`,
    };
  }
  if (lower === ".github/workflows" || lower.startsWith(".github/workflows/")) {
    return {
      valid: true,
      blocked: true,
      normalized,
      reason: `Modifications under .github/workflows/** are blocked (${normalized}).`,
    };
  }
  return { valid: true, blocked: false, normalized };
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "github_pat", regex: /\bgh[pousr]_[A-Za-z0-9]{36}\b/ },
  { name: "github_fine_grained_pat", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: "aws_access_key_id", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "private_key_block", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "slack_token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "anthropic_api_key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: "openai_api_key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: "stripe_live_key", regex: /\b[rs]k_live_[A-Za-z0-9]{16,}\b/ },
  { name: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "paperclip_git_token_assignment", regex: /\bPAPERCLIP_GIT_TOKEN\s*=\s*\S+/ },
];

export function scanPatchForSecrets(patch: string): { patternName: string; filePath: string | null } | null {
  let currentFile: string | null = null;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentFile = match?.[2] ?? null;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const addedContent = line.slice(1);
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(addedContent)) {
        return { patternName: pattern.name, filePath: currentFile };
      }
    }
  }
  return null;
}

function extractDiffHeaderPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match) {
      paths.push(match[1]!, match[2]!);
    }
  }
  return paths;
}

export function validateProposedPullRequestPatch(input: {
  files: readonly ProposedPatchFileEntry[];
  patch: string;
  limits?: {
    maxFiles?: number;
    maxDiffBytes?: number;
    maxChangedLines?: number;
  };
}): ProposedPatchValidationResult {
  const maxFiles = input.limits?.maxFiles ?? MAX_PROPOSED_PR_FILES;
  const maxDiffBytes = input.limits?.maxDiffBytes ?? MAX_PROPOSED_PR_DIFF_BYTES;
  const maxChangedLines = input.limits?.maxChangedLines ?? MAX_PROPOSED_PR_CHANGED_LINES;

  if (input.files.length === 0 || input.patch.trim().length === 0) {
    return {
      ok: false,
      code: "empty_diff",
      reason: "No changes were detected in the workspace against the base branch.",
    };
  }

  const diffBytes = Buffer.byteLength(input.patch, "utf8");
  if (diffBytes > maxDiffBytes) {
    return {
      ok: false,
      code: "diff_too_large",
      reason: `Proposed diff size (${diffBytes} bytes) exceeds the ${maxDiffBytes}-byte safety limit.`,
      details: { diffBytes, maxDiffBytes },
    };
  }

  if (input.files.length > maxFiles) {
    return {
      ok: false,
      code: "too_many_files",
      reason: `Proposed PR modifies ${input.files.length} files, exceeding the ${maxFiles}-file safety limit.`,
      details: { changedFiles: input.files.length, maxFiles },
    };
  }

  if (
    input.patch.includes("\0") ||
    /^GIT binary patch$/m.test(input.patch) ||
    /^Binary files .+ differ$/m.test(input.patch)
  ) {
    return {
      ok: false,
      code: "binary_file",
      reason: "Binary file changes are blocked for low-trust pull request proposals.",
    };
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  const normalizedPaths: string[] = [];

  for (const file of input.files) {
    if (file.isBinary) {
      return {
        ok: false,
        code: "binary_file",
        reason: `Binary file changes are blocked (${file.path}).`,
        details: { path: file.path },
      };
    }
    if (file.mode === "120000" || file.mode === "160000") {
      return {
        ok: false,
        code: "unsupported_file_mode",
        reason: `Symlink or submodule changes (mode ${file.mode}) are blocked (${file.path}).`,
        details: { path: file.path, mode: file.mode },
      };
    }
    const candidates = [file.path, ...(file.oldPath ? [file.oldPath] : [])];
    for (const candidate of candidates) {
      const check = classifyBlockedPath(candidate);
      if (!check.valid) {
        return {
          ok: false,
          code: "invalid_path",
          reason: check.reason!,
          details: { path: candidate },
        };
      }
      if (check.blocked) {
        return {
          ok: false,
          code: "blocked_path",
          reason: check.reason!,
          details: { path: check.normalized },
        };
      }
    }
    const normalized = normalizeRepoRelativePath(file.path)!;
    normalizedPaths.push(normalized);
    totalAdditions += Math.max(0, file.additions);
    totalDeletions += Math.max(0, file.deletions);
  }

  // Defense in depth: also inspect raw diff headers so a crafted patch cannot
  // smuggle a blocked path that disagrees with the file summary.
  for (const headerPath of extractDiffHeaderPaths(input.patch)) {
    const check = classifyBlockedPath(headerPath);
    if (!check.valid) {
      return {
        ok: false,
        code: "invalid_path",
        reason: check.reason!,
        details: { path: headerPath },
      };
    }
    if (check.blocked) {
      return {
        ok: false,
        code: "blocked_path",
        reason: check.reason!,
        details: { path: check.normalized },
      };
    }
  }

  if (totalAdditions + totalDeletions > maxChangedLines) {
    return {
      ok: false,
      code: "too_many_changed_lines",
      reason: `Proposed PR changes ${totalAdditions + totalDeletions} lines, exceeding the ${maxChangedLines}-line safety limit.`,
      details: {
        additions: totalAdditions,
        deletions: totalDeletions,
        maxChangedLines,
      },
    };
  }

  const secretHit = scanPatchForSecrets(input.patch);
  if (secretHit) {
    return {
      ok: false,
      code: "secret_detected",
      reason: `Potential secret (${secretHit.patternName}) detected in proposed diff${secretHit.filePath ? ` (${secretHit.filePath})` : ""}. Remove credentials before proposing a pull request.`,
      details: { pattern: secretHit.patternName, path: secretHit.filePath },
    };
  }

  return {
    ok: true,
    summary: {
      changedFiles: normalizedPaths.length,
      additions: totalAdditions,
      deletions: totalDeletions,
      diffBytes,
      paths: normalizedPaths,
    },
  };
}

export function buildLowTrustPullRequestBody(
  userBody: string,
  provenance: {
    issueIdentifier?: string | null;
    issueId: string;
    agentName?: string | null;
    agentId: string;
    branchName: string;
    baseBranch: string;
    changedFiles: number;
    additions: number;
    deletions: number;
  },
): string {
  const issueLabel = provenance.issueIdentifier
    ? `${provenance.issueIdentifier} (\`${provenance.issueId}\`)`
    : `\`${provenance.issueId}\``;
  const agentLabel = provenance.agentName
    ? `${provenance.agentName} (\`${provenance.agentId}\`)`
    : `\`${provenance.agentId}\``;

  const banner = [
    "> [!WARNING]",
    `> **Low-Trust Agent Proposal** (\`${LOW_TRUST_PR_LABEL}\`)`,
    "> This **Draft PR** was opened by the Paperclip controller on behalf of a `low_trust_review` agent without exposing GitHub credentials to the sandbox.",
    "> Treat all changes and descriptions as untrusted until reviewed by a maintainer before marking ready for review or merging.",
    ">",
    `> - **Task:** ${issueLabel}`,
    `> - **Agent:** ${agentLabel}`,
    `> - **Branch:** \`${provenance.branchName}\` → \`${provenance.baseBranch}\``,
    `> - **Diff:** ${provenance.changedFiles} file(s), +${provenance.additions} / -${provenance.deletions}`,
  ].join("\n");

  return `${banner}\n\n---\n\n${userBody.trim()}\n`;
}
