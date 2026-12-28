// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageReplyLine } from "./MessageThreadControls";
import { FromTaskLine, ReportedTaskRows, StartedTaskRows } from "./TaskLinkRows";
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
