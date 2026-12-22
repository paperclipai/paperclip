import { describe, expect, it } from "vitest";

import {
  MAX_WORKSPACE_TURN_DIFF_CHARS,
  mergeOpenCodeWorkspaceChange,
  openCodeWorkspaceFilesFromPart,
} from "./workspace-changes.js";

describe("OpenCode workspace changes", () => {
  const roots = ["/workspace/repo", "/private/workspace/repo"];

  it("extracts edit, write, and apply_patch file changes within workspace roots using OpenCode metadata fields", () => {
    expect(
      openCodeWorkspaceFilesFromPart(
        {
          type: "tool",
          tool: "write",
          state: {
            status: "completed",
            metadata: { filepath: "/private/workspace/repo/src/new.ts", exists: false },
          },
        },
        roots,
      ),
    ).toEqual([
      {
        path: "src/new.ts",
        operation: "create",
        previousPath: null,
        additions: null,
        deletions: null,
        binary: false,
        diff: null,
      },
    ]);

    expect(
      openCodeWorkspaceFilesFromPart(
        {
          type: "tool",
          tool: "edit",
          state: {
            status: "completed",
            metadata: {
              filediff: {
                file: "/workspace/repo/src/app.ts",
                patch: "@@ -1 +1 @@\n-old\n+new\n",
                additions: 1,
                deletions: 1,
              },
            },
          },
        },
        roots,
      ),
    ).toEqual([
      {
        path: "src/app.ts",
        operation: "modify",
        previousPath: null,
        additions: 1,
        deletions: 1,
        binary: false,
        diff: "@@ -1 +1 @@\n-old\n+new\n",
      },
    ]);

    expect(
      openCodeWorkspaceFilesFromPart(
        {
          type: "tool",
          tool: "apply_patch",
          state: {
            status: "completed",
            metadata: {
              files: [
                {
                  type: "add",
                  filePath: "/workspace/repo/a.ts",
                  relativePath: "a.ts",
                  patch: "@@ -0,0 +1 @@\n+a\n",
                  additions: 1,
                  deletions: 0,
                },
                {
                  type: "delete",
                  filePath: "/workspace/repo/b.ts",
                  relativePath: "b.ts",
                  patch: "@@ -1 +0,0 @@\n-b\n",
                  additions: 0,
                  deletions: 1,
                },
                {
                  type: "move",
                  filePath: "/workspace/repo/old.ts",
                  movePath: "/workspace/repo/new.ts",
                  relativePath: "new.ts",
                  patch: "",
                  additions: 0,
                  deletions: 0,
                },
                {
                  type: "update",
                  filePath: "/etc/passwd",
                  relativePath: "../../etc/passwd",
                  patch: "@@ -1 +1 @@\n+x\n",
                  additions: 1,
                  deletions: 0,
                },
              ],
            },
          },
        },
        roots,
      ),
    ).toEqual([
      {
        path: "a.ts",
        operation: "create",
        previousPath: null,
        additions: 1,
        deletions: 0,
        binary: false,
        diff: "@@ -0,0 +1 @@\n+a\n",
      },
      {
        path: "b.ts",
        operation: "delete",
        previousPath: null,
        additions: 0,
        deletions: 1,
        binary: false,
        diff: "@@ -1 +0,0 @@\n-b\n",
      },
      {
        path: "new.ts",
        operation: "rename",
        previousPath: "old.ts",
        additions: 0,
        deletions: 0,
        binary: false,
        diff: null,
      },
    ]);
  });

  it("ignores non-completed tool states, rejects traversal paths, and composes repeated edits to one file consistently", () => {
    expect(
      openCodeWorkspaceFilesFromPart(
        {
          type: "tool",
          tool: "edit",
          state: {
            status: "running",
            metadata: { filediff: { file: "/workspace/repo/src/app.ts" } },
          },
        },
        roots,
      ),
    ).toEqual([]);

    expect(
      openCodeWorkspaceFilesFromPart(
        {
          type: "patch",
          files: ["../escape.ts", "/abs/path.ts", "ok/file.ts"],
        },
        roots,
      ),
    ).toEqual([
      {
        path: "ok/file.ts",
        operation: "modify",
        previousPath: null,
        additions: null,
        deletions: null,
        binary: false,
        diff: null,
      },
    ]);

    const first = mergeOpenCodeWorkspaceChange(undefined, "turn-1", [
      {
        path: "src/file.ts",
        operation: "create",
        previousPath: null,
        additions: 1,
        deletions: 1,
        binary: false,
        diff: "@@ -1 +1 @@\n-a\n+b\n",
      },
    ]);
    const second = mergeOpenCodeWorkspaceChange(first ?? undefined, "turn-1", [
      {
        path: "src/file.ts",
        operation: "modify",
        previousPath: null,
        additions: 1,
        deletions: 1,
        binary: false,
        diff: "@@ -1 +1 @@\n-b\n+c\n",
      },
    ]);
    expect(second).toMatchObject({
      revision: 2,
      totals: { files: 1, additions: 2, deletions: 2 },
      files: [
        {
          path: "src/file.ts",
          operation: "create",
          additions: 2,
          deletions: 2,
          diff: "@@ -1 +1 @@\n-a\n+b\n@@ -1 +1 @@\n-b\n+c\n",
        },
      ],
    });

    const createdWithoutDiff = mergeOpenCodeWorkspaceChange(undefined, "turn-2", [
      {
        path: "src/written.ts",
        operation: "create",
        previousPath: null,
        additions: null,
        deletions: null,
        binary: false,
        diff: null,
      },
    ]);
    const editedAfterWrite = mergeOpenCodeWorkspaceChange(createdWithoutDiff ?? undefined, "turn-2", [
      {
        path: "src/written.ts",
        operation: "modify",
        previousPath: null,
        additions: 1,
        deletions: 1,
        binary: false,
        diff: "@@ -1 +1 @@\n-x\n+y\n",
      },
    ]);
    expect(editedAfterWrite).toMatchObject({
      totals: { files: 1, additions: null, deletions: null },
      files: [
        {
          path: "src/written.ts",
          operation: "create",
          additions: null,
          deletions: null,
          diff: null,
          diffTruncated: true,
        },
      ],
    });
  });

  it("enforces both per-file and cumulative turn diff budgets while preserving counts", () => {
    const huge = `${"+line\n".repeat(60_000)}`;
    const perFile = openCodeWorkspaceFilesFromPart(
      {
        type: "tool",
        tool: "edit",
        state: {
          status: "completed",
          metadata: {
            filediff: {
              file: "/workspace/repo/big.ts",
              patch: huge,
              additions: 60_000,
              deletions: 0,
            },
          },
        },
      },
      roots,
    );
    expect(perFile).toHaveLength(1);
    expect(perFile[0]?.diffTruncated).toBe(true);
    expect(perFile[0]?.diff?.length).toBeLessThanOrEqual(262_144);
    expect(perFile[0]?.additions).toBe(60_000);

    const chunk = `${"+line\n".repeat(16_000)}`;
    let state: Record<string, unknown> | undefined;
    for (let index = 0; index < 4; index += 1) {
      const files = openCodeWorkspaceFilesFromPart(
        {
          type: "tool",
          tool: "edit",
          state: {
            status: "completed",
            metadata: {
              filediff: {
                file: `/workspace/repo/file-${index}.ts`,
                patch: chunk,
                additions: 16_000,
                deletions: 0,
              },
            },
          },
        },
        roots,
      );
      state = mergeOpenCodeWorkspaceChange(state, "turn-budget", files) ?? undefined;
    }
    const resultFiles = (state?.files ?? []) as Array<{ diff: string | null; diffTruncated?: boolean }>;
    const totalDiffChars = resultFiles.reduce((sum, file) => sum + (file.diff?.length ?? 0), 0);
    expect(totalDiffChars).toBeLessThanOrEqual(MAX_WORKSPACE_TURN_DIFF_CHARS);
    expect(resultFiles.some((file) => file.diff === null && file.diffTruncated === true)).toBe(true);
    expect(state?.totals).toEqual({ files: 4, additions: 64_000, deletions: 0 });
  });
});
