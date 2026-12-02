import { describe, expect, it } from "vitest";
import type { IssueLockedStub, IssueRelationIssueSummary } from "@paperclipai/shared";
import { openHeldUpTasks } from "./UnblockAskNotice";

describe("openHeldUpTasks", () => {
  const created = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString() as unknown as Date;
  const task = (identifier: string, priority: string, status = "todo", day = Number(identifier.match(/\d+$/)?.[0] ?? 1)) =>
    ({ id: identifier, identifier, title: identifier, status, priority, createdAt: created(day) }) as IssueRelationIssueSummary;

  it("lists held-up tasks in the card's order: highest priority, then the oldest task", () => {
    const sorted = openHeldUpTasks([task("PAP-15", "medium"), task("PAP-7", "high"), task("PAP-16", "high"), task("PAP-10", "critical"), task("PAP-9", "low")]);
    expect(sorted.map((entry) => entry.identifier)).toEqual(["PAP-10", "PAP-7", "PAP-16", "PAP-15", "PAP-9"]);
  });

  it("orders equal priorities by creation date, as the card does, even when task numbers disagree", () => {
    // An import numbers tasks in bundle order but keeps their creation dates.
    const sorted = openHeldUpTasks([task("PAP-1", "high", "todo", 20), task("PAP-2", "high", "todo", 3), task("PAP-3", "high", "todo", 11)]);
    expect(sorted.map((entry) => entry.identifier)).toEqual(["PAP-2", "PAP-3", "PAP-1"]);
  });

  it("breaks a tie in priority and creation date by task ID, as the card does", () => {
    const tied = (id: string, identifier: string) => ({ ...task(identifier, "medium", "todo", 5), id });
    expect(openHeldUpTasks([tied("b", "PAP-1"), tied("a", "PAP-2")]).map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("leaves out finished tasks and private tasks the viewer cannot read", () => {
    const locked = { id: "secret", identifier: "PAP-20", locked: true } as IssueLockedStub;
    const listed = openHeldUpTasks([task("PAP-1", "medium"), task("PAP-2", "high", "done"), task("PAP-3", "low", "cancelled"), locked]);
    expect(listed.map((entry) => entry.identifier)).toEqual(["PAP-1"]);
  });

  it("leaves out hidden tasks, as the card's own count does", () => {
    const hidden = { ...task("PAP-4", "critical"), hidden: true } as IssueRelationIssueSummary;
    expect(openHeldUpTasks([task("PAP-1", "medium"), hidden]).map((entry) => entry.identifier)).toEqual(["PAP-1"]);
  });

  it("reads each task's sort keys once, even for hundreds of held-up tasks", () => {
    const size = 600;
    let reads = 0;
    // Counts reads of the sort keys and fails at once if sorting re-reads them per comparison.
    const counted = (n: number) => {
      const entry = { id: `task-${n}`, title: `Task ${n}`, status: n % 10 === 0 ? "done" : "todo" } as IssueRelationIssueSummary;
      const count = <T,>(value: T) => () => { reads += 1; if (reads > 2 * size) throw new Error(`sort keys read ${reads} times for ${size} tasks`); return value; };
      Object.defineProperty(entry, "priority", { get: count(["critical", "high", "medium", "low"][n % 4]) });
      Object.defineProperty(entry, "createdAt", { get: count(created(size - n)) });
      return entry;
    };
    const listed = openHeldUpTasks(Array.from({ length: size }, (_, n) => counted(n)));
    expect(listed).toHaveLength(size - size / 10);
    expect(reads).toBeLessThanOrEqual(2 * size);
    reads = 0;
    // The oldest open critical tasks: n = 596 (created on day 4), then n = 592 (day 8).
    expect(listed.slice(0, 2).map((entry) => entry.id)).toEqual(["task-596", "task-592"]);
  });
});
