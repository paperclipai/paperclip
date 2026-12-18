// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { buildAgentMentionHref } from "@paperclipai/shared";
import { saveDraft } from "@/lib/composer-draft";
import { queryKeys } from "@/lib/queryKeys";
import { TaskChatComposer } from "./TaskChatComposer";

const issueId = "task";
const companyId = "company";
const draftKey = "reply-suggestion-keyboard-test";
const reply = "Confirm the result.";
const agent = { id: "member", name: "Synthetic member", kind: "agent" as const };
const reads = {
  issueId, companyId, interactionIssueRef: issueId,
  detailKey: queryKeys.issues.detail(issueId),
  commentKey: [...queryKeys.issues.comments(issueId), "recent"],
  runsKey: [...queryKeys.issues.runs(issueId), "recent-window"],
  liveKey: queryKeys.issues.liveRuns(issueId),
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let onAdd: ReturnType<typeof vi.fn<() => Promise<void>>>;
let editable: HTMLElement;
const rangeGeometry = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true, value: () => new DOMRect(32, 24, 12, 18),
  });
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  onAdd = vi.fn(async () => {});
  const time = (seconds: number) => new Date(seconds * 1000).toISOString();
  client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableReplySuggestions: true });
  client.setQueryData(reads.detailKey, { id: issueId, companyId, status: "done" });
  client.setQueryData(reads.liveKey, []);
  client.setQueryData(queryKeys.issues.interactions(issueId), []);
  client.setQueryData(queryKeys.issues.queuedComments(issueId), { entries: [] });
  client.setQueryData(reads.runsKey, { recentRuns: [{
    runId: "run", status: "succeeded", agentId: agent.id, contextIssueId: issueId,
    createdAt: time(1), startedAt: time(2), finishedAt: time(3),
  }] });
  client.setQueryData(reads.commentKey, { hasMore: false, comments: [{
    id: "reply", issueId, companyId, authorType: "agent", authorAgentId: agent.id,
    createdByRunId: "run", body: `paperclip-reply-v1: ${reply}`, createdAt: time(4),
  }] });
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  client.clear();
  localStorage.removeItem(draftKey);
  window.getSelection()?.removeAllRanges();
  if (rangeGeometry) Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeGeometry);
  else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  vi.restoreAllMocks();
});

function suggestion() {
  return container.querySelector('[data-testid="task-chat-reply-suggestion"]');
}

async function mount() {
  await act(() => root.render(
    <ThemeProvider>
      <QueryClientProvider client={client}>
        <TaskChatComposer onAdd={onAdd} workMode="standard" mobile={false}
          draftKey={draftKey} replySuggestionReads={reads} mentions={[agent]} />
      </QueryClientProvider>
    </ThemeProvider>,
  ));
  const input = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-input"] [contenteditable="true"]');
  expect(input).not.toBeNull();
  editable = input!;
  if (editable.isContentEditable === undefined) {
    Object.defineProperty(editable, "isContentEditable", { value: true });
  }
  await act(() => editable.focus());
  expect(document.activeElement).toBe(editable);
}

async function press(key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
  const reachedEditor = vi.fn();
  editable.addEventListener("keydown", reachedEditor);
  try {
    await act(() => { editable.dispatchEvent(event); });
    expect(onAdd).not.toHaveBeenCalled();
    return reachedEditor.mock.calls.length > 0;
  } finally {
    editable.removeEventListener("keydown", reachedEditor);
  }
}

it("fills the focused desktop composer on Tab without sending", async () => {
  await mount();
  expect(suggestion()?.textContent).toContain(reply);
  await press("Tab", { shiftKey: true });
  expect(editable.textContent).toBe("");
  expect(suggestion()?.textContent).toContain(reply);
  expect(await press("Tab")).toBe(false);
  await vi.waitFor(() => expect(editable.textContent).toBe(reply));
  expect(suggestion()).toBeNull();
});

it("dismisses on Escape and lets subsequent Tab use the default path", async () => {
  await mount();
  expect(suggestion()?.textContent).toContain(reply);
  expect(await press("Escape")).toBe(false);
  expect(suggestion()).toBeNull();
  expect(document.activeElement).toBe(editable);
  expect(await press("Tab")).toBe(true);
  expect(editable.textContent).toBe("");
});

it("leaves Tab alone when a pending question suppresses the suggestion", async () => {
  client.setQueryData(queryKeys.issues.interactions(issueId), [{ status: "pending" }]);
  await mount();
  expect(suggestion()).toBeNull();
  expect(await press("Tab")).toBe(true);
  expect(editable.textContent).toBe("");
});

it("preserves a stored draft when Tab and Escape have no suggestion to handle", async () => {
  saveDraft(draftKey, "Keep my draft.");
  await mount();
  expect(suggestion()).toBeNull();
  expect(await press("Tab")).toBe(true);
  expect(await press("Escape")).toBe(true);
  expect(editable.textContent).toBe("Keep my draft.");
  expect(localStorage.getItem(draftKey)).toBe("Keep my draft.");
});

it("lets the open mention menu handle Escape and Tab", async () => {
  saveDraft(draftKey, "@Synth");
  await mount();
  const menu = () => document.querySelector('[data-testid="mention-autocomplete-menu"]');
  const openMenu = async () => {
    const text = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT).nextNode()!;
    await act(() => {
      window.getSelection()!.collapse(text, text.textContent!.length);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(menu()?.textContent).toContain(agent.name);
    expect(suggestion()).toBeNull();
  };
  await openMenu();
  expect(await press("Escape")).toBe(false);
  expect(menu()).toBeNull();
  expect(editable.textContent).toBe("@Synth");
  await openMenu();
  expect(await press("Tab")).toBe(false);
  const mention = await vi.waitFor(() => {
    const link = editable.querySelector("a");
    expect(link?.getAttribute("href")).toBe(buildAgentMentionHref(agent.id));
    return link;
  });
  expect(mention?.textContent).toContain(agent.name);
});
