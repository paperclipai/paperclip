// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { ChatShareItem, ReceivedChatShare } from "@paperclipai/shared";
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

function item(type: ChatShareItem["type"], position: number, snapshot: Partial<ChatShareItem["snapshot"]> = {}): ChatShareItem {
  return {
    id: `item-${position}`,
    type,
    sourceId: `source-${position}`,
    position,
    snapshot: {
      authorType: "user", authorUserId: "user-1", authorAgentId: null, body: null, title: null, detail: null,
      createdAt: "2026-12-01T10:00:00.000Z", attachments: [], ...snapshot,
    },
  };
}

function share(id: string, overrides: Partial<ReceivedChatShare> = {}): ReceivedChatShare {
  return {
    id,
    companyId: "company-1",
    issueId: "issue-1",
    issueIdentifier: "PAP-42",
    issueTitle: "Quarterly budget",
    note: null,
    createdByUserId: "user-1",
    createdAt: "2026-12-01T12:00:00.000Z",
    items: [item("comment", 0, { body: "Approved up to **$2,000**." })],
    recipients: [{ type: "user", id: "me", readAt: null }],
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

  it("counts comments as messages and everything else as artifacts", () => {
    expect(describeChatShareItems([item("comment", 0)])).toBe("1 message");
    expect(describeChatShareItems([item("comment", 0), item("comment", 1), item("comment", 2), item("document", 3)]))
      .toBe("3 messages and 1 artifact");
    expect(describeChatShareItems([item("work_product", 0), item("attachment", 1)])).toBe("2 artifacts");
  });

  it("searches the note, the source task and what was shared", () => {
    const received = share("share-1", {
      note: "Worth a look before Friday",
      items: [item("comment", 0, { body: "Approved up to **$2,000**." }), item("document", 1, { title: "Launch plan", detail: "Markdown" })],
    });
    for (const query of ["friday", "pap-42", "quarterly", "$2,000", "launch plan", "markdown"]) {
      expect(matchesChatShareSearch(received, query), query).toBe(true);
    }
    expect(matchesChatShareSearch(received, "unrelated")).toBe(false);
  });
});
