// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { TaskPanelPeekContext, type TaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { IssueLinkQuicklook, IssueQuicklookCard } from "./IssueLinkQuicklook";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, container: HTMLDivElement, client: QueryClient;
const open = vi.fn();
const peek: TaskPanelPeek = { open, isOpen: () => false, currentTaskRefs: ["current-id", "ACM-1"] };

async function render(value: TaskPanelPeek | null) {
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><TaskPanelPeekContext.Provider value={value}>
      <IssueLinkQuicklook issuePathId="ACM-2" to="/issues/ACM-2">other</IssueLinkQuicklook>
      <IssueLinkQuicklook issuePathId="ACM-1" to="/issues/ACM-1">current</IssueLinkQuicklook>
      <IssueLinkQuicklook issuePathId="ACM-1" to="/issues/ACM-1#interaction-1">current-decision</IssueLinkQuicklook>
      <IssueLinkQuicklook issuePathId="ACM-3" to="/issues/ACM-3#interaction-9">decision</IssueLinkQuicklook>
      <IssueLinkQuicklook issuePathId="ACM-4" to="/issues/ACM-4#comment-42">comment-link</IssueLinkQuicklook>
      <IssueLinkQuicklook issuePathId="ACM-5" to="/issues/ACM-5#document-spec&revision=v2">doc-revision</IssueLinkQuicklook>
    </TaskPanelPeekContext.Provider></QueryClientProvider></MemoryRouter>,
  ));
}
function click(text: string, init: MouseEventInit = {}) {
  const link = [...container.querySelectorAll("a")].find((element) => element.textContent === text)!;
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  act(() => { link.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  open.mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(api, "get").mockResolvedValue([]);
});
afterEach(async () => {
  await act(async () => root.unmount()); client.clear(); container.remove(); vi.restoreAllMocks();
});

it("opens a task link in the side panel on Alt-click instead of navigating", async () => {
  await render(peek);
  expect(click("other", { altKey: true }).defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith({ taskRef: "ACM-2", title: null });
});

it("leaves a plain click, a modified Alt-click and a link to the task on the page alone", async () => {
  await render(peek);
  click("other");
  click("other", { altKey: true, metaKey: true });
  click("current", { altKey: true });
  expect(open).not.toHaveBeenCalled();
});

it("opens fragment links to other tasks in the side panel with their hash when opensOnClick is true, while leaving current-task and modified clicks alone", async () => {
  await render({ ...peek, opensOnClick: true });
  expect(click("decision").defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith({ taskRef: "ACM-3", title: null, hash: "#interaction-9" });
  open.mockClear();

  expect(click("comment-link").defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith({ taskRef: "ACM-4", title: null, hash: "#comment-42" });
  open.mockClear();

  expect(click("doc-revision").defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith({ taskRef: "ACM-5", title: null, hash: "#document-spec&revision=v2" });
  open.mockClear();

  expect(click("decision", { metaKey: true }).defaultPrevented).toBe(false);
  click("current-decision");
  expect(open).not.toHaveBeenCalled();

  expect(click("other").defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledExactlyOnceWith({ taskRef: "ACM-2", title: null });
});

it("does nothing on Alt-click where no task side panel can take the task", async () => {
  await render(null);
  click("other", { altKey: true });
  expect(open).not.toHaveBeenCalled();
});

it("offers the side panel as the one button on the hover card, only when asked to", async () => {
  const issue = { id: "other-id", identifier: "ACM-2", title: "Other task", status: "todo", priority: "medium", updatedAt: new Date() };
  const onSelect = vi.fn();
  await act(async () => root.render(
    <MemoryRouter>
      <IssueQuicklookCard issue={issue} linkTo="/issues/ACM-2" />
      <IssueQuicklookCard issue={issue} linkTo="/issues/ACM-2" sidePanelAction={{ shown: false, onSelect }} />
      <IssueQuicklookCard issue={issue} linkTo="/issues/ACM-2" sidePanelAction={{ shown: true, onSelect }} />
    </MemoryRouter>,
  ));
  const buttons = [...container.querySelectorAll("button")];
  expect(buttons.map((button) => button.textContent)).toEqual(["Open in side panel", "Show in side panel"]);
  await act(async () => buttons[0]!.click());
  expect(onSelect).toHaveBeenCalledTimes(1);
});

it("omits the side panel button on the hover card and opens in the side panel on title click when opensOnClick is true", async () => {
  const issue = { id: "other-id", identifier: "ACM-2", title: "Other task", status: "todo", priority: "medium", updatedAt: new Date() };
  vi.spyOn(api, "get").mockResolvedValue(issue);

  await render({ ...peek, opensOnClick: true });
  const trigger = [...container.querySelectorAll("a")].find((element) => element.textContent === "other")!;
  await act(async () => {
    trigger.focus();
  });
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  const card = document.body.querySelector("[data-quicklook]");
  expect(card).toBeTruthy();
  expect(card?.querySelector('[data-slot="task-preview-actions"]')).toBeNull();
  expect(card?.textContent).not.toContain("Open in side panel");
  expect(card?.textContent).not.toContain("Show in side panel");

  const titleLink = card?.querySelector<HTMLAnchorElement>('[data-slot="task-preview-title"]')!;
  expect(titleLink).toBeTruthy();
  expect(titleLink.hasAttribute("data-side-panel-click")).toBe(true);
  const titleClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => { titleLink.dispatchEvent(titleClick); });
  expect(titleClick.defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith({ taskRef: "ACM-2", title: "Other task" });
});

it.each([
  ["See comment cde9461d-bc3f-4a1b-9c2d-0123456789ab for the request.", "See comment for the request."],
  ["Write the FAQ (source comment cde9461d-bc3f-4a1b-9c2d-0123456789ab).", "Write the FAQ."],
  ["Request ID: `cde9461d-bc3f-4a1b-9c2d-0123456789ab`. Keep it short.", "Request ID. Keep it short."],
  ["Read /files/cde9461d-bc3f-4a1b-9c2d-0123456789ab/notes first.", "Read /files/cde9461d-bc3f-4a1b-9c2d-0123456789ab/notes first."],
])("leaves record IDs out of the preview text of %s", async (description, shown) => {
  const issue = { id: "one", title: "FAQ", updatedAt: new Date(0), status: "todo", priority: "medium", identifier: "ACM-2", description };
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><IssueQuicklookCard issue={issue} linkTo="/issues/ACM-2" /></QueryClientProvider></MemoryRouter>,
  ));
  expect(container.querySelector('[data-slot="task-preview-description"]')?.textContent).toBe(shown);
});
