import type { AttentionFeed, AttentionItem, AttentionReceipt } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_INBOX_FILTER,
  applyInboxFilter,
  buildInboxThreads,
  countThreads,
  inboxTabFromPath,
  inboxTabPath,
  laterOptions,
  runningThreads,
  shortAge,
  threadsInTab,
} from "./inbox-threads";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function item(id: string, overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id,
    companyId: "c1",
    sourceKind: "issue_thread_interaction",
    subject: { kind: "interaction", id: `${id}-s`, companyId: "c1", title: `Ask ${id}`, identifier: null, status: "pending", href: null },
    whyNow: `Why ${id}`,
    severity: "medium",
    activityAt: ago(5),
    relatedIssue: { kind: "issue", id: "issue-1", companyId: "c1", title: "Task one", identifier: "PAP-1", status: "in_progress", href: "/PAP/issues/PAP-1" },
    requester: { kind: "agent", id: "a1", name: "Titan" },
    inlineResolvable: false,
    closeModes: ["archive", "snooze"],
    dismissal: null,
    snoozedUntil: null,
    obligationKey: null,
    obligationLeadId: null,
    detail: null,
    ...overrides,
  } as AttentionItem;
}

function feed(items: AttentionItem[], receipts: AttentionReceipt[] = []): AttentionFeed {
  return { items, receipts } as unknown as AttentionFeed;
}

const gmail = item("mail", {
  sourceKind: "external_item",
  subject: { kind: "external", id: "ext-1", companyId: "c1", title: "Board agenda", identifier: "Gmail", status: "open", href: "https://mail.example/1" },
  requester: null,
  severity: "high",
  activityAt: ago(24),
  relatedIssue: null,
  detail: { kind: "external", source: "gmail", account: "me@x.com", from: "Dana Whitfield <dana@x.com>", snippet: "Does 2:30 work?", url: "https://mail.example/1", actions: ["reply", "archive"], images: [] },
});

describe("buildInboxThreads", () => {
  it("puts every kind of card in Needs you, urgent first, then newest", () => {
    const threads = buildInboxThreads({
      mine: feed([
        item("low", { severity: "low", activityAt: ago(1) }),
        item("urgent-old", { severity: "critical", activityAt: ago(30) }),
        item("urgent-new", { severity: "critical", activityAt: ago(2) }),
        item("failed", { sourceKind: "failed_run", severity: "high" }),
        gmail,
      ]),
    });
    const needs = threadsInTab(threads, "needs");
    expect(needs.map((thread) => thread.item?.id)).toEqual(["urgent-new", "urgent-old", "failed", "mail", "low"]);
    expect(needs.find((thread) => thread.item?.id === "failed")).toMatchObject({ tag: "Failed", tone: "bad", source: "agent", ctx: "PAP-1" });
  });

  it("reads an outside item as its sender and source, opening in that app", () => {
    const [thread] = buildInboxThreads({ mine: feed([gmail]) });
    expect(thread).toMatchObject({
      source: "gmail",
      who: "Dana Whitfield",
      title: "Board agenda",
      preview: "Does 2:30 work?",
      ctx: null,
      private: false,
      openHref: "https://mail.example/1",
      openLabel: "Open in Gmail",
    });
  });

  it("files snoozed cards under Later, archived under Hidden, receipts under Closed", () => {
    const snoozed = item("snoozed", { snoozedUntil: ago(-60), dismissal: { kind: "snooze", dismissedAt: ago(1), snoozedUntil: ago(-60), isActive: true } });
    const archived = item("archived", { dismissal: { kind: "dismiss", dismissedAt: ago(1), snoozedUntil: null, isActive: true } });
    const receipt = { id: "r1", outcome: "approved", title: "Kill zombie workers", reason: null, actorUserId: "u1", issue: null, href: null, createdAt: ago(60) } as unknown as AttentionReceipt;
    const threads = buildInboxThreads({ mine: feed([item("a")], [receipt]), archived: feed([snoozed, archived]), receiptActor: () => "You" });
    expect(countThreads(threads)).toEqual({ needs: 1, progress: 0, later: 1, closed: 1, hidden: 1 });
    expect(threadsInTab(threads, "closed")[0]).toMatchObject({ who: "You", tag: "Approved", title: "Kill zombie workers" });
  });

  it("folds an obligation's evidence into its lead", () => {
    const lead = item("lead", { obligationKey: "blocked:1", obligationLeadId: "lead" });
    const evidence = item("evidence", { obligationKey: "blocked:1", obligationLeadId: "lead" });
    expect(threadsInTab(buildInboxThreads({ mine: feed([lead, evidence]) }), "needs").map((thread) => thread.item?.id)).toEqual(["lead"]);
  });
});

describe("runningThreads", () => {
  it("lists my tasks that run or are in progress, with the run's live line", () => {
    const threads = runningThreads(
      [
        { id: "t1", identifier: "PAP-1", title: "Chart", status: "todo", priority: "high", updatedAt: ago(5), href: "/PAP/issues/PAP-1" },
        { id: "t2", identifier: "PAP-2", title: "Docs", status: "in_progress", priority: null, updatedAt: ago(9), href: "/PAP/issues/PAP-2" },
        { id: "t3", identifier: "PAP-3", title: "Idle", status: "todo", priority: null, updatedAt: ago(9), href: "/PAP/issues/PAP-3" },
      ],
      [{ issueId: "t1", agentName: "Codex", status: "running", startedAt: ago(3), createdAt: ago(3), currentStatusMessage: "Editing chart.tsx" }],
    );
    expect(threads.map((thread) => [thread.title, thread.who, thread.preview, thread.live])).toEqual([
      ["Chart", "Codex", "Editing chart.tsx", true],
      ["Docs", "Agent", "In progress", false],
    ]);
  });
});

describe("filters, paths and times", () => {
  it("filters by source and priority, and sorts by sent", () => {
    const threads = threadsInTab(buildInboxThreads({ mine: feed([item("a", { severity: "critical", activityAt: ago(50) }), gmail]) }), "needs");
    expect(applyInboxFilter(threads, { ...DEFAULT_INBOX_FILTER, from: ["email"] }, NOW).map((thread) => thread.source)).toEqual(["gmail"]);
    expect(applyInboxFilter(threads, { ...DEFAULT_INBOX_FILTER, priority: [3] }, NOW)).toHaveLength(1);
    expect(applyInboxFilter(threads, { ...DEFAULT_INBOX_FILTER, sort: "Sent" }, NOW)[0]?.source).toBe("gmail");
  });

  it("maps tabs to URLs and back", () => {
    expect(inboxTabFromPath("mine")).toBe("needs");
    expect(inboxTabFromPath("recent")).toBe("needs");
    expect(inboxTabFromPath("hidden")).toBe("hidden");
    expect(inboxTabPath("later")).toBe("progress");
  });

  it("shows compact ages and the four Later times", () => {
    expect(shortAge(ago(0.2), NOW)).toBe("now");
    expect(shortAge(ago(12), NOW)).toBe("12m");
    expect(shortAge(ago(180), NOW)).toBe("3h");
    const options = laterOptions(new Date("2026-12-01T10:00:00"));
    expect(options.map((option) => option.label)).toEqual(["In 1 hour", "This evening at 6", "Tomorrow at 9:00 AM", "Next Monday at 9:00 AM"]);
    expect(new Date(options[3]!.until).getDay()).toBe(1);
  });
});
