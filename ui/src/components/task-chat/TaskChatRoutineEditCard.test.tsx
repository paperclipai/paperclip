// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routinesApi } from "@/api/routines";
import { ToastProvider } from "@/context/ToastContext";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { saveDiffLineWrap } from "@/lib/diff-line-wrap";

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    Link: actual.Link,
  };
});
import {
  RoutineEditDiffCard,
  RoutineEditNoticeCard,
  TaskChatRoutineEditCard,
} from "./TaskChatRoutineEditCard";
import type { RoutineEditDiffCardData, TaskChatRoutineEditItem } from "./routine-edit-items";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeCardData(overrides: Partial<RoutineEditDiffCardData> = {}): RoutineEditDiffCardData {
  return {
    id: "card-1",
    kind: "updated",
    routineId: "routine-1",
    routineTitle: "Hourly pull request follow-up",
    routineHref: "/routines/routine-1",
    historyHref: "/routines/routine-1?tab=history",
    cadenceSummary: "Every hour",
    statusLabel: "Active",
    fromRevisionId: "rev-19",
    fromRevisionNumber: 19,
    toRevisionId: "rev-20",
    toRevisionNumber: 20,
    actorName: "Codie",
    timestamp: "6:47 AM",
    fieldChanges: [
      {
        key: "schedule",
        label: "Schedule",
        kind: "schedule",
        before: "Every hour",
        after: "Weekdays at 9:00 AM",
        detail: "0 9 * * 1-5",
      },
    ],
    beforeInstructions: "Review open PRs.\nEligible PRs: any open PR.",
    afterInstructions: "Review open PRs.\nEligible PRs: ONLY cryppadotta PRs.",
    canRestore: true,
    restoreWarnings: [],
    ...overrides,
  };
}

describe("TaskChatRoutineEditCard", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.diffLineWrap);
    saveDiffLineWrap(false);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.diffLineWrap);
    vi.restoreAllMocks();
  });

  function renderWithProviders(node: React.ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <MemoryRouter>{node}</MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    return queryClient;
  }

  it("renders structured field changes and instructions diff", () => {
    renderWithProviders(<RoutineEditDiffCard data={makeCardData()} />);
    expect(container.textContent).toContain("Routine updated · rev 19 → 20");
    expect(container.textContent).toContain("Hourly pull request follow-up");
    expect(container.textContent).toContain("Weekdays at 9:00 AM");
    expect(container.textContent).toContain("ONLY cryppadotta PRs");
    expect(container.querySelector('[data-testid="routine-edit-field-changes"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="routine-edit-instructions-diff"]')).not.toBeNull();
  });

  it("hides Undo and shows superseded indicator when newer revisions exist", () => {
    renderWithProviders(
      <RoutineEditDiffCard
        data={makeCardData({ supersededByRevisionNumber: 22 })}
      />,
    );
    expect(container.textContent).toContain("Superseded by rev 22");
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.some((b) => b.textContent?.trim() === "Undo")).toBe(false);
  });

  it("calls routinesApi.restoreRevision on inline Undo confirmation and invalidates caches", async () => {
    const restoreSpy = vi.spyOn(routinesApi, "restoreRevision").mockResolvedValue({
      routine: { id: "routine-1" } as never,
      revision: { id: "rev-21", revisionNumber: 21 } as never,
      restoredFromRevisionId: "rev-19",
      restoredFromRevisionNumber: 19,
      secretMaterials: [],
    });

    const item: TaskChatRoutineEditItem = {
      id: "item-1",
      kind: "routine_edit",
      timestamp: "2026-12-22T12:00:00Z",
      routineId: "routine-1",
      presentation: { variant: "diff", card: makeCardData() },
    };

    const queryClient = renderWithProviders(
      <TaskChatRoutineEditCard item={item} companyId="company-1" />,
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const undoButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Undo",
    );
    expect(undoButton).toBeTruthy();

    act(() => {
      undoButton!.click();
    });
    expect(container.querySelector('[data-testid="routine-edit-undo-confirm"]')).not.toBeNull();

    const confirmButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Restore rev 19"),
    );
    expect(confirmButton).toBeTruthy();

    await act(async () => {
      confirmButton!.click();
    });

    expect(restoreSpy).toHaveBeenCalledWith("routine-1", "rev-19", {
      changeSummary: "Restored revision 19 from chat",
      expectedLatestRevisionId: "rev-20",
    });
    expect(invalidateSpy).toHaveBeenCalled();
    expect(container.textContent).toContain("Restored rev 19 as rev 21");
  });

  it("displays recreated webhook credentials inline after restore", async () => {
    vi.spyOn(routinesApi, "restoreRevision").mockResolvedValue({
      routine: { id: "routine-1" } as never,
      revision: { id: "rev-21", revisionNumber: 21 } as never,
      restoredFromRevisionId: "rev-19",
      restoredFromRevisionNumber: 19,
      secretMaterials: [
        {
          triggerId: "trig-1",
          webhookUrl: "https://example.test/webhooks/abc123",
          webhookSecret: "whsec_new_secret_123",
        },
      ],
    });

    const item: TaskChatRoutineEditItem = {
      id: "item-1",
      kind: "routine_edit",
      timestamp: "2026-12-22T12:00:00Z",
      routineId: "routine-1",
      presentation: { variant: "diff", card: makeCardData() },
    };

    renderWithProviders(<TaskChatRoutineEditCard item={item} companyId="company-1" />);

    const undoButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Undo",
    );
    act(() => {
      undoButton!.click();
    });

    const confirmButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Restore rev 19"),
    );
    await act(async () => {
      confirmButton!.click();
    });

    const secretsPanel = container.querySelector('[data-testid="routine-edit-restored-webhook-secrets"]');
    expect(secretsPanel).not.toBeNull();
    expect(secretsPanel?.textContent).toContain("https://example.test/webhooks/abc123");
    expect(secretsPanel?.textContent).toContain("whsec_new_secret_123");
  });

  it("renders restricted, deleted, and retryable error notice cards", () => {
    const onRetry = vi.fn();
    renderWithProviders(
      <RoutineEditNoticeCard
        notice={{
          kind: "error",
          routineTitle: "Payroll sync",
          revisionNumber: 4,
          message: "Couldn't load this routine edit diff.",
          onRetry,
        }}
      />,
    );
    expect(container.querySelector('[data-testid="chat-routine-edit-notice"]')).not.toBeNull();
    expect(container.textContent).toContain("Payroll sync");
    expect(container.textContent).toContain("rev 4");
    const retryButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryButton).toBeTruthy();
    act(() => {
      retryButton!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("toggles line wrap on the instructions diff and remembers the preference client-side", () => {
    renderWithProviders(<RoutineEditDiffCard data={makeCardData()} />);

    const toggles = container.querySelectorAll<HTMLButtonElement>('[data-testid="diff-line-wrap-toggle"]');
    expect(toggles).toHaveLength(1);
    const wrapButton = toggles[0]!;
    const diffView = container.querySelector('[data-testid="task-chat-diff-view"]');
    expect(wrapButton.getAttribute("aria-pressed")).toBe("false");
    expect(diffView?.getAttribute("data-wrap-lines")).toBe("false");

    act(() => {
      wrapButton.click();
    });

    expect(wrapButton.getAttribute("aria-pressed")).toBe("true");
    expect(diffView?.getAttribute("data-wrap-lines")).toBe("true");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.diffLineWrap)).toBe("true");
  });
});
