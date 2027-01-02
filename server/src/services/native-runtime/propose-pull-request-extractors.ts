import { copyFile, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { badRequest, unprocessable } from "../../errors.js";
import { serverGit } from "../server-git.js";
import {
  MAX_PROPOSED_PR_DIFF_BYTES,
  parsePatchFileEntries,
  validateBaseBranchName,
  type ProposedPatchFileEntry,
} from "./propose-pull-request-safety.js";

export const GIT_READ_TIMEOUT_MS = 30_000;
export const MAX_PATCH_CAPTURE_BYTES = MAX_PROPOSED_PR_DIFF_BYTES + 64 * 1024;
export const SANDBOX_SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export const SAFE_READONLY_GIT_ARGS = [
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
        await utimes(tmpIndex, indexStat.atime, indexStat.mtime);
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
  'if [ -n "$IDX" ] && [ -f "$IDX" ]; then cp -p "$IDX" "$TMPD/index"; fi',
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
