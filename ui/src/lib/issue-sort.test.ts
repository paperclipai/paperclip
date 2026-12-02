import { describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { sortIssues } from "./issue-sort";

const issue = (id: string, updatedAt: string) => ({ id, updatedAt: new Date(updatedAt) }) as Issue;

describe("sortIssues", () => {
  it("sorts by an updated time from the context and reads it once per task", () => {
    const issues = [issue("a", "2026-11-01"), issue("b", "2026-11-02"), issue("c", "2026-11-03"), issue("d", "2026-11-04")];
    const shown: Record<string, string> = { a: "2026-11-10", b: "2026-11-02", c: "2026-11-03", d: "2026-11-04" };
    const context = vi.fn((task: Issue) => ({ updated: shown[task.id] }));
    expect(sortIssues(issues, { sortField: "updated", sortDir: "desc" }, context).map(task => task.id)).toEqual(["a", "d", "c", "b"]);
    expect(context).toHaveBeenCalledTimes(issues.length);
  });

  it("sorts projects ascending and breaks ties by displayed update time descending", () => {
    const issues = [
      issue("a-old", "2026-11-04"),
      issue("no-project", "2026-11-10"),
      issue("b-new", "2026-11-06"),
      issue("a-new", "2026-11-01"),
    ];
    const context = (task: Issue) => ({
      project: task.id.startsWith("a-") ? "A" : task.id.startsWith("b-") ? "B" : null,
      updated: task.id === "a-new" ? "2026-11-08" : undefined,
    });
    const primary = { sortField: "project", sortDir: "asc" } as const;

    expect(sortIssues(issues, {
      ...primary,
      thenBy: { sortField: "updated", sortDir: "desc" },
    }, context).map(task => task.id)).toEqual(["a-new", "a-old", "b-new", "no-project"]);
    expect(issues.map(task => task.id)).toEqual(["a-old", "no-project", "b-new", "a-new"]);
    expect(sortIssues(issues, primary, context).map(task => task.id)).toEqual(["a-old", "a-new", "b-new", "no-project"]);
  });

  it("falls back to the stored updatedAt without a context time", () => {
    const issues = [issue("old", "2026-11-01"), issue("new", "2026-11-05")];
    expect(sortIssues(issues, { sortField: "updated", sortDir: "desc" }).map(task => task.id)).toEqual(["new", "old"]);
  });
});
