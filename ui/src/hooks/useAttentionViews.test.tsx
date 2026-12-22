// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { coordinatorAttentionSummaryQueryKey, coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { useCoordinatorAttentionCount } from "./useCoordinatorAttentionCount";
import {
  ATTENTION_VIEW_FEED_STALE_TIME_MS,
  seedSharedAttentionSummaryCache,
  type SharedAttentionSummaryCounts,
  useAttentionBadge,
  useAttentionCloseActions,
  useAttentionViewFeed,
  useClaimAttentionItem,
  type AttentionWithdrawAllResult,
} from "./useAttentionViews";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  list: vi.fn(),
  summary: vi.fn(),
  close: vi.fn(),
  restore: vi.fn(),
  claim: vi.fn(),
  transfer: vi.fn(),
  pushToast: vi.fn(),
  location: { pathname: "/DEMO/decisions", search: "" },
  coordinatorWorkspaceEnabled: true,
}));
vi.mock("@/api/attention", () => ({
  attentionApi: {
    list: fixture.list,
    summary: fixture.summary,
    close: fixture.close,
    claim: fixture.claim,
    transfer: fixture.transfer,
  },
}));
vi.mock("@/lib/router", () => ({ useLocation: () => fixture.location }));
vi.mock("@/api/inboxDismissals", () => ({ inboxDismissalsApi: { restore: fixture.restore } }));
vi.mock("@/context/ToastContext", () => ({ useOptionalToastActions: () => ({ pushToast: fixture.pushToast }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: fixture.coordinatorWorkspaceEnabled, userId: "scott" }),
}));

const item = (id: string) => ({ id, sourceKind: "issue_thread_interaction", subject: { id, title: id }, dismissalKey: `attention:${id}` }) as unknown as AttentionItem;
const alreadyClosed = Object.assign(new Error("Already answered"), {
  status: 409,
  body: { error: "Already answered", details: { code: "attention_already_closed", resolvedByUserId: "dotta", resolvedByAgentId: null } },
});

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let actions: ReturnType<typeof useAttentionCloseActions> | null = null;
let claim: ReturnType<typeof useClaimAttentionItem> | null = null;
const onCloseStart = vi.fn();
const onClosed = vi.fn();
const onCloseFailed = vi.fn();
const onRestoreStart = vi.fn();
const onRestored = vi.fn();
const onRestoreFailed = vi.fn();
function Harness() {
  actions = useAttentionCloseActions("company", {
    userLabelMap: new Map([["dotta", "Dotta"]]),
    onCloseStart,
    onClosed,
    onCloseFailed,
    onRestoreStart,
    onRestored,
    onRestoreFailed,
  });
  claim = useClaimAttentionItem("company");
  return null;
}
beforeEach(async () => {
  fixture.list.mockReset();
  fixture.summary.mockReset();
  fixture.close.mockReset();
  fixture.restore.mockReset();
  fixture.claim.mockReset();
  fixture.transfer.mockReset();
  fixture.pushToast.mockReset();
  fixture.location = { pathname: "/DEMO/decisions", search: "" };
  fixture.coordinatorWorkspaceEnabled = true;
  onCloseStart.mockReset();
  onClosed.mockReset();
  onCloseFailed.mockReset();
  onRestoreStart.mockReset();
  onRestored.mockReset();
  onRestoreFailed.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient();
  await act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("useAttentionCloseActions (PAP-749 task 2c)", () => {
  it("withdraws each confirmed stale card and reports cards someone else closed first", async () => {
    fixture.close
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(alreadyClosed)
      .mockRejectedValueOnce(new Error("boom"));
    let result: AttentionWithdrawAllResult | null = null;
    await act(async () => { result = await actions!.withdrawAll([item("a"), item("b"), item("c")], " Out of date "); });
    expect(fixture.close.mock.calls).toEqual([
      ["company", "issue_thread_interaction", "a", { mode: "withdraw", reason: "Out of date" }],
      ["company", "issue_thread_interaction", "b", { mode: "withdraw", reason: "Out of date" }],
      ["company", "issue_thread_interaction", "c", { mode: "withdraw", reason: "Out of date" }],
    ]);
    expect(result!.withdrawn.map((entry) => entry.id)).toEqual(["a"]);
    expect(result!.alreadyClosed.map((entry) => entry.id)).toEqual(["b"]);
    expect(result!.failed.map((entry) => entry.id)).toEqual(["c"]);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(fixture.pushToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Withdrew 1 stale request",
      body: "1 already answered by someone else. 1 could not be withdrawn.",
      tone: "error",
    }));
  });

  it('says "Already answered by @x" when a single close loses the race', async () => {
    fixture.close.mockRejectedValueOnce(alreadyClosed);
    await act(async () => { actions!.close({ item: item("a"), mode: "withdraw", reason: "" }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fixture.pushToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Could not withdraw this request",
      body: "Already answered by @Dotta",
    }));
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("serializes close -> restore -> close per card and suppresses superseded callbacks", async () => {
    const events: string[] = [];
    let resolveArchive1!: () => void;
    let resolveRestore1!: () => void;
    let resolveArchive2!: () => void;
    let closeCount = 0;

    fixture.close.mockImplementation(() => {
      closeCount += 1;
      const n = closeCount;
      events.push(`close:${n}:start`);
      return new Promise((resolve) => {
        if (n === 1) {
          resolveArchive1 = () => {
            events.push("close:1:end");
            resolve({ until: null });
          };
        } else {
          resolveArchive2 = () => {
            events.push("close:2:end");
            resolve({ until: null });
          };
        }
      });
    });
    fixture.restore.mockImplementation(() => {
      events.push("restore:1:start");
      return new Promise((resolve) => {
        resolveRestore1 = () => {
          events.push("restore:1:end");
          resolve({});
        };
      });
    });

    const card = item("a");
    let restorePromise!: Promise<boolean>;

    await act(async () => {
      actions!.close({ item: card, mode: "archive" });
      restorePromise = actions!.restore(card);
      actions!.close({ item: card, mode: "archive" });
    });

    // Only the first close should be in flight; restore and second close must wait in order.
    expect(events).toEqual(["close:1:start"]);
    expect(onCloseStart).toHaveBeenCalledTimes(2);
    expect(onRestoreStart).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveArchive1();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Superseded archive1 must not fire onClosed; restore1 starts next, archive2 still waits.
    expect(onClosed).not.toHaveBeenCalled();
    expect(events).toEqual(["close:1:start", "close:1:end", "restore:1:start"]);

    await act(async () => {
      resolveRestore1();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Superseded restore1 must not fire onRestored or onRestoreFailed; archive2 starts only after restore1 ends.
    expect(onRestored).not.toHaveBeenCalled();
    expect(onRestoreFailed).not.toHaveBeenCalled();
    expect(await restorePromise).toBe(true);
    expect(events).toEqual([
      "close:1:start",
      "close:1:end",
      "restore:1:start",
      "restore:1:end",
      "close:2:start",
    ]);

    await act(async () => {
      resolveArchive2();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "close:1:start",
      "close:1:end",
      "restore:1:start",
      "restore:1:end",
      "close:2:start",
      "close:2:end",
    ]);
  });

  it("ignores a superseded close failure when restore is already queued behind it", async () => {
    let rejectArchive1!: (err: Error) => void;
    fixture.close.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectArchive1 = reject; }),
    );

    const card = item("a");
    let restorePromise!: Promise<boolean>;
    await act(async () => {
      actions!.close({ item: card, mode: "archive" });
      restorePromise = actions!.restore(card);
    });

    await act(async () => {
      rejectArchive1(new Error("transient network error"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Superseded close failure must not invoke onCloseFailed or push an error toast.
    expect(onCloseFailed).not.toHaveBeenCalled();
    expect(fixture.restore).not.toHaveBeenCalled();
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(await restorePromise).toBe(true);
  });

  it("serializes withdrawAll through the per-card queue behind an in-flight restore and calls onCloseStart", async () => {
    const events: string[] = [];
    let resolveRestore!: () => void;
    let resolveWithdrawA!: () => void;

    fixture.restore.mockImplementationOnce(() => {
      events.push("restore:a:start");
      return new Promise((resolve) => {
        resolveRestore = () => {
          events.push("restore:a:end");
          resolve({});
        };
      });
    });
    fixture.close.mockImplementation((_companyId: string, _kind: string, id: string, payload: { mode: string }) => {
      events.push(`close:${id}:${payload.mode}:start`);
      if (id === "a") {
        return new Promise((resolve) => {
          resolveWithdrawA = () => {
            events.push(`close:${id}:${payload.mode}:end`);
            resolve({ until: null });
          };
        });
      }
      events.push(`close:${id}:${payload.mode}:end`);
      return Promise.resolve({ until: null });
    });

    const cardA = item("a");
    const cardB = item("b");
    let restorePromise!: Promise<boolean>;
    let withdrawPromise!: Promise<AttentionWithdrawAllResult>;

    await act(async () => {
      restorePromise = actions!.restore(cardA);
      withdrawPromise = actions!.withdrawAll([cardA, cardB], "Stale");
    });

    // Bulk withdraw must call onCloseStart for cardA immediately and wait for the in-flight restore.
    expect(onCloseStart).toHaveBeenCalledWith(cardA, "withdraw");
    expect(events).toEqual(["restore:a:start"]);

    await act(async () => {
      resolveRestore();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Superseded restore must not fire onRestored; only now does withdraw for cardA begin.
    expect(onRestored).not.toHaveBeenCalled();
    expect(await restorePromise).toBe(true);
    expect(events).toEqual(["restore:a:start", "restore:a:end", "close:a:withdraw:start"]);

    await act(async () => {
      resolveWithdrawA();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const result = await withdrawPromise;
    expect(result.withdrawn.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(onCloseStart).toHaveBeenCalledWith(cardB, "withdraw");
    expect(onClosed).toHaveBeenCalledWith(cardA, "withdraw");
    expect(onClosed).toHaveBeenCalledWith(cardB, "withdraw");
    expect(events).toEqual([
      "restore:a:start",
      "restore:a:end",
      "close:a:withdraw:start",
      "close:a:withdraw:end",
      "close:b:withdraw:start",
      "close:b:withdraw:end",
    ]);
  });

  it("fires onCloseStart synchronously for every withdrawAll card at batch start while keeping server closes sequential", async () => {
    const events: string[] = [];
    let resolveA!: () => void;
    let rejectB!: (error: Error) => void;

    fixture.close.mockImplementation((_companyId: string, _kind: string, id: string, payload: { mode: string }) => {
      events.push(`close:${id}:${payload.mode}:start`);
      if (id === "a") {
        return new Promise((resolve) => {
          resolveA = () => {
            events.push(`close:${id}:${payload.mode}:end`);
            resolve({ until: null });
          };
        });
      }
      return new Promise((_resolve, reject) => {
        rejectB = (error: Error) => {
          events.push(`close:${id}:${payload.mode}:fail`);
          reject(error);
        };
      });
    });

    const cardA = item("a");
    const cardB = item("b");
    let withdrawPromise!: Promise<AttentionWithdrawAllResult>;

    await act(async () => {
      withdrawPromise = actions!.withdrawAll([cardA, cardB], "Stale");
    });

    // Both cards capture the batch's starting scope synchronously before cardA resolves,
    // while only cardA's server request has started.
    expect(onCloseStart).toHaveBeenCalledTimes(2);
    expect(onCloseStart).toHaveBeenNthCalledWith(1, cardA, "withdraw");
    expect(onCloseStart).toHaveBeenNthCalledWith(2, cardB, "withdraw");
    expect(events).toEqual(["close:a:withdraw:start"]);

    await act(async () => {
      resolveA();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(events).toEqual(["close:a:withdraw:start", "close:a:withdraw:end", "close:b:withdraw:start"]);
    expect(onCloseStart).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectB(new Error("server unavailable"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const result = await withdrawPromise;
    expect(result.withdrawn.map((entry) => entry.id)).toEqual(["a"]);
    expect(result.failed.map((entry) => entry.id)).toEqual(["b"]);
    expect(onClosed).toHaveBeenCalledWith(cardA, "withdraw");
    expect(onCloseFailed).toHaveBeenCalledWith(cardB, "withdraw");
    expect(onCloseStart).toHaveBeenCalledTimes(2);
  });
});

describe("claim and transfer refresh every view of the card (PAP-771)", () => {
  // Task detail caches interactions under its identifier; the card resolver uses the UUID.
  const interactionCard = {
    ...item("interaction-1"),
    subject: { id: "interaction-1", title: "Approve the plan?", metadata: { issueId: "issue-1" } },
    relatedIssue: { id: "issue-1", identifier: "NEE-39" },
  } as unknown as AttentionItem;
  const views = [queryKeys.issues.interactions("issue-1"), queryKeys.issues.interactions("NEE-39"), ["issues", "pending-questions"]];
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  it("claim", async () => {
    fixture.claim.mockResolvedValueOnce({});
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => { claim!.mutate(interactionCard); });
    await settle();
    for (const queryKey of views) expect(invalidate).toHaveBeenCalledWith({ queryKey });
  });

  it("transfer", async () => {
    fixture.transfer.mockResolvedValueOnce({});
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => { actions!.transfer({ item: interactionCard, userId: "dotta" }); });
    await settle();
    expect(fixture.transfer).toHaveBeenCalledWith("company", "issue_thread_interaction", "interaction-1", { userId: "dotta", reason: undefined });
    for (const queryKey of views) expect(invalidate).toHaveBeenCalledWith({ queryKey });
  });
});

describe("useAttentionViewFeed summary cache seeding & useCoordinatorAttentionCount", () => {
  it("seeds coordinatorAttentionSummaryQueryKey from feed reads so off-surface routes and ?folder=history skip /attention/summary while cold ?folder=history enables summary", async () => {
    fixture.list.mockResolvedValueOnce({
      companyId: "company",
      generatedAt: "2026-12-15T12:00:00.000Z",
      totalCount: 3,
      deskBadgeCount: 3,
      waitingCount: 1,
      nextSnoozeAt: null,
      viewCounts: { mine: 3, unassigned: 2, company: 0, archived: 1, all: 5 },
      countsBySourceKind: {},
      nextCursor: null,
      items: [],
      receipts: [],
    });
    fixture.summary.mockResolvedValue({
      companyId: "company",
      generatedAt: "2026-12-15T12:05:00.000Z",
      totalCount: 5,
      deskBadgeCount: 4,
      viewCounts: { mine: 4, unassigned: 1, company: 0, archived: 0, all: 5 },
      countsBySourceKind: {},
    });

    function FeedAndBadge({ showFeed }: { showFeed: boolean }) {
      useAttentionViewFeed("company", "mine", { enabled: showFeed });
      const badge = useCoordinatorAttentionCount("company", true);
      return <span data-badge>{badge}</span>;
    }

    fixture.location = { pathname: "/DEMO/decisions", search: "" };
  fixture.coordinatorWorkspaceEnabled = true;
    await act(async () => {
      root.render(<QueryClientProvider client={client}><FeedAndBadge showFeed={true} /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("3"));
    expect(fixture.list).toHaveBeenCalledTimes(1);
    expect(fixture.summary).not.toHaveBeenCalled();
    expect(client.getQueryData(coordinatorAttentionSummaryQueryKey("company", "scott"))).toEqual({
      companyId: "company",
      generatedAt: "2026-12-15T12:00:00.000Z",
      deskBadgeCount: 3,
      waitingCount: 1,
      nextSnoozeAt: null,
      viewCounts: { mine: 3, unassigned: 2, company: 0, archived: 1, all: 5 },
    });

    // Navigating to /DEMO/activity or /DEMO/decisions?folder=history reuses the fresh seeded summary with 0 /attention/summary calls!
    fixture.location = { pathname: "/DEMO/activity", search: "" };
    await act(async () => {
      root.render(<QueryClientProvider client={client}><FeedAndBadge showFeed={false} /></QueryClientProvider>);
    });
    expect(container.querySelector("[data-badge]")?.textContent).toBe("3");
    expect(fixture.summary).not.toHaveBeenCalled();

    fixture.location = { pathname: "/DEMO/decisions", search: "?folder=history" };
    await act(async () => {
      root.render(<QueryClientProvider client={client}><FeedAndBadge showFeed={false} /></QueryClientProvider>);
    });
    expect(container.querySelector("[data-badge]")?.textContent).toBe("3");
    expect(fixture.summary).not.toHaveBeenCalled();

    // Cold load directly on /DEMO/decisions?folder=history (not a feed page!) fetches /attention/summary once.
    const coldClient = new QueryClient();
    await act(async () => {
      root.render(<QueryClientProvider client={coldClient}><FeedAndBadge key="cold" showFeed={false} /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("4"));
    expect(fixture.summary).toHaveBeenCalledTimes(1);
  });

  it("avoids duplicate /attention/summary refetches across sidebar unmount/remount navigation, task-index handoff, and repeated elapsed nextSnoozeAt while keeping active mutations immediate", async () => {
    const navClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fixture.summary.mockResolvedValue({
      companyId: "company",
      generatedAt: "2026-12-15T12:05:00.000Z",
      totalCount: 5,
      deskBadgeCount: 4,
      waitingCount: 0,
      nextSnoozeAt: null,
      viewCounts: { mine: 4, unassigned: 1, company: 0, archived: 0, all: 5 },
      countsBySourceKind: {},
    });

    function BadgeOnly() {
      const badge = useCoordinatorAttentionCount("company", true);
      return <span data-badge>{badge}</span>;
    }

    // 1. Cold mount on Overview fetches /attention/summary exactly once.
    fixture.location = { pathname: "/DEMO/dashboard", search: "" };
    await act(async () => {
      root.render(<QueryClientProvider client={navClient}><BadgeOnly key="nav-1" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("4"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fixture.summary).toHaveBeenCalledTimes(1);

    // 2. Unmount sidebar (e.g. navigating to Agents/Apps contextual sidebar) and remount on
    //    Overview/Chats while fresh -> reuses cached summary with 0 duplicate requests!
    await act(async () => {
      root.render(<QueryClientProvider client={navClient}><div /></QueryClientProvider>);
    });
    fixture.location = { pathname: "/DEMO/chats", search: "" };
    await act(async () => {
      root.render(<QueryClientProvider client={navClient}><BadgeOnly key="nav-2" /></QueryClientProvider>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector("[data-badge]")?.textContent).toBe("4");
    expect(fixture.summary).toHaveBeenCalledTimes(1);

    // 3. Direct mutation / invalidation while unmounted MUST still refetch on remount so
    //    the user never sees a stale badge count after acting in another tab or surface!
    await act(async () => {
      root.render(<QueryClientProvider client={navClient}><div /></QueryClientProvider>);
    });
    await act(async () => {
      await navClient.invalidateQueries({ queryKey: queryKeys.attention("company") });
    });
    fixture.location = { pathname: "/DEMO/dashboard", search: "" };
    await act(async () => {
      root.render(<QueryClientProvider client={navClient}><BadgeOnly key="nav-3" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(fixture.summary).toHaveBeenCalledTimes(2));

    // 4. An elapsed nextSnoozeAt triggers at most ONE refresh (restoring mid-read expiry)
    //    and never loops across remounts or repeated identical server timestamps.
    const snoozeClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fixture.summary.mockReset();
    fixture.summary.mockResolvedValue({
      companyId: "company",
      generatedAt: "2026-12-15T12:05:00.000Z",
      totalCount: 5,
      deskBadgeCount: 4,
      waitingCount: 0,
      nextSnoozeAt: "2026-12-15T12:04:59.000Z",
      viewCounts: { mine: 4, unassigned: 1, company: 0, archived: 0, all: 5 },
      countsBySourceKind: {},
    });
    fixture.location = { pathname: "/DEMO/dashboard", search: "" };
    await act(async () => {
      root.render(<QueryClientProvider client={snoozeClient}><BadgeOnly key="snooze-1" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(fixture.summary).toHaveBeenCalledTimes(2));
    // Remounting with the same elapsed nextSnoozeAt must NOT fire a 3rd fetch.
    await act(async () => {
      root.render(<QueryClientProvider client={snoozeClient}><div /></QueryClientProvider>);
    });
    await act(async () => {
      root.render(<QueryClientProvider client={snoozeClient}><BadgeOnly key="snooze-2" /></QueryClientProvider>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fixture.summary).toHaveBeenCalledTimes(2);

    // 5. Leaving /issues?view=needs_attention seeds summary from fresh task-index data with 0 /attention/summary calls.
    const tasksClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fixture.summary.mockClear();
    tasksClient.setQueryData(coordinatorAttentionTasksQueryKey("company", "scott"), {
      companyId: "company",
      generatedAt: "2026-12-15T12:10:00.000Z",
      totalCount: 2,
      deskBadgeCount: 2,
      waitingCount: 0,
      nextSnoozeAt: null,
      viewCounts: { mine: 2, unassigned: 0, company: 0, archived: 0, all: 2 },
      countsBySourceKind: {},
      taskIds: ["task-1"],
    });
    fixture.location = { pathname: "/DEMO/issues", search: "?view=needs_attention" };
    await act(async () => {
      root.render(<QueryClientProvider client={tasksClient}><BadgeOnly key="tasks-1" /></QueryClientProvider>);
    });
    expect(container.querySelector("[data-badge]")?.textContent).toBe("2");
    expect(fixture.summary).not.toHaveBeenCalled();

    fixture.location = { pathname: "/DEMO/dashboard", search: "" };
    await act(async () => {
      root.render(<QueryClientProvider client={tasksClient}><BadgeOnly key="tasks-2" /></QueryClientProvider>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector("[data-badge]")?.textContent).toBe("2");
    expect(fixture.summary).not.toHaveBeenCalled();
  });

  it("keeps previous feed items visible across compatible needs-folder view switches without leaking across companies or incompatible folders", async () => {
    const scopedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const deferredAll = (() => {
      let resolve!: (value: unknown) => void;
      const promise = new Promise((res) => { resolve = res; });
      return { promise, resolve };
    })();
    const deferredCompanyB = (() => {
      let resolve!: (value: unknown) => void;
      const promise = new Promise((res) => { resolve = res; });
      return { promise, resolve };
    })();
    const deferredWaiting = (() => {
      let resolve!: (value: unknown) => void;
      const promise = new Promise((res) => { resolve = res; });
      return { promise, resolve };
    })();

    fixture.list
      .mockResolvedValueOnce({
        companyId: "company-a",
        generatedAt: "2026-12-15T12:00:00.000Z",
        totalCount: 1,
        deskBadgeCount: 1,
        waitingCount: 0,
        nextSnoozeAt: null,
        viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 2 },
        countsBySourceKind: {},
        nextCursor: null,
        items: [item("card-mine-1")],
        receipts: [],
      })
      .mockReturnValueOnce(deferredAll.promise)
      .mockReturnValueOnce(deferredWaiting.promise)
      .mockReturnValueOnce(deferredCompanyB.promise);

    let latest: ReturnType<typeof useAttentionViewFeed> | null = null;
    function FeedHarness({ companyId, view }: { companyId: string; view: "mine" | "all" | "waiting" }) {
      latest = useAttentionViewFeed(companyId, view);
      return (
        <div
          data-placeholder={String(latest.isPlaceholderData)}
          data-items={(latest.data?.items ?? []).map((entry) => entry.id).join(",")}
        />
      );
    }

    await act(async () => {
      root.render(<QueryClientProvider client={scopedClient}><FeedHarness companyId="company-a" view="mine" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelector("[data-items]")?.getAttribute("data-items")).toBe("card-mine-1"));

    // Switching mine -> all within company-a keeps previous items rendered as placeholderData
    // and does NOT prematurely overwrite summary cache with `view: "all"` totals from `mine`.
    await act(async () => {
      root.render(<QueryClientProvider client={scopedClient}><FeedHarness companyId="company-a" view="all" /></QueryClientProvider>);
    });
    expect(container.querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe("true");
    expect(container.querySelector("[data-items]")?.getAttribute("data-items")).toBe("card-mine-1");
    expect(
      (scopedClient.getQueryData(coordinatorAttentionSummaryQueryKey("company-a", "scott")) as { totalCount?: number } | undefined)?.totalCount,
    ).toBeUndefined();

    // Resolving `all` replaces placeholderData with the real `all` feed.
    await act(async () => {
      deferredAll.resolve({
        companyId: "company-a",
        generatedAt: "2026-12-15T12:01:00.000Z",
        totalCount: 2,
        deskBadgeCount: 1,
        waitingCount: 0,
        nextSnoozeAt: null,
        viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 2 },
        countsBySourceKind: {},
        nextCursor: null,
        items: [item("card-mine-1"), item("card-all-2")],
        receipts: [],
      });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(container.querySelector("[data-items]")?.getAttribute("data-items")).toBe("card-mine-1,card-all-2"));
    expect(container.querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe("false");

    // Switching to incompatible `waiting` folder must NOT keep `all` cards as placeholderData.
    await act(async () => {
      root.render(<QueryClientProvider client={scopedClient}><FeedHarness companyId="company-a" view="waiting" /></QueryClientProvider>);
    });
    expect(container.querySelector("[data-items]")?.getAttribute("data-items")).toBe("");
    expect(container.querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe("false");

    // Switching back to cached `all` then switching to `company-b` must NOT bleed `company-a` cards.
    await act(async () => {
      root.render(<QueryClientProvider client={scopedClient}><FeedHarness companyId="company-a" view="all" /></QueryClientProvider>);
    });
    await act(async () => {
      root.render(<QueryClientProvider client={scopedClient}><FeedHarness companyId="company-b" view="all" /></QueryClientProvider>);
    });
    expect(container.querySelector("[data-items]")?.getAttribute("data-items")).toBe("");
    expect(container.querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe("false");
  });

  it("deduplicates sequential useAttentionBadge and useAttentionViewFeed mounts within staleTime without blocking explicit invalidations", async () => {
    let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const dedupClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fixture.list.mockResolvedValue({
      companyId: "company",
      generatedAt: "2026-12-15T12:00:00.000Z",
      totalCount: 2,
      deskBadgeCount: 2,
      waitingCount: 0,
      nextSnoozeAt: null,
      viewCounts: { mine: 2, unassigned: 0, company: 0, archived: 0, all: 2 },
      countsBySourceKind: {},
      nextCursor: null,
      items: [item("card-1"), item("card-2")],
      receipts: [],
    });

    function BadgeAndOptionalFeed({ mountFeed }: { mountFeed: boolean }) {
      const { count } = useAttentionBadge("company");
      return (
        <div>
          <span data-badge>{count}</span>
          {mountFeed ? <MineFeed /> : null}
        </div>
      );
    }

    function MineFeed() {
      const feed = useAttentionViewFeed("company", "mine");
      return <span data-feed-count>{feed.data?.items.length ?? 0}</span>;
    }

    try {
      // 1. Sidebar badge mounts first and fetches the mine feed once.
      await act(async () => {
        root.render(<QueryClientProvider client={dedupClient}><BadgeAndOptionalFeed mountFeed={false} /></QueryClientProvider>);
      });
      await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("2"));
      expect(fixture.list).toHaveBeenCalledTimes(1);

      // 2. Decisions feed mounts sequentially right after -> reuses fresh cache with 0 extra fetches.
      await act(async () => {
        root.render(<QueryClientProvider client={dedupClient}><BadgeAndOptionalFeed mountFeed={true} /></QueryClientProvider>);
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(container.querySelector("[data-feed-count]")?.textContent).toBe("2");
      expect(fixture.list).toHaveBeenCalledTimes(1);

      // 3. Back-navigation after >15s reading time (30s < 60s staleTime) reuses cached feed with 0 extra fetches.
      expect(ATTENTION_VIEW_FEED_STALE_TIME_MS).toBe(60_000);
      await act(async () => {
        root.render(<QueryClientProvider client={dedupClient}><div /></QueryClientProvider>);
      });
      nowMs += 30_000;
      await act(async () => {
        root.render(<QueryClientProvider client={dedupClient}><BadgeAndOptionalFeed mountFeed={true} /></QueryClientProvider>);
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(container.querySelector("[data-feed-count]")?.textContent).toBe("2");
      expect(fixture.list).toHaveBeenCalledTimes(1);
      // Verify AbortSignal was forwarded to attentionApi.list.
      expect(fixture.list.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));

      // 4. Advance past staleTime (60s) and trigger a TanStack Query focus transition:
      //    refetchOnWindowFocus: false keeps the request count at 1 even when stale.
      nowMs += 35_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(fixture.list).toHaveBeenCalledTimes(1);

      // 5. Explicit invalidation (e.g. WebSocket live event or mutation) refreshes immediately.
      await act(async () => {
        await dedupClient.invalidateQueries({ queryKey: queryKeys.attention("company") });
      });
      await vi.waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(2));
    } finally {
      focusManager.setFocused(undefined);
      dateNowSpy.mockRestore();
    }
  });

  it("keeps seeded summary fresh for the full 60s window across off-surface navigation, advances dataUpdatedAt on fresh same-timestamp feed reads, and rejects out-of-order older payloads", async () => {
    let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const navClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const summaryKey = coordinatorAttentionSummaryQueryKey("company", "scott");

    const makeFeed = (generatedAt: string, deskBadgeCount: number) => ({
      companyId: "company",
      generatedAt,
      totalCount: deskBadgeCount,
      deskBadgeCount,
      waitingCount: 0,
      nextSnoozeAt: null,
      viewCounts: { mine: deskBadgeCount, unassigned: 0, company: 0, archived: 0, all: deskBadgeCount },
      countsBySourceKind: {},
      nextCursor: null,
      items: [],
      receipts: [],
    });

    fixture.list
      .mockResolvedValueOnce(makeFeed("2026-12-15T12:00:00.000Z", 3))
      .mockResolvedValueOnce(makeFeed("2026-12-15T12:00:00.000Z", 3))
      .mockResolvedValueOnce(makeFeed("2026-12-15T11:59:00.000Z", 99));
    fixture.summary.mockResolvedValue({
      companyId: "company",
      generatedAt: "2026-12-15T12:05:00.000Z",
      totalCount: 7,
      deskBadgeCount: 7,
      waitingCount: 0,
      nextSnoozeAt: null,
      viewCounts: { mine: 7, unassigned: 0, company: 0, archived: 0, all: 7 },
      countsBySourceKind: {},
    });

    function SidebarAndDecisions({ onDecisions, view = "mine" }: { onDecisions: boolean; view?: "mine" | "all" }) {
      const badge = useCoordinatorAttentionCount("company", true, { refetchInterval: 60_000 });
      useAttentionViewFeed("company", view, { enabled: onDecisions });
      return <span data-badge>{badge}</span>;
    }

    try {
      // 1. Mounting Sidebar badge + Decisions together fires 1x full feed and 0x /attention/summary.
      fixture.location = { pathname: "/DEMO/decisions", search: "" };
  fixture.coordinatorWorkspaceEnabled = true;
      await act(async () => {
        root.render(
          <QueryClientProvider client={navClient}>
            <SidebarAndDecisions onDecisions={true} />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("3"));
      expect(fixture.list).toHaveBeenCalledTimes(1);
      expect(fixture.summary).not.toHaveBeenCalled();

      // 2. Navigating off-surface (Decisions -> Project -> Workspaces) at +50s (between 45s and 60s)
      //    reuses the seeded summary with 0x /attention/summary and 0x full feed fetches.
      nowMs += 50_000;
      fixture.location = { pathname: "/DEMO/projects/proj-1/workspaces", search: "" };
      await act(async () => {
        root.render(
          <QueryClientProvider client={navClient}>
            <SidebarAndDecisions onDecisions={false} />
          </QueryClientProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(container.querySelector("[data-badge]")?.textContent).toBe("3");
      expect(fixture.list).toHaveBeenCalledTimes(1);
      expect(fixture.summary).not.toHaveBeenCalled();

      // 3. A fresh feed read with the same generatedAt timestamp advances summary's dataUpdatedAt
      //    so another off-surface navigation 50s later still reuses the seeded summary (0x summary).
      fixture.location = { pathname: "/DEMO/decisions", search: "?view=all" };
      await act(async () => {
        root.render(
          <QueryClientProvider client={navClient}>
            <SidebarAndDecisions onDecisions={true} view="all" />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(2));
      expect(navClient.getQueryState(summaryKey)?.dataUpdatedAt).toBe(nowMs);

      nowMs += 50_000;
      fixture.location = { pathname: "/DEMO/projects/proj-1/workspaces", search: "" };
      await act(async () => {
        root.render(
          <QueryClientProvider client={navClient}>
            <SidebarAndDecisions onDecisions={false} />
          </QueryClientProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(fixture.summary).not.toHaveBeenCalled();

      // 4. Out-of-order older feed payload (generatedAt < existing) must NOT overwrite newer summary.
      navClient.setQueryData(summaryKey, {
        companyId: "company",
        generatedAt: "2026-12-15T12:03:00.000Z",
        deskBadgeCount: 1,
        waitingCount: 0,
        nextSnoozeAt: null,
        viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 1 },
      }, { updatedAt: nowMs });
      fixture.location = { pathname: "/DEMO/decisions", search: "" };
  fixture.coordinatorWorkspaceEnabled = true;
      await act(async () => {
        root.render(
          <QueryClientProvider client={navClient}>
            <SidebarAndDecisions onDecisions={true} view="mine" />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(3));
      expect((navClient.getQueryData(summaryKey) as { deskBadgeCount?: number } | undefined)?.deskBadgeCount).toBe(1);
      expect(fixture.summary).not.toHaveBeenCalled();

      // 5. Cold off-surface Sidebar badge fetches lightweight /attention/summary (with AbortSignal)
      //    and NEVER fetches the full /attention?all=true&view=mine feed.
      const offSurfaceClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      fixture.list.mockClear();
      fixture.summary.mockClear();
      fixture.location = { pathname: "/DEMO/dashboard", search: "" };
      await act(async () => {
        root.render(
          <QueryClientProvider client={offSurfaceClient}>
            <SidebarAndDecisions key="off-surface" onDecisions={false} />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("7"));
      expect(fixture.summary).toHaveBeenCalledTimes(1);
      expect(fixture.summary.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(fixture.list).not.toHaveBeenCalled();

      // 6. In the classic workspace (coordinatorWorkspaceEnabled === false), /issues?view=needs_attention
      //    does not mount CoordinatorTasks/taskIndex, so summary stays enabled and refreshes the badge.
      const classicTasksClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      fixture.coordinatorWorkspaceEnabled = false;
      fixture.list.mockClear();
      fixture.summary.mockClear();
      fixture.location = { pathname: "/DEMO/issues", search: "?view=needs_attention" };
      await act(async () => {
        root.render(
          <QueryClientProvider client={classicTasksClient}>
            <SidebarAndDecisions key="classic-tasks" onDecisions={false} />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("7"));
      expect(fixture.summary).toHaveBeenCalledTimes(1);
      expect(fixture.list).not.toHaveBeenCalled();

      // 7. Same-generation seeding from a view-filtered feed preserves totalCount & countsBySourceKind
      //    populated by a prior view=all or /attention/summary read while advancing dataUpdatedAt.
      const mergeClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      seedSharedAttentionSummaryCache(
        mergeClient,
        "company",
        "scott",
        {
          companyId: "company",
          generatedAt: "2026-12-15T12:10:00.000Z",
          deskBadgeCount: 2,
          viewCounts: { mine: 2, unassigned: 1, company: 0, archived: 0, all: 3 },
          totalCount: 3,
          countsBySourceKind: { approval: 2, decision: 1 } as SharedAttentionSummaryCounts["countsBySourceKind"],
        },
        nowMs,
      );
      seedSharedAttentionSummaryCache(
        mergeClient,
        "company",
        "scott",
        {
          companyId: "company",
          generatedAt: "2026-12-15T12:10:00.000Z",
          deskBadgeCount: 2,
          viewCounts: { mine: 2, unassigned: 1, company: 0, archived: 0, all: 3 },
        },
        nowMs + 25_000,
      );
      expect(mergeClient.getQueryData(summaryKey)).toEqual({
        companyId: "company",
        generatedAt: "2026-12-15T12:10:00.000Z",
        deskBadgeCount: 2,
        viewCounts: { mine: 2, unassigned: 1, company: 0, archived: 0, all: 3 },
        totalCount: 3,
        countsBySourceKind: { approval: 2, decision: 1 },
      });
      expect(mergeClient.getQueryState(summaryKey)?.dataUpdatedAt).toBe(nowMs + 25_000);
    } finally {
      fixture.coordinatorWorkspaceEnabled = true;
      dateNowSpy.mockRestore();
    }
  });

  it("polls lightweight /attention/summary every 60s off-surface when refetchInterval is configured without calling full feed", async () => {
    vi.useFakeTimers();
    const pollClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fixture.summary.mockResolvedValue({
      companyId: "company",
      generatedAt: "2026-12-15T12:00:00.000Z",
      totalCount: 2,
      deskBadgeCount: 2,
      waitingCount: 0,
      nextSnoozeAt: null,
      viewCounts: { mine: 2, unassigned: 0, company: 0, archived: 0, all: 2 },
      countsBySourceKind: {},
    });

    function PollingSidebarBadge() {
      const badge = useCoordinatorAttentionCount("company", true, { refetchInterval: 60_000 });
      return <span data-badge>{badge}</span>;
    }

    try {
      fixture.location = { pathname: "/DEMO/dashboard", search: "" };
      await act(async () => {
        root.render(
          <QueryClientProvider client={pollClient}>
            <PollingSidebarBadge />
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
      expect(fixture.summary).toHaveBeenCalledTimes(1);
      expect(fixture.list).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fixture.summary).toHaveBeenCalledTimes(2);
      expect(fixture.list).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
