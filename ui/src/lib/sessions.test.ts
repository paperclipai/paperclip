import { describe, expect, it } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import {
  countSessions,
  filterSessions,
  formatSessionAge,
  groupSessionsByDay,
  isSessionIssue,
  parseSessionFilter,
  pickDefaultSessionAgent,
  sessionDayLabel,
  sessionFlagKey,
  sessionStatusFilterFor,
} from "./sessions";

const now = new Date(2026, 11, 1, 15, 0, 0);

function issue(id: string, overrides: Partial<Issue> = {}): Issue {
  return {
    id,
    companyId: "company-1",
    status: "todo",
    assigneeAgentId: "agent-a",
    conversationAgentId: null,
    hiddenAt: null,
    labelIds: [],
    updatedAt: now,
    lastActivityAt: null,
    ...overrides,
  } as Issue;
}

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return { id, name: id, title: null, status: "idle", ...overrides } as Agent;
}

describe("session status mapping", () => {
  it("folds blocked into needs review and keeps the other statuses one to one", () => {
    expect(sessionStatusFilterFor("in_review")).toBe("needs_review");
    expect(sessionStatusFilterFor("blocked")).toBe("needs_review");
    expect(sessionStatusFilterFor("backlog")).toBe("backlog");
    expect(sessionStatusFilterFor("in_progress")).toBe("in_progress");
    expect(sessionStatusFilterFor("cancelled")).toBe("cancelled");
  });

  it("parses unknown filters as all", () => {
    expect(parseSessionFilter("needs_review")).toBe("needs_review");
    expect(parseSessionFilter("nope")).toBe("all");
    expect(parseSessionFilter(null)).toBe("all");
  });
});

describe("session membership and filters", () => {
  it("only counts tasks with an agent as sessions", () => {
    expect(isSessionIssue(issue("a"))).toBe(true);
    expect(isSessionIssue(issue("b", { assigneeAgentId: null, conversationAgentId: "agent-b" }))).toBe(true);
    expect(isSessionIssue(issue("c", { assigneeAgentId: null }))).toBe(false);
    expect(isSessionIssue(issue("d", { hiddenAt: now }))).toBe(false);
  });

  it("filters by status bucket, flag, label and agent", () => {
    const sessions = [
      issue("a", { status: "todo", labelIds: ["l1"] }),
      issue("b", { status: "blocked", assigneeAgentId: "agent-b" }),
      issue("c", { status: "in_review" }),
      issue("d", { status: "done" }),
    ];
    const flagged = new Set([sessionFlagKey(sessions[3]!)]);
    expect(filterSessions(sessions, { filter: "needs_review" }, flagged).map((s) => s.id)).toEqual(["b", "c"]);
    expect(filterSessions(sessions, { filter: "flagged" }, flagged).map((s) => s.id)).toEqual(["d"]);
    expect(filterSessions(sessions, { filter: "all", labelId: "l1" }, flagged).map((s) => s.id)).toEqual(["a"]);
    expect(filterSessions(sessions, { filter: "all", agentId: "agent-b" }, flagged).map((s) => s.id)).toEqual(["b"]);
    expect(countSessions(sessions, flagged)).toMatchObject({ all: 4, todo: 1, needs_review: 2, done: 1, backlog: 0, flagged: 1 });
  });
});

describe("session time", () => {
  it("labels days like Craft", () => {
    expect(sessionDayLabel(new Date(2026, 11, 1, 9), now)).toBe("Today");
    expect(sessionDayLabel(new Date(2026, 10, 30, 23), now)).toBe("Yesterday");
    expect(sessionDayLabel(new Date(2026, 10, 29, 12), now)).toBe("Nov 29");
    expect(sessionDayLabel(new Date(2025, 10, 29, 12), now)).toBe("Nov 29, 2025");
  });

  it("groups newest first by day", () => {
    const groups = groupSessionsByDay([
      issue("old", { updatedAt: new Date(2026, 10, 29, 10) }),
      issue("new", { updatedAt: new Date(2026, 11, 1, 14) }),
      issue("newer", { updatedAt: new Date(2026, 10, 29, 9), lastActivityAt: new Date(2026, 11, 1, 14, 30) }),
    ], now);
    expect(groups.map((group) => [group.label, group.sessions.map((s) => s.id)])).toEqual([
      ["Today", ["newer", "new"]],
      ["Nov 29", ["old"]],
    ]);
  });

  it("formats compact ages", () => {
    expect(formatSessionAge(now, now)).toBe("0s");
    expect(formatSessionAge(new Date(now.getTime() - 5 * 60_000), now)).toBe("5m");
    expect(formatSessionAge(new Date(now.getTime() - 3 * 3_600_000), now)).toBe("3h");
    expect(formatSessionAge(new Date(now.getTime() - 2 * 86_400_000), now)).toBe("2d");
    expect(formatSessionAge(new Date(now.getTime() - 15 * 86_400_000), now)).toBe("2w");
  });
});

describe("default agent for a new session", () => {
  const agents = [agent("first"), agent("cos", { name: "Chief of Staff" }), agent("gone", { status: "terminated" })];

  it("prefers the agent of the latest session", () => {
    expect(pickDefaultSessionAgent(agents, [
      issue("a", { assigneeAgentId: "first", updatedAt: new Date(2026, 10, 1) }),
      issue("b", { assigneeAgentId: "cos", updatedAt: new Date(2026, 10, 2) }),
    ])?.id).toBe("cos");
  });

  it("skips agents that cannot work and falls back to the Chief of Staff", () => {
    expect(pickDefaultSessionAgent(agents, [issue("a", { assigneeAgentId: "gone" })])?.id).toBe("cos");
    expect(pickDefaultSessionAgent([agents[0]!], [])?.id).toBe("first");
    expect(pickDefaultSessionAgent([], [])).toBeNull();
  });
});
