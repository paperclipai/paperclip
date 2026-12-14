import { describe, expect, it } from "vitest";

import {
  mergeOpenCodeWorkspaceChange,
  openCodeWorkspaceFilesFromPart,
} from "./workspace-changes.js";

describe("OpenCode workspace changes", () => {
  const roots = ["/workspace/repo", "/private/workspace/repo"];

  it("extracts edit, write, and apply_patch file changes within workspace roots", () => {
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
                { type: "add", filePath: "/workspace/repo/a.ts", diff: "+a\n", additions: 1, deletions: 0 },
                { type: "delete", filePath: "/workspace/repo/b.ts", diff: "-b\n", additions: 0, deletions: 1 },
                {
                  type: "move",
                  filePath: "/workspace/repo/old.ts",
                  movePath: "/workspace/repo/new.ts",
                  diff: "",
                  additions: 0,
                  deletions: 0,
                },
                { type: "update", filePath: "/etc/passwd", diff: "+x\n", additions: 1, deletions: 0 },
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
        diff: "+a\n",
      },
      {
        path: "b.ts",
        operation: "delete",
        previousPath: null,
        additions: 0,
        deletions: 1,
        binary: false,
        diff: "-b\n",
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

  it("ignores non-completed tool states, traversal paths, and merges multi-step edits cleanly", () => {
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
        additions: 2,
        deletions: 0,
        binary: false,
        diff: "+a\n+b\n",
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
        diff: "-b\n+c\n",
      },
    ]);
    expect(second).toMatchObject({
      revision: 2,
      totals: { files: 1, additions: 3, deletions: 1 },
      files: [
        {
          path: "src/file.ts",
          operation: "create",
          additions: 3,
          deletions: 1,
        },
      ],
    });
  });

  it("bounds oversized file diffs while preserving counts", () => {
    const huge = `${"+line\n".repeat(60_000)}`;
    const files = openCodeWorkspaceFilesFromPart(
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
    expect(files).toHaveLength(1);
    expect(files[0]?.diffTruncated).toBe(true);
    expect(files[0]?.diff?.length).toBeLessThanOrEqual(262_144);
    expect(files[0]?.additions).toBe(60_000);
  });
});
