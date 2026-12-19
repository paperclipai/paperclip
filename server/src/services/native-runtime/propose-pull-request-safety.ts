import { createHash } from "node:crypto";

export const LOW_TRUST_PR_BRANCH_PREFIX = "low-trust/" as const;
export const LOW_TRUST_PR_LABEL = "low-trust-proposed" as const;

export const MAX_PROPOSED_PR_FILES = 50;
export const MAX_PROPOSED_PR_DIFF_BYTES = 256 * 1024;
export const MAX_PROPOSED_PR_CHANGED_LINES = 5_000;

export interface ProposedPatchFileEntry {
  readonly path: string;
  readonly oldPath?: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
  readonly mode?: string | null;
  readonly oldMode?: string | null;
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
const UNSUPPORTED_GIT_MODES = new Set(["120000", "160000"]);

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

function unquoteGitPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('"')) return trimmed;
  if (!trimmed.endsWith('"') || trimmed.length < 2) return null;
  const bytes: number[] = [];
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i]!;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    i += 1;
    if (i >= trimmed.length - 1) return null;
    const esc = trimmed[i]!;
    if (esc === '"') bytes.push(0x22);
    else if (esc === "\\") bytes.push(0x5c);
    else if (esc === "a") bytes.push(0x07);
    else if (esc === "b") bytes.push(0x08);
    else if (esc === "f") bytes.push(0x0c);
    else if (esc === "n") bytes.push(0x0a);
    else if (esc === "r") bytes.push(0x0d);
    else if (esc === "t") bytes.push(0x09);
    else if (esc === "v") bytes.push(0x0b);
    else if (/[0-7]/.test(esc)) {
      const oct = trimmed.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return null;
      bytes.push(Number.parseInt(oct, 8));
      i += 2;
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(rawPath: string, prefix: "a/" | "b/"): string {
  return rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
}

function parseDiffGitLine(line: string): [string, string] | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length);
  if (!rest) return null;

  const parseToken = (start: number): { value: string; next: number } | null => {
    if (start >= rest.length) return null;
    if (rest[start] === '"') {
      let i = start + 1;
      while (i < rest.length) {
        if (rest[i] === "\\") {
          i += 2;
          continue;
        }
        if (rest[i] === '"') {
          const decoded = unquoteGitPath(rest.slice(start, i + 1));
          return decoded === null ? null : { value: decoded, next: i + 1 };
        }
        i += 1;
      }
      return null;
    }
    const space = rest.indexOf(" ", start);
    if (space === -1) return { value: rest.slice(start), next: rest.length };
    return { value: rest.slice(start, space), next: space };
  };

  if (rest.startsWith('"')) {
    const first = parseToken(0);
    if (!first || rest[first.next] !== " ") return null;
    const second = parseToken(first.next + 1);
    if (!second || second.next !== rest.length) return null;
    return [stripDiffPrefix(first.value, "a/"), stripDiffPrefix(second.value, "b/")];
  }

  if (rest.endsWith('"')) {
    let quoteStart = -1;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === " " && rest[i + 1] === '"') {
        quoteStart = i + 1;
        break;
      }
    }
    if (quoteStart > 0) {
      const firstRaw = rest.slice(0, quoteStart - 1);
      const second = parseToken(quoteStart);
      if (second && second.next === rest.length) {
        return [stripDiffPrefix(firstRaw, "a/"), stripDiffPrefix(second.value, "b/")];
      }
    }
  }

  const marker = " b/";
  if (rest.startsWith("a/")) {
    const splitAt = rest.indexOf(marker, 2);
    if (splitAt > 0) {
      const aPath = rest.slice(2, splitAt);
      const bPath = rest.slice(splitAt + marker.length);
      if (aPath && bPath) return [aPath, bPath];
    }
  }

  const first = parseToken(0);
  if (!first || rest[first.next] !== " ") return null;
  const secondRaw = rest.slice(first.next + 1);
  if (!secondRaw) return null;
  return [stripDiffPrefix(first.value, "a/"), stripDiffPrefix(secondRaw, "b/")];
}

function parsePatchHeaderPath(rawValue: string, expectedPrefix?: "a/" | "b/"): string | null {
  const withoutTab = rawValue.includes("\t") ? rawValue.slice(0, rawValue.indexOf("\t")) : rawValue;
  const trimmed = withoutTab.trim();
  if (trimmed === "/dev/null") return null;
  const unquoted = unquoteGitPath(trimmed);
  if (unquoted === null) return "";
  if (expectedPrefix) return stripDiffPrefix(unquoted, expectedPrefix);
  return unquoted;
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
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const parsed = parseDiffGitLine(line);
      currentFile = parsed?.[1] ?? null;
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("+++ ")) {
        const parsedPath = parsePatchHeaderPath(line.slice(4), "b/");
        if (parsedPath) currentFile = parsedPath;
        continue;
      }
      if (line.startsWith("@@ ")) {
        inHunk = true;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      continue;
    }
    if (!line.startsWith("+")) continue;
    const addedContent = line.slice(1);
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(addedContent)) {
        return { patternName: pattern.name, filePath: currentFile };
      }
    }
  }
  return null;
}

interface ParsedPatchHeaderMetadata {
  readonly paths: string[];
  readonly modes: Array<{ readonly path: string | null; readonly mode: string }>;
  readonly malformedHeader: boolean;
}

function inspectPatchHeaders(patch: string): ParsedPatchHeaderMetadata {
  const paths: string[] = [];
  const modes: Array<{ readonly path: string | null; readonly mode: string }> = [];
  let inHunk = false;
  let currentPath: string | null = null;
  let malformedHeader = false;

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      const parsed = parseDiffGitLine(line);
      if (!parsed) {
        malformedHeader = true;
        currentPath = null;
      } else {
        paths.push(parsed[0], parsed[1]);
        currentPath = parsed[1];
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (inHunk) continue;

    if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      const raw = line.slice(line.indexOf(" from ") + " from ".length);
      const parsed = parsePatchHeaderPath(raw);
      if (parsed === "") malformedHeader = true;
      else if (parsed) paths.push(parsed);
      continue;
    }
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      const raw = line.slice(line.indexOf(" to ") + " to ".length);
      const parsed = parsePatchHeaderPath(raw);
      if (parsed === "") malformedHeader = true;
      else if (parsed) {
        paths.push(parsed);
        currentPath = parsed;
      }
      continue;
    }
    if (line.startsWith("--- ")) {
      const parsed = parsePatchHeaderPath(line.slice(4), "a/");
      if (parsed === "") malformedHeader = true;
      else if (parsed) paths.push(parsed);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const parsed = parsePatchHeaderPath(line.slice(4), "b/");
      if (parsed === "") malformedHeader = true;
      else if (parsed) {
        paths.push(parsed);
        currentPath = parsed;
      }
      continue;
    }
    const modeMatch = /^(?:old|new|new file|deleted file) mode ([0-7]{6})$/.exec(line);
    if (modeMatch) {
      modes.push({ path: currentPath, mode: modeMatch[1]! });
    }
  }

  return { paths, modes, malformedHeader };
}

export function parsePatchFileEntries(patch: string): ProposedPatchFileEntry[] {
  const entries: Array<{
    path: string;
    oldPath: string | null;
    additions: number;
    deletions: number;
    isBinary: boolean;
    mode: string | null;
    oldMode: string | null;
  }> = [];

  let current: (typeof entries)[number] | null = null;
  let inHunk = false;

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      const parsed = parseDiffGitLine(line);
      if (parsed) {
        current = {
          path: parsed[1],
          oldPath: parsed[0] !== parsed[1] ? parsed[0] : null,
          additions: 0,
          deletions: 0,
          isBinary: false,
          mode: null,
          oldMode: null,
        };
        entries.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
        const parsed = parsePatchHeaderPath(line.slice(line.indexOf(" from ") + " from ".length));
        if (parsed) current.oldPath = parsed;
      } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
        const parsed = parsePatchHeaderPath(line.slice(line.indexOf(" to ") + " to ".length));
        if (parsed) current.path = parsed;
      } else if (line.startsWith("old mode ") || line.startsWith("deleted file mode ")) {
        const match = /([0-7]{6})$/.exec(line);
        if (match) current.oldMode = match[1]!;
      } else if (line.startsWith("new mode ") || line.startsWith("new file mode ")) {
        const match = /([0-7]{6})$/.exec(line);
        if (match) current.mode = match[1]!;
      } else if (line === "GIT binary patch" || /^Binary files .+ differ$/.test(line)) {
        current.isBinary = true;
      }
      continue;
    }
    if (line.startsWith("+")) current.additions += 1;
    else if (line.startsWith("-")) current.deletions += 1;
  }

  return entries;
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
  const declaredPathSet = new Set<string>();

  for (const file of input.files) {
    if (file.isBinary) {
      return {
        ok: false,
        code: "binary_file",
        reason: `Binary file changes are blocked (${file.path}).`,
        details: { path: file.path },
      };
    }
    for (const candidateMode of [file.mode, file.oldMode]) {
      if (candidateMode && UNSUPPORTED_GIT_MODES.has(candidateMode)) {
        return {
          ok: false,
          code: "unsupported_file_mode",
          reason: `Symlink or submodule changes (mode ${candidateMode}) are blocked (${file.path}).`,
          details: { path: file.path, mode: candidateMode },
        };
      }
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
      declaredPathSet.add(check.normalized!);
    }
    const normalized = normalizeRepoRelativePath(file.path)!;
    normalizedPaths.push(normalized);
    totalAdditions += Math.max(0, file.additions);
    totalDeletions += Math.max(0, file.deletions);
  }

  const headerMetadata = inspectPatchHeaders(input.patch);
  if (headerMetadata.malformedHeader || headerMetadata.paths.length === 0) {
    return {
      ok: false,
      code: "invalid_path",
      reason: "Proposed diff contains malformed or missing git diff headers.",
    };
  }

  for (const headerMode of headerMetadata.modes) {
    if (UNSUPPORTED_GIT_MODES.has(headerMode.mode)) {
      return {
        ok: false,
        code: "unsupported_file_mode",
        reason: `Symlink or submodule changes (mode ${headerMode.mode}) are blocked${headerMode.path ? ` (${headerMode.path})` : ""}.`,
        details: { path: headerMode.path, mode: headerMode.mode },
      };
    }
  }

  for (const headerPath of headerMetadata.paths) {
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
    if (!declaredPathSet.has(check.normalized!)) {
      return {
        ok: false,
        code: "invalid_path",
        reason: `Diff header path "${check.normalized}" does not match the validated file summary.`,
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
