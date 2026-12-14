import path from "node:path";

import { canonicalOpenCodeDisplayToolName } from "../../provider-events.js";

export type OpenCodeWorkspaceFileOperation =
  | "create"
  | "modify"
  | "delete"
  | "rename"
  | "mode_change";

export interface OpenCodeWorkspaceFileChange {
  path: string;
  operation: OpenCodeWorkspaceFileOperation;
  previousPath: string | null;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  diff: string | null;
  diffTruncated?: boolean;
}

const MAX_WORKSPACE_FILES = 2_000;
const MAX_WORKSPACE_FILE_DIFF_CHARS = 262_144;
const DIFF_TRUNCATION_SUFFIX = "\n… diff truncated by runner …\n";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function nonNegativeIntegerOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function boundDiff(value: unknown): { diff: string | null; diffTruncated?: boolean } {
  if (typeof value !== "string" || !value) return { diff: null };
  if (value.length <= MAX_WORKSPACE_FILE_DIFF_CHARS) return { diff: value };
  const maxPrefix = MAX_WORKSPACE_FILE_DIFF_CHARS - DIFF_TRUNCATION_SUFFIX.length;
  const prefix = value.slice(0, maxPrefix);
  const cut = prefix.lastIndexOf("\n");
  const trimmed = cut > 0 ? prefix.slice(0, cut) : prefix;
  return {
    diff: `${trimmed}${DIFF_TRUNCATION_SUFFIX}`,
    diffTruncated: true,
  };
}

export function normalizeOpenCodeWorkspaceRelativePath(
  value: unknown,
  workingRoots: readonly string[],
): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let candidate = value.trim().replace(/^file:\/\//, "").replaceAll("\\", "/");
  if (/^[A-Za-z]:\//.test(candidate) || candidate.startsWith("/")) {
    const absolute = path.posix.normalize(candidate);
    const relativePath = workingRoots
      .map((root) => path.posix.relative(root.replaceAll("\\", "/").replace(/\/+$/, ""), absolute))
      .find(
        (rel) =>
          rel &&
          rel !== "." &&
          rel !== ".." &&
          !rel.startsWith("../") &&
          !path.posix.isAbsolute(rel),
      );
    if (!relativePath) return null;
    candidate = relativePath;
  }
  candidate = path.posix.normalize(candidate);
  if (
    !candidate ||
    candidate === "." ||
    candidate.length > 1_024 ||
    candidate.startsWith("/") ||
    candidate.split("/").includes("..")
  ) {
    return null;
  }
  return candidate;
}

function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- "))) continue;
    else if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function patchFilesFromPart(
  part: Record<string, unknown>,
  workingRoots: readonly string[],
): OpenCodeWorkspaceFileChange[] {
  const paths = Array.isArray(part.files) ? part.files : [];
  return paths
    .slice(0, MAX_WORKSPACE_FILES)
    .flatMap((value): OpenCodeWorkspaceFileChange[] => {
      const normalized = normalizeOpenCodeWorkspaceRelativePath(value, workingRoots);
      if (!normalized) return [];
      return [
        {
          path: normalized,
          operation: "modify",
          previousPath: null,
          additions: null,
          deletions: null,
          binary: false,
          diff: null,
        },
      ];
    });
}

function fileChangeFromDiffEntry(
  rawPath: unknown,
  operation: OpenCodeWorkspaceFileOperation,
  previousRawPath: unknown,
  rawDiff: unknown,
  rawAdditions: unknown,
  rawDeletions: unknown,
  workingRoots: readonly string[],
): OpenCodeWorkspaceFileChange | null {
  const normalizedPath = normalizeOpenCodeWorkspaceRelativePath(rawPath, workingRoots);
  if (!normalizedPath) return null;
  const previousPath =
    operation === "rename"
      ? normalizeOpenCodeWorkspaceRelativePath(previousRawPath, workingRoots)
      : null;
  const effectiveOperation: OpenCodeWorkspaceFileOperation =
    operation === "rename" && previousPath === null ? "modify" : operation;
  const bounded = boundDiff(rawDiff);
  let additions = nonNegativeIntegerOrNull(rawAdditions);
  let deletions = nonNegativeIntegerOrNull(rawDeletions);
  if ((additions === null || deletions === null) && typeof rawDiff === "string" && rawDiff) {
    const counted = countDiffLines(rawDiff);
    if (additions === null) additions = counted.additions;
    if (deletions === null) deletions = counted.deletions;
  }
  return {
    path: normalizedPath,
    operation: effectiveOperation,
    previousPath: effectiveOperation === "rename" ? previousPath : null,
    additions,
    deletions,
    binary: false,
    diff: bounded.diff,
    ...(bounded.diffTruncated ? { diffTruncated: true } : {}),
  };
}

export function openCodeWorkspaceFilesFromPart(
  part: Record<string, unknown>,
  workingRoots: readonly string[],
): OpenCodeWorkspaceFileChange[] {
  const partType = text(part.type);
  if (partType === "patch") return patchFilesFromPart(part, workingRoots);
  if (!["tool", "tool-call", "tool_call"].includes(partType)) return [];

  const state = record(part.state);
  if (text(state.status).toLowerCase() !== "completed") return [];

  const canonicalTool = canonicalOpenCodeDisplayToolName(
    text(part.tool, text(part.name)),
    text(part.callID, text(part.callId)),
  ).toLowerCase();
  const metadata = record(state.metadata);
  const input = record(state.input);

  if (canonicalTool === "edit") {
    const filediff = record(metadata.filediff);
    const change = fileChangeFromDiffEntry(
      filediff.file ?? metadata.filepath ?? input.filePath ?? part.title,
      "modify",
      null,
      typeof filediff.patch === "string" ? filediff.patch : metadata.diff,
      filediff.additions,
      filediff.deletions,
      workingRoots,
    );
    return change ? [change] : [];
  }

  if (canonicalTool === "write") {
    const operation: OpenCodeWorkspaceFileOperation =
      metadata.exists === false ? "create" : "modify";
    const change = fileChangeFromDiffEntry(
      metadata.filepath ?? input.filePath ?? part.title,
      operation,
      null,
      metadata.diff,
      undefined,
      undefined,
      workingRoots,
    );
    return change ? [change] : [];
  }

  if (canonicalTool === "apply_patch") {
    const entries = Array.isArray(metadata.files) ? metadata.files : [];
    return entries
      .slice(0, MAX_WORKSPACE_FILES)
      .flatMap((entryValue): OpenCodeWorkspaceFileChange[] => {
        const entry = record(entryValue);
        const entryType = text(entry.type).toLowerCase();
        const operation: OpenCodeWorkspaceFileOperation =
          entryType === "add"
            ? "create"
            : entryType === "delete"
              ? "delete"
              : entryType === "move"
                ? "rename"
                : "modify";
        const targetPath =
          operation === "rename"
            ? (entry.movePath ?? entry.relativePath ?? entry.filePath)
            : (entry.relativePath ?? entry.filePath);
        const change = fileChangeFromDiffEntry(
          targetPath,
          operation,
          entry.filePath,
          entry.diff,
          entry.additions,
          entry.deletions,
          workingRoots,
        );
        return change ? [change] : [];
      });
  }

  return [];
}

export function mergeOpenCodeWorkspaceChange(
  previous: Record<string, unknown> | undefined,
  turnId: string,
  incoming: readonly OpenCodeWorkspaceFileChange[],
): Record<string, unknown> | null {
  if (incoming.length === 0) return null;
  const previousFiles = Array.isArray(record(previous).files)
    ? (record(previous).files as OpenCodeWorkspaceFileChange[])
    : [];
  const mergedByPath = new Map<string, OpenCodeWorkspaceFileChange>();
  for (const file of previousFiles) {
    if (file && typeof file.path === "string") mergedByPath.set(file.path, file);
  }
  for (const file of incoming) {
    const existing = mergedByPath.get(file.path);
    if (!existing) {
      if (mergedByPath.size >= MAX_WORKSPACE_FILES) continue;
      mergedByPath.set(file.path, file);
      continue;
    }
    const preservedOperation =
      existing.operation === "create" && file.operation === "modify"
        ? "create"
        : file.operation;
    const additions =
      existing.additions !== null && file.additions !== null
        ? existing.additions + file.additions
        : file.additions ?? existing.additions;
    const deletions =
      existing.deletions !== null && file.deletions !== null
        ? existing.deletions + file.deletions
        : file.deletions ?? existing.deletions;
    mergedByPath.set(file.path, {
      ...file,
      operation: preservedOperation,
      additions,
      deletions,
      diff: file.diff ?? existing.diff,
      ...(file.diffTruncated || (!file.diff && existing.diffTruncated)
        ? { diffTruncated: true }
        : {}),
    });
  }
  const files = [...mergedByPath.values()].slice(0, MAX_WORKSPACE_FILES);
  if (files.length === 0) return null;
  const hasUnknownStats = files.some(
    (file) => file.additions === null || file.deletions === null,
  );
  return {
    schema: "paperclip.workspace.diff.v1",
    changeSetId: `${turnId}:workspace`,
    revision: Number(record(previous).revision ?? 0) + 1,
    source: "harness_reported",
    complete: false,
    files,
    totals: {
      files: files.length,
      additions: hasUnknownStats
        ? null
        : files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
      deletions: hasUnknownStats
        ? null
        : files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    },
    patchArtifactRef: null,
  };
}
