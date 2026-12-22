import { describe, expect, it } from "vitest";
import type { Approval, HeartbeatRun, JoinRequest } from "@paperclipai/shared";
import { getInboxWorkItems } from "./inbox";
import { filterInboxWorkItems } from "./inbox-work-item-filters";
import { defaultIssueFilterState, type IssueFilterState } from "./issue-filters";

const now = new Date("2099-06-15T12:00:00Z");
const approval = (id: string, updatedAt = now): Approval => ({
  id, companyId: "company-1", type: "hire_agent", status: "pending", payload: { name: id },
  requestedByAgentId: "agent-1", requestedByUserId: null, decidedByUserId: null,
  decidedAt: null, decisionNote: null, createdAt: updatedAt, updatedAt,
});
const items = () => getInboxWorkItems({
  issues: [], approvals: [approval("decision")],
  failedRuns: [{ id: "failure", createdAt: now } as HeartbeatRun],
  joinRequests: [{ id: "join", createdAt: now, updatedAt: now } as JoinRequest],
});

describe("mixed inbox filters", () => {
  it.each<Partial<IssueFilterState>>([
    { statuses: ["todo"] }, { priorities: ["high"] }, { assignees: ["__me"] },
    { creators: ["agent:agent-1"] }, { labels: ["label-1"] }, { projects: ["project-1"] },
    { workspaces: ["workspace-1"] }, { externalObjectStatuses: ["none"] },
    { liveOnly: true }, { routineTasksOnly: true },
  ])("excludes non-task rows that cannot match %j", (patch) => {
    expect(filterInboxWorkItems(items(), { ...defaultIssueFilterState, ...patch }, new Map(), false, now)).toEqual([]);
  });

  it("applies the Updated window to approvals, failures, and join requests", () => {
    const rows = items();
    rows[0]!.timestamp = now.getTime() - 24 * 60 * 60 * 1000 - 1;
    rows[1]!.timestamp = now.getTime() - 24 * 60 * 60 * 1000;
    expect(filterInboxWorkItems(rows, { ...defaultIssueFilterState, updatedWithin: "24h" }, new Map(), false, now)).toEqual(rows.slice(1));
    expect(filterInboxWorkItems(rows, { ...defaultIssueFilterState, updatedWithin: "24h" }, new Map(), false,
      new Date(now.getTime() + 24 * 60 * 60 * 1000 + 1))).toEqual([]);
  });

  it("honors custom date bounds and keeps old undecided requests by default", () => {
    const rows = getInboxWorkItems({ issues: [], approvals: [approval("old", new Date(2000, 0, 1))] });
    expect(filterInboxWorkItems(rows, defaultIssueFilterState, new Map(), false, now)).toEqual(rows);
    const filters = { ...defaultIssueFilterState, updatedWithin: "custom" as const, updatedFrom: "2000-01-01", updatedTo: "2000-01-01" };
    expect(filterInboxWorkItems(rows, filters, new Map(), false, now)).toEqual(rows);
    rows[0]!.timestamp = new Date(2000, 0, 2).getTime();
    expect(filterInboxWorkItems(rows, filters, new Map(), false, now)).toEqual([]);
  });

  it("honors dismissals for working rows and resurfaces a changed source", () => {
    const rows = items();
    const dismissed = new Map(["approval:decision", "run:failure", "join:join"].map((key) => [key, now.getTime()]));
    expect(filterInboxWorkItems(rows, defaultIssueFilterState, dismissed, false, now)).toEqual([]);
    const changedRows = getInboxWorkItems({ issues: [], approvals: [approval("decision", new Date(now.getTime() + 1))] });
    expect(filterInboxWorkItems(changedRows, defaultIssueFilterState, dismissed, false, now)).toEqual(changedRows);
    const historyRows = getInboxWorkItems({ issues: [], approvals: [{ ...approval("decision"), status: "approved" }] });
    expect(filterInboxWorkItems(historyRows, defaultIssueFilterState, dismissed, true, now)).toEqual(historyRows);
  });

  it("keeps explicit approval history subject to date and task filters", () => {
    const rows = getInboxWorkItems({ issues: [], approvals: [{ ...approval("resolved", new Date(2000, 0, 1)), status: "approved" }] });
    expect(filterInboxWorkItems(rows, { ...defaultIssueFilterState, updatedWithin: "24h" }, new Map(), true, now)).toEqual([]);
    expect(filterInboxWorkItems(rows, { ...defaultIssueFilterState, projects: ["project-1"] }, new Map(), true, now)).toEqual([]);
  });

  it("checks each dismissal once in a large collection", () => {
    let lookups = 0;
    class CountedDismissals extends Map<string, number> {
      override get(key: string) {
        if (++lookups > 1000) throw new Error("Repeated dismissal scans");
        return super.get(key);
      }
    }
    const rows = getInboxWorkItems({ issues: [], approvals: Array.from({ length: 1000 }, (_, i) => approval(`decision-${i}`)) });
    expect(filterInboxWorkItems(rows, defaultIssueFilterState, new CountedDismissals(), false, now)).toHaveLength(1000);
    expect(lookups).toBe(1000);
  });
});
