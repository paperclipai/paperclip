import { canonicalOpenCodeDisplayToolName } from "../../provider-events.js";
import {
  boundedPatch,
  countPatchLines,
  relativeWorkspacePath,
} from "../../tool-file-changes.js";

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
const MAX_WORKSPACE_FILE_DIFF_BYTES = 262_144;
export const MAX_WORKSPACE_TURN_DIFF_CHARS = 262_144;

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

function boundFileDiff(value: unknown): { diff: string | null; diffTruncated?: boolean } {
  if (typeof value !== "string" || !value) return { diff: null };
  const bounded = boundedPatch(value, MAX_WORKSPACE_FILE_DIFF_BYTES);
  return {
    diff: bounded.diff,
    ...(bounded.truncated ? { diffTruncated: true } : {}),
  };
}

function patchFilesFromPart(
  part: Record<string, unknown>,
  workingRoots: readonly string[],
): OpenCodeWorkspaceFileChange[] {
  const paths = Array.isArray(part.files) ? part.files : [];
  return paths
    .slice(0, MAX_WORKSPACE_FILES)
    .flatMap((value): OpenCodeWorkspaceFileChange[] => {
      const normalized = relativeWorkspacePath(value, workingRoots);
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
  const normalizedPath = relativeWorkspacePath(rawPath, workingRoots);
  if (!normalizedPath) return null;
  const previousPath =
    operation === "rename"
      ? relativeWorkspacePath(previousRawPath, workingRoots)
      : null;
  const effectiveOperation: OpenCodeWorkspaceFileOperation =
    operation === "rename" && previousPath === null ? "modify" : operation;
  const bounded = boundFileDiff(rawDiff);
  let additions = nonNegativeIntegerOrNull(rawAdditions);
  let deletions = nonNegativeIntegerOrNull(rawDeletions);
  if ((additions === null || deletions === null) && typeof rawDiff === "string" && rawDiff) {
    const counted = countPatchLines(rawDiff);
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
        const rawPatch =
          typeof entry.patch === "string" ? entry.patch : entry.diff;
        const change = fileChangeFromDiffEntry(
          targetPath,
          operation,
          entry.filePath,
          rawPatch,
          entry.additions,
          entry.deletions,
          workingRoots,
        );
        return change ? [change] : [];
      });
  }

  return [];
}

function mergeFileChange(
  existing: OpenCodeWorkspaceFileChange,
  incoming: OpenCodeWorkspaceFileChange,
): OpenCodeWorkspaceFileChange {
  const preservedOperation: OpenCodeWorkspaceFileOperation =
    existing.operation === "create" && incoming.operation === "modify"
      ? "create"
      : incoming.operation;
  const additions =
    existing.additions !== null && incoming.additions !== null
      ? existing.additions + incoming.additions
      : null;
  const deletions =
    existing.deletions !== null && incoming.deletions !== null
      ? existing.deletions + incoming.deletions
      : null;

  if (
    existing.diff !== null &&
    incoming.diff !== null &&
    !existing.diffTruncated &&
    !incoming.diffTruncated
  ) {
    const combined = boundFileDiff(
      `${existing.diff.trimEnd()}\n${incoming.diff}`,
    );
    return {
      ...incoming,
      operation: preservedOperation,
      additions,
      deletions,
      diff: combined.diff,
      ...(combined.diffTruncated ? { diffTruncated: true } : {}),
    };
  }

  return {
    ...incoming,
    operation: preservedOperation,
    additions,
    deletions,
    diff: null,
    ...(existing.diff !== null || incoming.diff !== null || existing.diffTruncated || incoming.diffTruncated
      ? { diffTruncated: true }
      : {}),
  };
}

function applyTurnDiffBudget(
  files: readonly OpenCodeWorkspaceFileChange[],
): OpenCodeWorkspaceFileChange[] {
  let remainingChars = MAX_WORKSPACE_TURN_DIFF_CHARS;
  return files.map((file) => {
    if (file.diff === null) return file;
    if (file.diff.length <= remainingChars) {
      remainingChars -= file.diff.length;
      return file;
    }
    remainingChars = 0;
    return {
      ...file,
      diff: null,
      diffTruncated: true,
    };
  });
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
    mergedByPath.set(file.path, mergeFileChange(existing, file));
  }
  const files = applyTurnDiffBudget(
    [...mergedByPath.values()].slice(0, MAX_WORKSPACE_FILES),
  );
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
