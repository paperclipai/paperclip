import { expect, it } from "vitest";
import { openSubtasks } from "./open-subtasks";

const parent = { companyId: "company", id: "parent" };
const child = { companyId: "company", parentId: "parent", status: "in_review" as const };

it("surfaces an unvisited review behind 19 completed siblings without reordering history", () => {
  const rows = [...Array.from({ length: 19 }, () => ({ ...child, status: "done" as const })), child];
  expect(openSubtasks(parent, rows)).toEqual([child]);
  expect(rows.at(-1)).toBe(child);
});

it("keeps review and blocked work visible ahead of other unfinished work", () => {
  const statuses = ["todo", "cancelled", "in_progress", "backlog", "in_review", "blocked", "done"] as const;
  const rows = statuses.map(status => ({ ...child, status }));
  expect(openSubtasks(parent, rows).map(row => row.status)).toEqual([
    "in_review", "blocked", "todo", "in_progress", "backlog",
  ]);
});

it("excludes other scopes, grandchildren, hidden, archived and chat tasks", () => {
  expect(openSubtasks(parent, [
    { ...child, companyId: "other" }, { ...child, parentId: "child" },
    { ...child, hiddenAt: new Date() }, { ...child, isArchivedForMe: true },
    { ...child, conversationAgentId: "agent" }, { ...child, archivedAt: new Date() },
  ])).toEqual([]);
});

it("classifies each of 5,000 direct children once", () => {
  const size = 5_000;
  let reads = 0;
  const rows = Array.from({ length: size }, (_, i) => ({
    ...child,
    get status() {
      if (++reads > size) throw new Error("Repeated status scan");
      return i % 2 ? "in_review" as const : "done" as const;
    },
  }));
  expect(openSubtasks(parent, rows)).toHaveLength(size / 2);
  expect(reads).toBe(size);
});

it("puts agent reviews and blockers ahead of a full page of ordinary work", () => {
  const work = { ...child, status: "in_progress" as const };
  const review = { ...work, displayStatus: "in_review" as const };
  const blocker = { ...work, displayStatus: "blocked" as const };
  const completed = { ...review, status: "done" as const };
  const ordinary = Array.from({ length: 10 }, () => ({ ...work }));
  expect(openSubtasks(parent, [...ordinary, blocker, completed, review]))
    .toEqual([review, blocker, ...ordinary]);
});
