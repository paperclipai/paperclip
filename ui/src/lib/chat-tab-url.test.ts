import { describe, expect, it } from "vitest";
import {
  hydrateChatPanelTab,
  parseChatPanelTabParam,
  readChatPanelTabFromSearch,
  resolveHashForChatPanelTab,
  serializeChatPanelTabParam,
  writeChatPanelTabToSearch,
} from "./chat-tab-url";
import type { TaskSidePanelTabPayload } from "./task-side-panel-state";

describe("chat-tab-url", () => {
  describe("serializeChatPanelTabParam & parseChatPanelTabParam", () => {
    it("round-trips built-in tab kinds", () => {
      const cases: Array<[TaskSidePanelTabPayload, string, ReturnType<typeof parseChatPanelTabParam>]> = [
        [{ kind: "agent-tasks" }, "tasks", { kind: "agent-tasks" }],
        [{ kind: "artifacts" }, "artifacts", { kind: "artifacts" }],
        [{ kind: "properties" }, "properties", { kind: "properties" }],
        [{ kind: "subtasks" }, "subtasks", { kind: "subtasks" }],
      ];
      for (const [payload, serialized, parsed] of cases) {
        expect(serializeChatPanelTabParam(payload)).toBe(serialized);
        expect(parseChatPanelTabParam(serialized)).toEqual(parsed);
      }
    });

    it("accepts case-insensitive built-in names and agent-tasks alias", () => {
      expect(parseChatPanelTabParam("Artifacts")).toEqual({ kind: "artifacts" });
      expect(parseChatPanelTabParam("TASKS")).toEqual({ kind: "agent-tasks" });
      expect(parseChatPanelTabParam("agent-tasks")).toEqual({ kind: "agent-tasks" });
      expect(parseChatPanelTabParam("Properties")).toEqual({ kind: "properties" });
      expect(parseChatPanelTabParam("files")).toEqual({ kind: "files-browser" });
    });

    it("serializes coordinator agent-tasks task drill-down and standalone task tabs consistently", () => {
      expect(serializeChatPanelTabParam({ kind: "agent-tasks", taskRef: "PAP-123" })).toBe("task:PAP-123");
      expect(serializeChatPanelTabParam({ kind: "task", taskRef: "PAP-123" })).toBe("task:PAP-123");
      expect(parseChatPanelTabParam("task:PAP-123")).toEqual({ kind: "task", taskRef: "PAP-123" });
    });

    it("round-trips document tabs including owner issue and revision qualifiers", () => {
      const simple: TaskSidePanelTabPayload = { kind: "issue-document", documentKey: "bugbot-report" };
      expect(serializeChatPanelTabParam(simple)).toBe("document:bugbot-report");
      expect(parseChatPanelTabParam("document:bugbot-report")).toEqual(simple);

      const withOwner: TaskSidePanelTabPayload = {
        kind: "issue-document",
        documentKey: "viral-you-could-do",
        documentIssueId: "PAP-42",
      };
      expect(serializeChatPanelTabParam(withOwner)).toBe("document:@PAP-42:viral-you-could-do");
      expect(parseChatPanelTabParam("document:@PAP-42:viral-you-could-do")).toEqual(withOwner);
      expect(parseChatPanelTabParam("document:PAP-42:viral-you-could-do")).toEqual(withOwner);

      const revId = "11111111-1111-4111-8111-111111111111";
      const withRevId: TaskSidePanelTabPayload = {
        kind: "issue-document",
        documentKey: "plan",
        revisionId: revId,
      };
      expect(serializeChatPanelTabParam(withRevId)).toBe(`document:plan:${revId}`);
      expect(parseChatPanelTabParam(`document:plan:${revId}`)).toEqual(withRevId);

      const withRevNum: TaskSidePanelTabPayload = {
        kind: "issue-document",
        documentKey: "plan",
        documentIssueId: "22222222-2222-4222-8222-222222222222",
        revisionNumber: 3,
      };
      expect(serializeChatPanelTabParam(withRevNum)).toBe(
        "document:@22222222-2222-4222-8222-222222222222:plan:rev-3",
      );
      expect(
        parseChatPanelTabParam("document:@22222222-2222-4222-8222-222222222222:plan:rev-3"),
      ).toEqual(withRevNum);
      expect(
        parseChatPanelTabParam("document:22222222-2222-4222-8222-222222222222:plan:rev-3"),
      ).toEqual(withRevNum);

      // Identifier-shaped local document keys with both revision forms must not be misparsed as an issue owner
      const identifierKeyRevNum: TaskSidePanelTabPayload = {
        kind: "issue-document",
        documentKey: "report-123",
        revisionNumber: 3,
      };
      expect(serializeChatPanelTabParam(identifierKeyRevNum)).toBe("document:report-123:rev-3");
      expect(parseChatPanelTabParam("document:report-123:rev-3")).toEqual(identifierKeyRevNum);

      const identifierKeyRevId: TaskSidePanelTabPayload = {
        kind: "issue-document",
        documentKey: "report-123",
        revisionId: revId,
      };
      expect(serializeChatPanelTabParam(identifierKeyRevId)).toBe(`document:report-123:${revId}`);
      expect(parseChatPanelTabParam(`document:report-123:${revId}`)).toEqual(identifierKeyRevId);

      const identifierKeyWithOwner: TaskSidePanelTabPayload = {
        kind: "issue-document",
        documentKey: "report-123",
        documentIssueId: "PAP-42",
        revisionNumber: 3,
      };
      expect(serializeChatPanelTabParam(identifierKeyWithOwner)).toBe("document:@PAP-42:report-123:rev-3");
      expect(parseChatPanelTabParam("document:@PAP-42:report-123:rev-3")).toEqual(identifierKeyWithOwner);
    });

    it("round-trips attachment, record, skill, browser, and plugin-panel tabs", () => {
      const browserId = "33333333-3333-4333-8333-333333333333";
      expect(serializeChatPanelTabParam({ kind: "attachment", attachmentId: "att-1" })).toBe("attachment:att-1");
      expect(parseChatPanelTabParam("attachment:att-1")).toEqual({ kind: "attachment", attachmentId: "att-1" });

      expect(serializeChatPanelTabParam({ kind: "record", recordId: "rec-1" })).toBe("record:rec-1");
      expect(parseChatPanelTabParam("record:rec-1")).toEqual({ kind: "record", recordId: "rec-1" });

      expect(serializeChatPanelTabParam({ kind: "skill", skillId: "skill-1" })).toBe("skill:skill-1");
      expect(parseChatPanelTabParam("skill:skill-1")).toEqual({ kind: "skill", skillId: "skill-1" });

      expect(serializeChatPanelTabParam({ kind: "browser", browserId })).toBe(`browser:${browserId}`);
      expect(parseChatPanelTabParam(`browser:${browserId}`)).toEqual({ kind: "browser", browserId });

      const pluginPayload: TaskSidePanelTabPayload = {
        kind: "plugin-panel",
        pluginKey: "acme.plugin",
        slotId: "inspector",
        entityId: "agent-1",
      };
      expect(serializeChatPanelTabParam(pluginPayload)).toBe("plugin:acme.plugin:inspector:agent-1");
      expect(parseChatPanelTabParam("plugin:acme.plugin:inspector:agent-1")).toEqual(pluginPayload);
    });

    it("returns null when serializing file viewer tabs managed by FileViewerContext", () => {
      expect(
        serializeChatPanelTabParam({
          kind: "files-browser",
          query: null,
          folderPath: null,
          projectId: null,
          workspaceId: null,
        }),
      ).toBeNull();
      expect(
        serializeChatPanelTabParam({
          kind: "workspace-file",
          path: "README.md",
          workspace: "auto",
          projectId: null,
          workspaceId: null,
          line: null,
          column: null,
        }),
      ).toBeNull();
    });

    it("returns null for empty, unknown, or malformed tab values", () => {
      for (const bad of [
        null,
        undefined,
        "",
        "   ",
        "unknown",
        "document:",
        "task:",
        "attachment:",
        "record:",
        "skill:",
        "browser:not-a-uuid",
        "plugin:only:two",
        "plugin::slot:entity",
        "foo:bar",
      ]) {
        expect(parseChatPanelTabParam(bad)).toBeNull();
      }
    });
  });

  describe("search & hash helpers", () => {
    it("reads and writes ?tab= while preserving unrelated query parameters", () => {
      expect(readChatPanelTabFromSearch("?chat=agent-1&tab=artifacts")).toEqual({ kind: "artifacts" });
      expect(writeChatPanelTabToSearch("?chat=agent-1", "artifacts")).toBe("?chat=agent-1&tab=artifacts");
      expect(writeChatPanelTabToSearch("?chat=agent-1&tab=artifacts", null)).toBe("?chat=agent-1");
      expect(writeChatPanelTabToSearch("?tab=artifacts", null)).toBe("");
    });

    it("clears file viewer query params when requested", () => {
      expect(
        writeChatPanelTabToSearch("?chat=agent-1&file=src/app.ts&line=12&browse=1&q=foo", "artifacts", {
          clearFileViewerParams: true,
        }),
      ).toBe("?chat=agent-1&tab=artifacts");
    });

    it("includes the owning chatAgentId in ?chat= for project chat tab links", () => {
      expect(
        writeChatPanelTabToSearch("", "document:bugbot-report", {
          chatAgentId: "agent-mayer",
        }),
      ).toBe("?tab=document%3Abugbot-report&chat=agent-mayer");
      expect(
        writeChatPanelTabToSearch("?chat=other-agent", "artifacts", {
          chatAgentId: "agent-mayer",
        }),
      ).toBe("?chat=agent-mayer&tab=artifacts");
      expect(
        writeChatPanelTabToSearch("?tab=artifacts", null, {
          chatAgentId: "agent-mayer",
        }),
      ).toBe("");
    });

    it("clears mismatched document hashes and preserves matching or non-document hashes", () => {
      expect(resolveHashForChatPanelTab("#document-bugbot-report", { kind: "artifacts" })).toBe("");
      expect(
        resolveHashForChatPanelTab("#document-bugbot-report&thread=t1", {
          kind: "issue-document",
          documentKey: "bugbot-report",
        }),
      ).toBe("#document-bugbot-report&thread=t1");
      expect(
        resolveHashForChatPanelTab("#document-other", {
          kind: "issue-document",
          documentKey: "bugbot-report",
        }),
      ).toBe("");
      expect(
        resolveHashForChatPanelTab(
          "#document-bugbot-report&documentIssue=chat-issue-1&thread=t1",
          { kind: "issue-document", documentKey: "bugbot-report" },
          "chat-issue-1",
        ),
      ).toBe("#document-bugbot-report&documentIssue=chat-issue-1&thread=t1");
      expect(
        resolveHashForChatPanelTab(
          "#document-bugbot-report&documentIssue=other-issue-2&thread=t1",
          { kind: "issue-document", documentKey: "bugbot-report" },
          "chat-issue-1",
        ),
      ).toBe("");
      expect(resolveHashForChatPanelTab("#comment-123", { kind: "artifacts" })).toBe("#comment-123");
    });
  });

  describe("hydrateChatPanelTab", () => {
    it("hydrates task tab into agent-tasks drill-down in coordinator chat and standalone task tab otherwise", () => {
      const coord = hydrateChatPanelTab(
        { kind: "task", taskRef: "PAP-99" },
        { conversationAgentId: "agent-1", coordinatorChat: true, fileTabsEnabled: false, subtasksAvailable: false },
      );
      expect(coord?.id).toBe("agent-tasks");
      expect(coord?.payload).toEqual({ kind: "agent-tasks", taskRef: "PAP-99", taskTitle: null });

      const standard = hydrateChatPanelTab(
        { kind: "task", taskRef: "PAP-99" },
        { conversationAgentId: "agent-1", coordinatorChat: false, fileTabsEnabled: false, subtasksAvailable: false },
      );
      expect(standard?.id).toBe("task:PAP-99");
      expect(standard?.payload).toEqual({ kind: "task", taskRef: "PAP-99" });
    });

    it("returns null when a tab is unavailable in the current context", () => {
      expect(
        hydrateChatPanelTab(
          { kind: "agent-tasks" },
          { conversationAgentId: null, coordinatorChat: false, fileTabsEnabled: false, subtasksAvailable: false },
        ),
      ).toBeNull();
      expect(
        hydrateChatPanelTab(
          { kind: "files-browser" },
          { conversationAgentId: "agent-1", coordinatorChat: false, fileTabsEnabled: false, subtasksAvailable: false },
        ),
      ).toBeNull();
      expect(
        hydrateChatPanelTab(
          { kind: "subtasks" },
          { conversationAgentId: "agent-1", coordinatorChat: false, fileTabsEnabled: false, subtasksAvailable: false },
        ),
      ).toBeNull();
    });
  });
});
