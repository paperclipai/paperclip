// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskList, type TaskListItem } from "./TaskList";

const rendered = vi.hoisted(() => [] as string[]);
vi.mock("./IssueRow", async () => {
  const { useTaskListColumns } = await import("./TaskListColumns");
  return {
    IssueRow: ({ issue, leadingControl, archiveAction }: { issue: Issue; leadingControl?: React.ReactNode; archiveAction?: { onClick: () => void } }) => {
      useTaskListColumns();
      rendered.push(issue.id);
      return <div data-row={issue.id}>{leadingControl}<button data-archive={issue.id} onClick={archiveAction?.onClick} />{issue.title}</div>;
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = (id: string, parentId: string | null = null) => ({
  id, identifier: id.toUpperCase(), title: `Task ${id}`, companyId: "c", parentId, status: "done",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", isArchivedForMe: false,
}) as unknown as Issue;
const records = [base("a"), base("a1", "a"), base("b"), base("b1", "b")];
const wrap = (issues: Issue[]): TaskListItem[] => issues.map(issue => ({ issue: { ...issue } }));

describe("TaskList row rendering", () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => { rendered.length = 0; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("renders no row again when the page re-renders with unchanged tasks", () => {
    act(() => root.render(<TaskList items={wrap(records)} />));
    expect(new Set(rendered)).toEqual(new Set(["a", "a1", "b", "b1"]));
    rendered.length = 0;
    act(() => root.render(<TaskList items={wrap(records)} />));
    expect(rendered).toEqual([]);
  });

  it("renders none of 1,000 mounted rows again when the page re-renders", () => {
    const large = Array.from({ length: 1000 }, (_, index) => base(`t${index}`, index % 4 ? `t${index - (index % 4)}` : null));
    act(() => root.render(<TaskList items={wrap(large)} />));
    const showMore = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Show more tasks");
    for (let clicks = 0; clicks < large.length && showMore(); clicks++) act(() => showMore()!.click());
    expect(host.querySelectorAll("[data-row]")).toHaveLength(1000);
    rendered.length = 0;
    act(() => root.render(<TaskList items={wrap(large)} />));
    expect(rendered).toEqual([]);
  });

  it("renders only the task whose data changed", () => {
    act(() => root.render(<TaskList items={wrap(records)} />));
    rendered.length = 0;
    act(() => root.render(<TaskList items={wrap(records.map(issue => issue.id === "b1" ? { ...issue, title: "Renamed" } : issue))} />));
    expect(rendered).toEqual(["b1"]);
    expect(host.textContent).toContain("Renamed");
  });

  it("runs the current handlers from rows that did not render again", () => {
    const first = vi.fn();
    const second = vi.fn();
    const list = (archive: (id: string) => void) => <TaskList items={wrap(records)} getArchiveAction={issue => ({ archived: false, onClick: () => archive(issue.id) })} />;
    act(() => root.render(list(first)));
    act(() => root.render(list(second)));
    act(() => host.querySelector<HTMLButtonElement>('[data-archive="b"]')!.click());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("b");
    const collapse = (id: string) => act(() => host.querySelector<HTMLButtonElement>(`[aria-label="Collapse Task ${id}"]`)!.click());
    collapse("a");
    collapse("b");
    expect([...host.querySelectorAll<HTMLElement>("[data-row]")].map(row => row.dataset.row).sort()).toEqual(["a", "b"]);
  });
});
