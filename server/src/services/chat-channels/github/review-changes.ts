import type { GitHubReviewPolicy } from "@paperclipai/shared";
import { unprocessable } from "../../../errors.js";
import { redactEventPayload } from "../../../redaction.js";
import { hashToolValue } from "../../tool-content-guards.js";
import { githubReviewPathIsExcluded } from "../../chat-github-review-policy.js";

const PATCH_BYTES = 24 * 1024;
const PAGE_BYTES = 128 * 1024;
const MCP_FRAMING_BYTES = 256;
const PAGE_FILES = 10;
export const GITHUB_COMPARE_FILE_LIMIT = 300;

type Change = { filename: string; previous_filename?: string; patch?: string };

function mcpBytes(value: unknown) {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text));
}

function fileBytes(file: Change) {
  const redacted = redactEventPayload(file, { preserveTransferCapabilities: true });
  return Math.max(mcpBytes(file), mcpBytes(redacted));
}

function preview(file: Change, budget: number) {
  if (!file.patch || Buffer.byteLength(file.patch) <= PATCH_BYTES) {
    const size = fileBytes(file);
    if (!file.patch || size <= budget) return { item: file, size };
  }
  const bytes = Buffer.from(file.patch);
  let end = bytes.lastIndexOf(10, PATCH_BYTES - 1) + 1;
  const item = { ...file, patch: bytes.toString("utf8", 0, end), patchTruncated: true, patchCharacters: file.patch.length };
  let size = fileBytes(item);
  while (end > 0 && size > budget) {
    end = end < 2 ? 0 : bytes.lastIndexOf(10, Math.floor(end / 2) - 1) + 1;
    item.patch = bytes.toString("utf8", 0, end);
    size = fileBytes(item);
  }
  return { item, size };
}

export function pageGitHubReviewChanges(input: {
  files: Change[];
  policy: GitHubReviewPolicy;
  priorReviewedCommit: string;
  reviewedCommit: string;
  status: string;
  totalCommits: number;
  page: number;
  listId?: string;
}) {
  const files = input.files.filter(file =>
    !githubReviewPathIsExcluded(file.filename, input.policy) &&
    !githubReviewPathIsExcluded(file.previous_filename ?? file.filename, input.policy),
  );
  const listId = hashToolValue([input.priorReviewedCommit, input.reviewedCommit, files]);
  const restarted = input.listId !== undefined && input.listId !== listId;
  const page = restarted ? 1 : input.page;
  const result = {
    untrusted: true,
    priorReviewedCommit: input.priorReviewedCommit,
    reviewedCommit: input.reviewedCommit,
    status: input.status,
    totalCommits: input.totalCommits,
    potentiallyTruncated: input.files.length >= GITHUB_COMPARE_FILE_LIMIT,
    guidance: "GitHub limits comparisons to 300 files. Read all current PR files before claiming complete coverage. Force pushes can change ancestry.",
    totalItems: files.length,
    listId,
    page,
    ...(restarted ? { restarted: true } : {}),
  };
  const overhead = mcpBytes({ ...result, page: GITHUB_COMPARE_FILE_LIMIT, restarted: true, hasMore: false, items: [] });
  const budget = PAGE_BYTES - MCP_FRAMING_BYTES - overhead;
  const items: Change[] = [];
  let used = 0;
  let current = 1;
  for (const file of files) {
    const { item, size } = preview(file, budget);
    if (size > budget) throw unprocessable("GitHub comparison file metadata exceeds the review limit.");
    if (items.length === PAGE_FILES || used + size > budget) {
      if (current === page) return { ...result, items, hasMore: true };
      current++;
      items.length = 0;
      used = 0;
    }
    items.push(item);
    used += size;
  }
  return { ...result, items: current === page ? items : [], hasMore: false };
}
