// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { ReceivedChatShareSummary } from "@paperclipai/shared";
import {
  describeChatShareItems,
  getChatSharesForTab,
  getInboxWorkItemKey,
  getInboxWorkItems,
  groupInboxWorkItems,
  isChatShareUnread,
  matchesChatShareSearch,
} from "./inbox";
import { filterInboxWorkItems } from "./inbox-work-item-filters";
import { defaultIssueFilterState } from "./issue-filters";

function share(id: string, overrides: Partial<ReceivedChatShareSummary> = {}): ReceivedChatShareSummary {
  return {
    id,
    companyId: "company-1",
    issueId: "issue-1",
    issueIdentifier: "PAP-42",
    issueTitle: "Quarterly budget",
    note: null,
    createdByUserId: "user-1",
    createdAt: "2026-12-01T12:00:00.000Z",
    messageCount: 1,
    artifactCount: 0,
    readAt: null,
    ...overrides,
  };
}

describe("chat shares in the inbox", () => {
  it("maps a share to a work item keyed share:<id> and timed by when it was sent", () => {
    const received = share("share-1");
    const [workItem] = getInboxWorkItems({ issues: [], approvals: [], chatShares: [received] });
    expect(workItem).toEqual({ kind: "chat_share", timestamp: Date.parse("2026-12-01T12:00:00.000Z"), share: received });
    expect(getInboxWorkItemKey(workItem!)).toBe("share:share-1");
  });

  it("groups shares under Shared messages when grouping by type", () => {
    const items = getInboxWorkItems({ issues: [], approvals: [], chatShares: [share("share-1")] });
    expect(groupInboxWorkItems(items, "type")).toEqual([{ key: "chat_share", label: "Shared messages", items }]);
  });

  it("is unread until the server records a read", () => {
    expect(isChatShareUnread(share("a"))).toBe(true);
    expect(isChatShareUnread(share("b", { readAt: "2026-12-01T13:00:00.000Z" }))).toBe(false);
  });

  it("chooses the shares each tab shows", () => {
    const unread = share("unread");
    const read = share("read", { readAt: "2026-12-01T13:00:00.000Z" });
    const archived = share("archived");
    const all = [unread, read, archived];
    const dismissed = new Map([["share:archived", Date.parse("2026-12-02T00:00:00.000Z")]]);
    const ids = (tab: Parameters<typeof getChatSharesForTab>[1]) =>
      getChatSharesForTab(all, tab, dismissed).map((entry) => entry.id);
    expect(ids("mine")).toEqual(["unread", "read"]);
    expect(ids("unread")).toEqual(["unread", "archived"]);
    expect(ids("recent")).toEqual(["unread", "read", "archived"]);
    expect(ids("all")).toEqual(["unread", "read", "archived"]);
    expect(ids("blocked")).toEqual([]);
  });

  it("drops an archived share from the filtered rows and from task-only filters", () => {
    const rows = getInboxWorkItems({ issues: [], approvals: [], chatShares: [share("kept"), share("archived")] });
    const dismissed = new Map([["share:archived", Date.parse("2026-12-02T00:00:00.000Z")]]);
    const now = new Date("2026-12-03T00:00:00.000Z");
    expect(filterInboxWorkItems(rows, defaultIssueFilterState, dismissed, false, now).map(getInboxWorkItemKey))
      .toEqual(["share:kept"]);
    expect(filterInboxWorkItems(rows, { ...defaultIssueFilterState, statuses: ["todo"] }, new Map(), false, now)).toEqual([]);
  });

  it("describes a share by its message and artifact counts", () => {
    expect(describeChatShareItems({ messageCount: 1, artifactCount: 0 })).toBe("1 message");
    expect(describeChatShareItems({ messageCount: 3, artifactCount: 1 })).toBe("3 messages and 1 artifact");
    expect(describeChatShareItems({ messageCount: 0, artifactCount: 2 })).toBe("2 artifacts");
  });

  it("searches the note and the source task", () => {
    const received = share("share-1", { note: "Worth a look before Friday" });
    for (const query of ["friday", "pap-42", "quarterly"]) {
      expect(matchesChatShareSearch(received, query), query).toBe(true);
    }
    expect(matchesChatShareSearch(received, "unrelated")).toBe(false);
  });
});
