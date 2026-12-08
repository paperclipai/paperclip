// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const listInteractionsMock = vi.fn();

vi.mock("../api/issues", () => ({
  issuesApi: {
    listInteractions: (...args: unknown[]) => listInteractionsMock(...args),
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    respondToInteraction: vi.fn(),
    submitInteractionVerdicts: vi.fn(),
  },
}));

vi.mock("./AttentionCloseMenu", () => ({
  useAttentionActionConfirmation: () => async () => {},
}));

vi.mock("./IssueThreadInteractionCard", () => ({
  IssueThreadInteractionCard: ({ interaction }: { interaction: IssueThreadInteraction }) => (
    <div data-testid="interaction-card">{interaction.title ?? interaction.id}:{interaction.status}</div>
  ),
}));

import { AttentionInteractionResolver } from "./AttentionInteractionResolver";

const QUESTION_INTERACTION: IssueThreadInteraction = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: "22222222-2222-4222-8222-222222222222",
  issueId: "33333333-3333-4333-8333-333333333333",
  kind: "ask_user_questions",
  status: "pending",
  title: "Choose rollout strategy",
  summary: null,
  continuationPolicy: "wake_assignee",
  requestedResolverPolicy: "human_only",
  effectiveResolverPolicy: "human_only",
  resolverPolicy: "human_only",
  legacyResolverPolicyAliases: { requested: null, effective: null },
  resolverPolicyProvenance: "explicit",
  effectiveResolverPolicySource: "requested",
  addresseeAgentId: null,
  addresseeUserId: "user-1",
  createdByAgentId: null,
  createdByUserId: null,
  sourceRunId: null,
  sourceCommentId: null,
  resolvedByAgentId: null,
  resolvedByUserId: null,
  resolvedAt: null,
  dismissedAt: null,
  dismissedByUserId: null,
  payload: {
    version: 1,
    questions: [
      {
        id: "q1",
        prompt: "Which rollout?",
        selectionMode: "single",
        options: [{ id: "a", label: "Canary" }],
      },
    ],
  },
  result: null,
  createdAt: new Date("2026-12-04T15:00:00Z"),
  updatedAt: new Date("2026-12-04T15:00:00Z"),
};

describe("AttentionInteractionResolver initialInteraction", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    listInteractionsMock.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders immediately from initialInteraction without fetching listInteractions and prefers cache updates", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AttentionInteractionResolver
            companyId={QUESTION_INTERACTION.companyId}
            issueId={QUESTION_INTERACTION.issueId}
            interactionId={QUESTION_INTERACTION.id}
            initialInteraction={QUESTION_INTERACTION}
          />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="interaction-card"]')?.textContent).toBe("Choose rollout strategy:pending");
    expect(listInteractionsMock).not.toHaveBeenCalled();

    const answered: IssueThreadInteraction = {
      ...QUESTION_INTERACTION,
      status: "answered",
      resolvedByUserId: "user-1",
      resolvedAt: new Date("2026-12-04T15:05:00Z"),
    };
    await act(async () => {
      queryClient.setQueryData(queryKeys.issues.interactions(QUESTION_INTERACTION.issueId), [answered]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[data-testid="interaction-card"]')?.textContent).toBe("Choose rollout strategy:answered");
  });

  it("still renders initialInteraction when the shared interactions query holds a stale cached error", async () => {
    listInteractionsMock.mockRejectedValueOnce(new Error("previous fetch failed"));
    await queryClient.prefetchQuery({
      queryKey: queryKeys.issues.interactions(QUESTION_INTERACTION.issueId),
      queryFn: () => listInteractionsMock(QUESTION_INTERACTION.issueId),
    }).catch(() => {});
    listInteractionsMock.mockReset();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AttentionInteractionResolver
            companyId={QUESTION_INTERACTION.companyId}
            issueId={QUESTION_INTERACTION.issueId}
            interactionId={QUESTION_INTERACTION.id}
            initialInteraction={QUESTION_INTERACTION}
          />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="interaction-card"]')?.textContent).toBe("Choose rollout strategy:pending");
    expect(listInteractionsMock).not.toHaveBeenCalled();
  });

  it("prefers refreshed initialInteraction over an invalidated stale cached interaction", async () => {
    const staleCached: IssueThreadInteraction = {
      ...QUESTION_INTERACTION,
      title: "Stale pending approval",
    };
    queryClient.setQueryData(queryKeys.issues.interactions(QUESTION_INTERACTION.issueId), [staleCached]);
    await queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(QUESTION_INTERACTION.issueId) });

    const refreshedInitial: IssueThreadInteraction = {
      ...QUESTION_INTERACTION,
      title: "Refreshed approved state",
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AttentionInteractionResolver
            companyId={QUESTION_INTERACTION.companyId}
            issueId={QUESTION_INTERACTION.issueId}
            interactionId={QUESTION_INTERACTION.id}
            initialInteraction={refreshedInitial}
          />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="interaction-card"]')?.textContent).toBe("Refreshed approved state:pending");
  });
});
