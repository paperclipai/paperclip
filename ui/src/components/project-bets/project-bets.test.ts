import { describe, expect, it } from "vitest";
import type { AttentionItem, Project } from "@paperclipai/shared";
import {
  attentionCountsByProject,
  buildProjectActivity,
  filterProjectBetRows,
  formatTargetDate,
  groupProjectBetRows,
  isOverBudget,
  issueProgress,
  projectBetState,
  projectCycle,
  sortProjectBetRows,
  type ProjectBetRow,
} from "./project-bets";

const NOW = new Date(2026, 11, 1, 12);

function project(overrides: Partial<Project>): Project {
  return {
    id: overrides.id ?? overrides.name ?? "p",
    name: "Project",
    status: "in_progress",
    targetDate: null,
    pauseReason: null,
    pausedAt: null,
    archivedAt: null,
    updatedAt: new Date(2026, 10, 1),
    goals: [],
    ...overrides,
  } as Project;
}

function row(p: Project, extra: Partial<ProjectBetRow> = {}): ProjectBetRow {
  const waitingCount = extra.waitingCount ?? 0;
  return {
    project: p,
    state: projectBetState(p, { waitingCount, overBudget: false }),
    cycle: projectCycle(p.targetDate, NOW),
    leadName: null,
    spentCents: null,
    budgetCents: null,
    waitingCount,
    taskCount: 0,
    ...extra,
  };
}

describe("projectBetState", () => {
  it("puts a waiting decision ahead of running work, in amber", () => {
    expect(projectBetState(project({}), { waitingCount: 2, overBudget: false })).toMatchObject({ tone: "held", label: "Waiting on you" });
    expect(projectBetState(project({}), { waitingCount: 0, overBudget: false })).toMatchObject({ tone: "live", label: "In progress" });
  });

  it("marks budget trouble red and finished work as finished", () => {
    expect(projectBetState(project({ pauseReason: "budget" }), { waitingCount: 0, overBudget: false }).tone).toBe("failed");
    expect(projectBetState(project({}), { waitingCount: 0, overBudget: true }).label).toBe("Over budget");
    expect(projectBetState(project({ status: "completed" }), { waitingCount: 1, overBudget: false })).toMatchObject({ tone: "done", finished: true });
  });
});

describe("projectCycle", () => {
  it("uses the month of the target date without time-zone drift", () => {
    expect(projectCycle("2026-12-01", NOW)).toMatchObject({ key: "2026-12", label: "December 2026", relation: "this month" });
    expect(projectCycle("2026-11-30T00:00:00.000Z", NOW)).toMatchObject({ key: "2026-11", relation: "last month" });
    expect(projectCycle("2027-01-15", NOW).relation).toBe("next month");
    expect(projectCycle(null, NOW)).toMatchObject({ key: "none", label: "No target date" });
    expect(formatTargetDate("2026-12-01")).toBe("Dec 1, 2026");
  });
});

describe("sorting, grouping and filtering", () => {
  const dec = row(project({ id: "dec", name: "Dec", targetDate: "2026-12-20" }));
  const jan = row(project({ id: "jan", name: "Jan", targetDate: "2027-01-05" }));
  const none = row(project({ id: "none", name: "Aaa" }));
  const done = row(project({ id: "done", name: "Done", status: "completed", targetDate: "2026-11-02" }));

  it("sorts by cycle soonest first and keeps projects without a target date last", () => {
    expect(sortProjectBetRows([none, jan, dec], "cycle", "asc").map((r) => r.project.id)).toEqual(["dec", "jan", "none"]);
    expect(sortProjectBetRows([none, jan, dec], "cycle", "desc").map((r) => r.project.id)).toEqual(["jan", "dec", "none"]);
  });

  it("groups by cycle in month order", () => {
    const groups = groupProjectBetRows([none, jan, dec, done], "cycle");
    expect(groups.map((g) => g.label)).toEqual(["November 2026", "December 2026", "January 2027", "No target date"]);
    expect(groups[1]?.note).toBe("this month");
  });

  it("splits active from finished", () => {
    expect(filterProjectBetRows([dec, done], "active").map((r) => r.project.id)).toEqual(["dec"]);
    expect(filterProjectBetRows([dec, done], "finished").map((r) => r.project.id)).toEqual(["done"]);
  });

  it("knows when spend passes the budget", () => {
    expect(isOverBudget(1200, 1000)).toBe(true);
    expect(isOverBudget(null, 1000)).toBe(false);
    expect(isOverBudget(1200, null)).toBe(false);
  });
});

describe("attention and activity", () => {
  const items = [
    { id: "a", project: { id: "p1" }, obligationLeadId: null },
    { id: "b", project: { id: "p1" }, obligationLeadId: "a" },
    { id: "c", project: { id: "p2" }, obligationLeadId: "c" },
  ] as unknown as AttentionItem[];

  it("counts each obligation once per project", () => {
    const counts = attentionCountsByProject(items);
    expect(counts.get("p1")).toBe(1);
    expect(counts.get("p2")).toBe(1);
  });

  it("leaves cancelled tasks out of progress", () => {
    expect(issueProgress([{ status: "done" }, { status: "todo" }, { status: "cancelled" }])).toEqual({ done: 1, total: 2 });
  });

  it("builds one feed, newest first", () => {
    const feed = buildProjectActivity({
      issues: [{ id: "i1", identifier: "PAP-1", title: "Ship it", createdAt: new Date(2026, 10, 1), startedAt: null, completedAt: new Date(2026, 10, 3), cancelledAt: null }],
      events: [],
      attention: [{ id: "q", subject: { title: "Approve the plan", href: "/x" }, whyNow: "", activityAt: new Date(2026, 10, 4).toISOString() } as unknown as AttentionItem],
      describeEvent: () => "",
      issueHref: () => "/issues/PAP-1",
    });
    expect(feed.map((entry) => entry.text)).toEqual(["Asked you: Approve the plan", "Finished PAP-1 Ship it", "Created PAP-1 Ship it"]);
    expect(feed[0]?.tone).toBe("held");
  });
});
