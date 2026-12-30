import { describe, expect, it } from "vitest";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { validateToolContent } from "../../tool-content-guards.js";
import { pageGitHubReviewChanges } from "./review-changes.js";

const input = {
  priorReviewedCommit: "a".repeat(40),
  reviewedCommit: "b".repeat(40),
  policy: { ...defaultGitHubReviewPolicy(), ignoredPaths: ["private/**"] },
  status: "ahead",
  totalCommits: 12,
  page: 1,
};

describe("GitHub changes since review", () => {
  it("filters both names before paging and keeps GitHub's comparison limit visible", () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `src/${i}.ts` }));
    const visible = files.slice(2);
    files[0] = { filename: "private/new" };
    Object.assign(files[1], { previous_filename: "private/old" });
    const first = pageGitHubReviewChanges({ ...input, files });
    expect(first).toMatchObject({ untrusted: true, potentiallyTruncated: true, totalItems: 298, page: 1, hasMore: true });
    expect(first.items).toEqual(visible.slice(0, 10));
    const last = pageGitHubReviewChanges({ ...input, files, page: 30, listId: first.listId });
    expect(last.items).toEqual(visible.slice(-8));
    expect(last.hasMore).toBe(false);
  });

  it("bounds escaped patches in both MCP representations and returns every file once", () => {
    const patch = '+\\\"\n'.repeat(3500);
    const files = Array.from({ length: 300 }, (_, i) => ({
      filename: `src/${i}.ts`,
      patch: i < 4 ? patch : patch.slice(0, 200),
    }));
    const received: string[] = [];
    let result = pageGitHubReviewChanges({ ...input, files });
    expect(result.items.length).toBeLessThan(10);
    for (let page = 1; ; page++) {
      expect(result.page).toBe(page);
      const text = JSON.stringify(result);
      const response = JSON.stringify({ content: [{ type: "text", text }], structuredContent: result, isError: false });
      expect(Buffer.byteLength(response)).toBeLessThanOrEqual(128 * 1024);
      expect(JSON.parse(text)).toEqual(result);
      received.push(...result.items.map(file => file.filename));
      if (!result.hasMore) break;
      expect(page).toBeLessThan(300);
      result = pageGitHubReviewChanges({ ...input, files, page: page + 1, listId: result.listId });
    }
    expect(received).toEqual(files.map(file => file.filename));
  });

  it("accounts for redaction that expands a short value on every line", async () => {
    const patch = '+const x = "token=a"\n'.repeat(1170);
    const files = Array.from({ length: 5 }, (_, i) => ({ filename: `src/${i}.ts`, patch }));
    const data = pageGitHubReviewChanges({ ...input, files });
    const { value } = await validateToolContent({ value: { data }, direction: "result" });
    const structuredContent = (value as { data: typeof data }).data;
    const text = JSON.stringify(structuredContent);
    expect(text).not.toContain("token=a");
    expect(Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }], structuredContent }))).toBeLessThanOrEqual(128 * 1024);
  });

  it("ignores JSON key order but detects file order changes", () => {
    const files = [{ filename: "one", patch: "first" }, { filename: "two", patch: "second" }];
    const first = pageGitHubReviewChanges({ ...input, files });
    const reordered = files.map(({ filename, patch }) => ({ patch, filename }));
    expect(pageGitHubReviewChanges({ ...input, files: reordered }).listId).toBe(first.listId);
    expect(pageGitHubReviewChanges({ ...input, files: files.reverse() }).listId).not.toBe(first.listId);
  });

  it("handles a long first line, binary files, and pages beyond the end", () => {
    const files = [{ filename: "binary" }, { filename: "long", patch: "x".repeat(25_000) }];
    const first = pageGitHubReviewChanges({ ...input, files });
    expect(first.items).toEqual([files[0], { filename: "long", patch: "", patchTruncated: true, patchCharacters: 25_000 }]);
    expect(pageGitHubReviewChanges({ ...input, files, page: 2, listId: first.listId }))
      .toMatchObject({ page: 2, hasMore: false, items: [] });
  });

  it("clips only at complete UTF-8 lines and detects edits beyond the preview", () => {
    const prefix = "+👋\n".repeat(4096);
    const files = [{ filename: "one", patch: prefix + "+tail" }, { filename: "two", patch: prefix }];
    const first = pageGitHubReviewChanges({ ...input, files });
    expect(first.items[0]).toMatchObject({ patch: prefix, patchTruncated: true, patchCharacters: prefix.length + 5 });
    expect(first.items[1]).toEqual(files[1]);
    const next = { ...input, files, page: 2, listId: first.listId };
    expect(pageGitHubReviewChanges({ ...next, reviewedCommit: "c".repeat(40) })).toMatchObject({ page: 1, restarted: true });
    files[0]!.patch = prefix + "+edit";
    expect(pageGitHubReviewChanges(next)).toMatchObject({ page: 1, restarted: true });
  });
});
