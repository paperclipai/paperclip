import type { TranscriptEntry } from "../types";

type JsonRecord = Record<string, unknown>;

const SAFE_WORKSPACE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$)).+$/;

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function workspaceChangeEntry(payload: JsonRecord, ts: string): TranscriptEntry {
  const totals = record(payload.totals);
  const files = (Array.isArray(payload.files) ? payload.files : [])
    .map(record)
    .filter((file) => SAFE_WORKSPACE_PATH.test(text(file.path)))
    .slice(0, 2000)
    .map((file) => {
      const rawOperation = text(file.operation);
      const operation: "create" | "modify" | "delete" | "rename" | "mode_change" =
        rawOperation === "create" ||
        rawOperation === "delete" ||
        rawOperation === "rename" ||
        rawOperation === "mode_change"
          ? rawOperation
          : "modify";
      const previousPath = nullableText(file.previousPath);
      return {
        path: text(file.path),
        operation,
        previousPath: previousPath && SAFE_WORKSPACE_PATH.test(previousPath) ? previousPath : null,
        additions: nullableNumber(file.additions),
        deletions: nullableNumber(file.deletions),
        binary: file.binary === true,
        diff: nullableText(file.diff),
        ...(file.diffTruncated === true ? { diffTruncated: true } : {}),
      };
    });
  return {
    kind: "workspace_change",
    ts,
    changeSetId: text(payload.changeSetId, "workspace-change"),
    revision: Math.max(1, number(payload.revision)),
    source: payload.source === "runner_verified" ? "runner_verified" : "harness_reported",
    complete: payload.complete === true,
    files,
    totals: {
      files: Math.max(files.length, number(totals.files)),
      additions: nullableNumber(totals.additions),
      deletions: nullableNumber(totals.deletions),
    },
    patchArtifactRef: nullableText(payload.patchArtifactRef),
  };
}
