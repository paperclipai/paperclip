// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueThreadInteraction } from "@paperclipai/shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirmActionMock = vi.fn(async () => {});

vi.mock("../api/issues", () => ({
  issuesApi: {
    listInteractions: vi.fn(),
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    respondToInteraction: vi.fn(),
    submitInteractionVerdicts: vi.fn(),
  },
}));

vi.mock("./AttentionCloseMenu", () => ({
  useAttentionActionConfirmation: () => confirmActionMock,
}));

// A stand-in card with one action footer, like every real decision card.
vi.mock("./IssueThreadInteractionCard", async () => {
  const { DecisionCardFooter } = await import("./DecisionCardFooter");
  return {
    IssueThreadInteractionCard: ({ interaction, onAcceptInteraction }: {
      interaction: IssueThreadInteraction;
      onAcceptInteraction: (target: IssueThreadInteraction) => Promise<void>;
    }) => (
      <DecisionCardFooter>
        <button type="button" onClick={() => void onAcceptInteraction(interaction).catch(() => {})}>Confirm</button>
      </DecisionCardFooter>
    ),
  };
});

import { issuesApi } from "../api/issues";
import { AttentionInteractionResolver } from "./AttentionInteractionResolver";

const CONFIRMATION = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: "22222222-2222-4222-8222-222222222222",
  issueId: "33333333-3333-4333-8333-333333333333",
  kind: "request_confirmation",
  status: "pending",
  title: "Upload the screenshot again",
  continuationPolicy: "wake_assignee",
  payload: { version: 1, prompt: "Upload the screenshot again" },
  result: null,
  createdAt: new Date("2026-12-06T12:00:00Z"),
  updatedAt: new Date("2026-12-06T12:00:00Z"),
} as unknown as IssueThreadInteraction;

describe("AttentionInteractionResolver Cancel…", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    confirmActionMock.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(interaction: IssueThreadInteraction, onCancelRequest?: (reason: string) => Promise<void>) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AttentionInteractionResolver
            companyId={interaction.companyId}
            issueId={interaction.issueId}
            interactionId={interaction.id}
            initialInteraction={interaction}
            onCancelRequest={onCancelRequest}
          />
        </QueryClientProvider>,
      );
    });
  }

  const cancelButton = () => container.querySelector<HTMLButtonElement>("[data-decision-cancel]");

  it("asks the for-someone-else confirmation, then runs the caller's close with the note", async () => {
    const order: string[] = [];
    confirmActionMock.mockImplementation(async () => { order.push("confirm"); });
    const onCancelRequest = vi.fn(async () => { order.push("close"); });
    await render(CONFIRMATION, onCancelRequest);

    await act(async () => cancelButton()!.click());
    const submit = [...container.querySelectorAll("button")].find(button => button.textContent === "Cancel request")!;
    await act(async () => submit.click());

    expect(onCancelRequest).toHaveBeenCalledWith("");
    expect(order).toEqual(["confirm", "close"]);
  });

  it("holds Cancel… while the card's own answer is sending", async () => {
    let finishAccept!: () => void;
    vi.mocked(issuesApi.acceptInteraction).mockImplementation(
      () => new Promise(resolve => { finishAccept = () => resolve(CONFIRMATION as never); }),
    );
    await render(CONFIRMATION, vi.fn(async () => {}));

    // React Query publishes a mutation's state on a later macrotask.
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    const confirm = [...container.querySelectorAll("button")].find(button => button.textContent === "Confirm")!;
    await act(async () => { confirm.click(); await settle(); });
    expect(cancelButton()!.disabled).toBe(true);

    await act(async () => { finishAccept(); await settle(); });
    expect(cancelButton()!.disabled).toBe(false);
  });

  it("offers Cancel… only on a pending request whose caller can close it", async () => {
    await render(CONFIRMATION);
    expect(cancelButton()).toBeNull();

    await render({ ...CONFIRMATION, status: "accepted" } as IssueThreadInteraction, vi.fn(async () => {}));
    expect(cancelButton()).toBeNull();

    await render(CONFIRMATION, vi.fn(async () => {}));
    expect(cancelButton()?.textContent).toBe("Cancel…");
  });
});
