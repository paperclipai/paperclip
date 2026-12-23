import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listUIAdapters } from "./registry";
import { workspaceChangeEntry } from "./paperclip-runner/workspace-change-entry";
import {
  ADAPTER_TRANSCRIPT_MAX_VISIBLE_ENTRIES,
  adapterTranscriptMaxVisibleEntries,
} from "./transcript-presentation";

describe("adapterTranscriptMaxVisibleEntries", () => {
  it("stays synchronized with UI adapter transcriptPresentation.maxVisibleEntries", () => {
    const expectedFromRegistry: Record<string, number> = {};
    for (const adapter of listUIAdapters()) {
      const limit = adapter.transcriptPresentation?.maxVisibleEntries;
      if (typeof limit === "number") {
        expectedFromRegistry[adapter.type] = limit;
      }
    }
    expect(ADAPTER_TRANSCRIPT_MAX_VISIBLE_ENTRIES).toEqual(expectedFromRegistry);
    for (const [adapterType, limit] of Object.entries(expectedFromRegistry)) {
      expect(adapterTranscriptMaxVisibleEntries(adapterType)).toBe(limit);
    }
    expect(adapterTranscriptMaxVisibleEntries("claude_local")).toBeUndefined();
    expect(adapterTranscriptMaxVisibleEntries(null)).toBeUndefined();
    expect(adapterTranscriptMaxVisibleEntries(undefined)).toBeUndefined();
  });

  it("keeps heavy catalog, motion, and adapter-registry imports out of issue-detail hot paths", () => {
    const uiSrc = path.resolve(import.meta.dirname, "..");
    const providerToolIconSrc = fs.readFileSync(
      path.join(uiSrc, "components/ProviderToolIcon.tsx"),
      "utf8",
    );
    expect(providerToolIconSrc).not.toMatch(/from\s+["']@\/api\/tools["']/);

    const runnerActivityGroupSrc = fs.readFileSync(
      path.join(uiSrc, "components/task-chat/TaskChatRunnerActivityGroup.tsx"),
      "utf8",
    );
    expect(runnerActivityGroupSrc).not.toMatch(/from\s+["'](?:motion\/react|framer-motion)["']/);

    const issueChatMessagesSrc = fs.readFileSync(
      path.join(uiSrc, "lib/issue-chat-messages.ts"),
      "utf8",
    );
    expect(issueChatMessagesSrc).not.toMatch(/from\s+["']\.\.\/adapters\/registry["']/);

    const nativeRunEventsSrc = fs.readFileSync(
      path.join(uiSrc, "components/transcript/native-run-events.ts"),
      "utf8",
    );
    expect(nativeRunEventsSrc).not.toMatch(/from\s+["']@\/adapters\/paperclip-runner["']/);
  });

  it("preserves leading and trailing spaces in workspaceChangeEntry file paths", () => {
    const entry = workspaceChangeEntry(
      {
        changeSetId: "cs-1",
        revision: 1,
        source: "runner_verified",
        complete: true,
        files: [
          {
            path: "dir/file with trailing space.txt ",
            previousPath: "dir/old name .txt ",
            operation: "rename",
            additions: 1,
            deletions: 0,
          },
        ],
        totals: { files: 1, additions: 1, deletions: 0 },
      },
      "2026-04-06T12:00:00.000Z",
    );
    expect(entry.kind).toBe("workspace_change");
    if (entry.kind === "workspace_change") {
      expect(entry.files[0]?.path).toBe("dir/file with trailing space.txt ");
      expect(entry.files[0]?.previousPath).toBe("dir/old name .txt ");
    }
  });
});
