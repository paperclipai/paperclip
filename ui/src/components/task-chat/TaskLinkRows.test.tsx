// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageReplyLine } from "./MessageThreadControls";
import { MarkdownBody } from "@/components/MarkdownBody";
import { ThemeProvider } from "@/context/ThemeContext";
import { KnownTasksProvider } from "@/context/KnownTasksContext";
import { FromTaskLine, FromTaskLines, ReportedTaskRows, StartedTaskRows } from "./TaskLinkRows";
import type { TaskChatLinkedTask } from "./task-chat-model";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: null }),
  useOptionalCompany: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (id: string, extra: Partial<TaskChatLinkedTask> = {}): TaskChatLinkedTask => ({
  id, issueId: id, identifier: id, title: `Task ${id}`, status: "in_progress", ...extra,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function show(node: ReactNode) {
  act(() => root.render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider></MemoryRouter>));
}
const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];

it("draws started tasks under the reply, with dots only while one runs", () => {
  show(<StartedTaskRows tasks={[
    task("PAP-1", { group: "working", groupReason: "Running" }),
    task("PAP-2", { group: "working", groupReason: "Waits for PAP-1" }),
    task("PAP-3", { group: "waiting_on_you", groupReason: "Blocked" }),
  ]} />);
  const rows = all("task-link-row");
  expect(rows.map((row) => row.getAttribute("href"))).toEqual(["/issues/PAP-1", "/issues/PAP-2", "/issues/PAP-3"]);
  expect(rows.map((row) => !!row.querySelector('[aria-label="Running"]'))).toEqual([true, false, false]);
  expect(rows[2]?.textContent).toContain("Blocked");
  expect(all("message-connector").map((line) => line.dataset.direction)).toEqual(["up", "up", "up"]);
});

it("names existing tasks that got the message after the tasks it started", () => {
  show(<StartedTaskRows tasks={[task("PAP-1")]} messaged={[task("PAP-2", { status: "done" })]} />);
  expect(all("task-link-row").map((row) => row.textContent?.startsWith("Sent to"))).toEqual([false, true]);
  expect(all("message-connector")).toHaveLength(2);
});

it("leaves the line out when no reply owns the task", () => {
  show(<StartedTaskRows attached={false} tasks={[task("PAP-1")]} />);
  expect(all("message-connector")).toEqual([]);
});

it("draws a reported task above the reply and names the sender of a message", () => {
  show(<><ReportedTaskRows tasks={[task("PAP-1")]} /><FromTaskLine task={task("PAP-2")} /></>);
  expect(all("message-connector").map((line) => line.dataset.direction)).toEqual(["down"]);
  expect(all("from-task-line")[0]?.textContent).toContain("Task PAP-2");
  expect(all("from-task-line")[0]?.getAttribute("href")).toBe("/issues/PAP-2");
});

it("shows the quoted message on hover or focus", () => {
  show(<MessageReplyLine target={{ id: "m1", authorName: "Mayer", excerpt: "Friday", preview: "Friday works for the whole team." }} />);
  const line = all("task-chat-reply-line")[0]!;
  act(() => line.focus());
  expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("Friday works for the whole team.");
});

it.each([
  ["a reply", (tasks: TaskChatLinkedTask[]) => <ReportedTaskRows tasks={tasks} />, "3 tasks"],
  ["a live turn", (tasks: TaskChatLinkedTask[]) => <FromTaskLines tasks={tasks} />, "From3 tasks"],
])("counts several tasks above %s and lists them on click", (_name, render, label) => {
  show(render([task("PAP-1"), task("PAP-2"), task("PAP-3")]));
  const toggle = all("task-count-toggle")[0]!;
  expect(toggle.textContent).toBe(label);
  expect(all("task-link-row")).toEqual([]);
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(all("task-link-row").map((row) => row.getAttribute("href"))).toEqual(["/issues/PAP-1", "/issues/PAP-2", "/issues/PAP-3"]);
  act(() => toggle.click());
  expect(all("task-link-row")).toEqual([]);
});

it("gives a task link in the text its status icon without loading the task", () => {
  const text = "[Rewrite the hero](/PAP/issues/PAP-1) and [Something else](/PAP/issues/PAP-9)";
  show(<ThemeProvider><KnownTasksProvider tasks={[task("PAP-1", { status: "done" })]}><MarkdownBody linkIssueReferences>{text}</MarkdownBody></KnownTasksProvider></ThemeProvider>);
  const links = [...container.querySelectorAll('[data-mention-kind="issue"]')];
  expect(links.map((link) => !!link.querySelector("svg"))).toEqual([true, false]);
});
