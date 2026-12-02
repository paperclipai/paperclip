// @vitest-environment jsdom

import { TooltipProvider } from "@/components/ui/tooltip";
import type { AttentionFeed, AttentionItem } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const close = vi.fn();
const restore = vi.fn(async () => true);
let mineItems: AttentionItem[] = [];

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "c1", selectedCompany: { issuePrefix: "PAP" } }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/context/ToastContext", () => ({ useOptionalToastActions: () => ({ pushToast: () => {} }), useToastActions: () => ({ pushToast: () => {} }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "u1" }) }));
vi.mock("@/hooks/useAttentionViews", () => ({
  useAttentionViewFeed: (_companyId: string, view: string) => ({
    data: { items: view === "mine" ? mineItems : [], receipts: [] } as unknown as AttentionFeed,
    isLoading: false,
  }),
  useAttentionCloseActions: () => ({ close, restore }),
}));
vi.mock("@/api/issues", () => ({ issuesApi: { inboxMine: async () => ({ userId: "u1", issues: [] }), listComments: async () => [], addComment: async () => ({}) } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: async () => [] } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: async () => ({ users: [] }) } }));

const { InboxThreads } = await import("./InboxThreads");

function ask(id: string, title: string, minutes: number): AttentionItem {
  return {
    id,
    companyId: "c1",
    sourceKind: "issue_thread_interaction",
    subject: { kind: "interaction", id: `${id}-s`, companyId: "c1", title, identifier: null, status: "pending", href: null },
    whyNow: `Answer ${title}`,
    severity: "high",
    activityAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    relatedIssue: null,
    requester: { kind: "agent", id: "a1", name: "Titan" },
    inlineResolvable: false,
    closeModes: ["archive", "snooze"],
    dismissal: null,
    snoozedUntil: null,
    obligationKey: null,
    obligationLeadId: null,
    detail: null,
    changeFingerprint: "fp",
  } as unknown as AttentionItem;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let path = "";

function Probe() {
  path = useLocation().pathname;
  return null;
}

async function render(at = "/PAP/inbox/mine") {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[at]}>
            <Probe />
            <Routes>
              <Route path="/:companyPrefix/inbox/*" element={<InboxThreads />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
}

async function press(key: string) {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  mineItems = [ask("one", "Merge SYM-58?", 1), ask("two", "Pick a launch day", 5), ask("three", "Approve the budget", 9)];
  close.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("InboxThreads", () => {
  it("opens a thread in place of the list and stays in the Inbox", async () => {
    await render();
    const rows = host!.querySelectorAll("[data-inbox-thread]");
    expect(rows).toHaveLength(3);
    await act(async () => { (rows[1] as HTMLButtonElement).click(); });
    expect(path).toBe("/PAP/inbox/mine/a-two");
    expect(host!.querySelector("[data-testid=inbox-thread-list]")).toBeNull();
    const view = host!.querySelector("[data-testid=inbox-thread-view]");
    expect(view?.querySelector("h1")?.textContent).toBe("Pick a launch day");
    expect(view?.textContent).toContain("2 of 3");
    await press("Escape");
    expect(path).toBe("/PAP/inbox/mine");
    expect(host!.querySelector("[data-testid=inbox-thread-list]")).not.toBeNull();
  });

  it("walks the list and the queue with j/k and Enter", async () => {
    await render();
    await press("j");
    await press("Enter");
    expect(path).toBe("/PAP/inbox/mine/a-two");
    await press("j");
    expect(path).toBe("/PAP/inbox/mine/a-three");
    await press("k");
    expect(path).toBe("/PAP/inbox/mine/a-two");
  });

  it("reloads straight into a thread from its URL", async () => {
    await render("/PAP/inbox/mine/a-three");
    expect(host!.querySelector("[data-testid=inbox-thread-view] h1")?.textContent).toBe("Approve the budget");
  });

  it("E archives the open thread for me and advances to the next", async () => {
    await render("/PAP/inbox/mine/a-one");
    await press("e");
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ mode: "archive", item: expect.objectContaining({ id: "one" }) }));
    expect(path).toBe("/PAP/inbox/mine/a-two");
  });

  it("⌘A ticks every row and E closes them together", async () => {
    await render();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(host!.textContent).toContain("3 ticked");
    await press("e");
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("says so when nothing needs you or nothing runs", async () => {
    mineItems = [];
    await render();
    expect(host!.textContent).toContain("Nothing needs you");
    await press("Tab");
    expect(path).toBe("/PAP/inbox/progress");
    expect(host!.textContent).toContain("Nothing is running.");
  });
});
