// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import type { DecisionHistoryItem } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CompanyProvider } from "@/context/CompanyContext";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { QuestionForm } from "@/components/task-chat/QuestionForm";
import { TaskChatCompactInteractionCard } from "@/components/task-chat/TaskChatCompactInteractionCard";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import { CoordinatorInteractionReceipt } from "@/components/coordinator/CoordinatorInteractionReceipt";
import { CoordinatorDecisionReceipt } from "@/components/coordinator/CoordinatorDecisionReceipt";
import {
  INTERACTION_CELEBRATION_DURATION_MS,
  INTERACTION_CELEBRATION_TTL_MS,
  clearInteractionCelebration,
  isInteractionRecentlyCelebrated,
  markInteractionCelebrated,
} from "./interaction-celebration";
import {
  acceptedRequestConfirmationInteraction,
  answeredAskUserQuestionsInteraction,
  pendingAskUserQuestionsInteraction,
  pendingRequestConfirmationInteraction,
} from "@/fixtures/issueThreadInteractionFixtures";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockReducedMotion(matches: boolean) {
  const listeners = new Set<() => void>();
  const mediaQuery = {
    matches,
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  };
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn(() => mediaQuery),
  });
  return {
    setMatches(next: boolean) {
      mediaQuery.matches = next;
      for (const listener of listeners) listener();
    },
  };
}

const multiStepQuestionSet: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  title: "Release preferences",
  questions: [
    {
      id: "channel",
      prompt: "Which release channel?",
      answerMode: "single_select",
      required: true,
      options: [
        { id: "canary", label: "Canary" },
        { id: "stable", label: "Stable", recommended: true },
      ],
    },
    {
      id: "notify",
      prompt: "Notify team in Slack?",
      answerMode: "single_select",
      required: true,
      options: [
        { id: "yes", label: "Yes, post summary" },
        { id: "no", label: "No, keep quiet" },
      ],
    },
  ],
};

describe("Interaction celebratory micro-animations", () => {
  const roots: Root[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    clearInteractionCelebration();
    mockReducedMotion(false);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = "";
    clearInteractionCelebration();
    vi.useRealTimers();
  });

  function renderInApp(node: React.ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.companies.all, []);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ThemeProvider>
              <CompanyProvider>
                <TooltipProvider>{node}</TooltipProvider>
              </CompanyProvider>
            </ThemeProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    return { host, root };
  }

  it("animates option selection, directional page stepping, and submit celebration in QuestionForm", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { host } = renderInApp(
      <QuestionForm
        id="q-celebrate-1"
        questionSet={multiStepQuestionSet}
        onSubmit={onSubmit}
      />,
    );

    const stableOption = host.querySelector<HTMLElement>("#q-celebrate-1-channel-stable")!;
    expect(stableOption.getAttribute("data-selected")).toBe("false");
    act(() => {
      stableOption.click();
    });
    expect(stableOption.getAttribute("data-selected")).toBe("true");
    expect(stableOption.querySelector('.tc-option-indicator[data-selected="true"]')).not.toBeNull();

    // Step forward -> next direction
    const nextButton = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Next",
    )!;
    act(() => {
      nextButton.click();
    });
    expect(host.querySelector(".tc-question-page")?.getAttribute("data-direction")).toBe("next");

    // Step backward -> prev direction
    const prevButton = host.querySelector<HTMLButtonElement>('button[aria-label="Previous question"]')!;
    act(() => {
      prevButton.click();
    });
    expect(host.querySelector(".tc-question-page")?.getAttribute("data-direction")).toBe("prev");

    // Step forward again, pick option, and submit
    act(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Next question"]')!.click();
    });
    act(() => {
      host.querySelector<HTMLElement>("#q-celebrate-1-notify-yes")!.click();
    });

    const submitButton = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Submit answers"),
    )!;
    await act(async () => {
      submitButton.click();
      await Promise.resolve();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(isInteractionRecentlyCelebrated("q-celebrate-1")).toBe(true);
    expect(host.querySelector('[data-interaction-celebration-overlay="true"]')).toBeNull();
    expect(host.querySelector('[data-interaction-celebration-burst="true"]')).not.toBeNull();
    expect(submitButton.getAttribute("data-celebrating")).toBe("true");

    // Celebration settles cleanly after duration
    act(() => {
      vi.advanceTimersByTime(INTERACTION_CELEBRATION_DURATION_MS + 50);
    });
    expect(host.querySelector('[data-interaction-celebration-burst="true"]')).toBeNull();
    expect(submitButton.getAttribute("data-celebrating")).toBeNull();
  });

  it("triggers celebratory feedback when approving a confirmation card and carries it into the compact receipt", async () => {
    const onAccept = vi.fn().mockResolvedValue(undefined);
    const { host } = renderInApp(
      <TaskChatCompactInteractionCard
        interaction={pendingRequestConfirmationInteraction}
        presentation="takeover"
        onAcceptInteraction={onAccept}
      />,
    );

    const approveButton = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Approve"),
    )!;
    await act(async () => {
      approveButton.click();
      await Promise.resolve();
    });

    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(isInteractionRecentlyCelebrated(pendingRequestConfirmationInteraction.id)).toBe(true);
    expect(host.querySelector('[data-interaction-celebration-overlay="true"]')).toBeNull();
    expect(host.querySelector('[data-interaction-celebration-burst="true"]')).not.toBeNull();

    // Now render the resolved timeline receipt for the same interaction id
    const resolved = {
      ...acceptedRequestConfirmationInteraction,
      id: pendingRequestConfirmationInteraction.id,
    };
    const { host: receiptHost } = renderInApp(
      <CoordinatorInteractionReceipt interaction={resolved} />,
    );
    expect(receiptHost.querySelector('[data-testid="coordinator-decision-receipt"]')?.getAttribute("data-celebrating")).toBe("true");
    const receiptBurst = receiptHost.querySelector('[data-interaction-celebration-burst="true"]');
    expect(receiptBurst).not.toBeNull();
    expect(receiptBurst?.getAttribute("data-celebration-variant")).toBe("badge");
    expect(receiptHost.querySelector('[data-interaction-celebration-overlay="true"]')).toBeNull();
  });

  it("does not replay celebration for historical receipts loaded without a fresh user action", () => {
    const { host } = renderInApp(
      <CoordinatorInteractionReceipt interaction={answeredAskUserQuestionsInteraction} />,
    );
    expect(host.querySelector('[data-testid="coordinator-decision-receipt"]')?.getAttribute("data-celebrating")).toBeNull();
    expect(host.querySelector('[data-interaction-celebration-burst="true"]')).toBeNull();
    expect(host.querySelector('[data-interaction-celebration-overlay="true"]')).toBeNull();
  });

  it("celebrates freshly resolved inbox CoordinatorDecisionReceipt and respects prefers-reduced-motion", () => {
    const receiptItem: DecisionHistoryItem = {
      id: "issue_thread_interaction:inbox-dec-1",
      sourceKind: "issue_thread_interaction",
      sourceId: "inbox-dec-1",
      issueId: "issue-1",
      issueIdentifier: "PAP-100",
      issueTitle: "Deploy release",
      agentId: null,
      agentName: "Release Bot",
      projectId: null,
      projectName: null,
      title: "Approve production deploy?",
      outcome: "accepted",
      label: "Approved",
      resolvedAt: new Date().toISOString(),
      resolvedByUserId: "user-1",
      resolvedByAgentId: null,
      href: "/issues/issue-1",
      target: null,
    };

    markInteractionCelebrated("inbox-dec-1");
    const { host } = renderInApp(<CoordinatorDecisionReceipt item={receiptItem} />);
    expect(host.querySelector('[data-decision-history-item]')?.getAttribute("data-celebrating")).toBe("true");
    expect(host.querySelector('[data-interaction-celebration-burst="true"]')).not.toBeNull();

    // Now test prefers-reduced-motion: reduce
    clearInteractionCelebration();
    mockReducedMotion(true);
    markInteractionCelebrated("inbox-dec-2");
    expect(isInteractionRecentlyCelebrated("inbox-dec-2")).toBe(false);

    const { host: reducedHost } = renderInApp(
      <CoordinatorDecisionReceipt item={{ ...receiptItem, sourceId: "inbox-dec-2", id: "issue_thread_interaction:inbox-dec-2" }} />,
    );
    expect(reducedHost.querySelector('[data-decision-history-item]')?.getAttribute("data-celebrating")).toBeNull();
    expect(reducedHost.querySelector('[data-interaction-celebration-burst="true"]')).toBeNull();
  });

  it("slides forward when skipping an optional question after navigating backward", () => {
    const optionalMultiStep: PaperclipQuestionSet = {
      schema: "paperclip.question_set.v1",
      title: "Optional preferences",
      questions: [
        {
          id: "q1",
          prompt: "First optional question?",
          answerMode: "single_select",
          required: false,
          options: [{ id: "a", label: "Option A" }],
        },
        {
          id: "q2",
          prompt: "Second optional question?",
          answerMode: "single_select",
          required: false,
          options: [{ id: "b", label: "Option B" }],
        },
      ],
    };
    const { host } = renderInApp(
      <QuestionForm
        id="q-skip-dir"
        questionSet={optionalMultiStep}
        onSubmit={vi.fn()}
      />,
    );

    // Go forward then back so pageDirection is "prev"
    act(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Next question"]')!.click();
    });
    act(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Previous question"]')!.click();
    });
    expect(host.querySelector(".tc-question-page")?.getAttribute("data-direction")).toBe("prev");

    // Clicking Skip should advance forward with data-direction="next"
    const skipButton = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Skip",
    )!;
    act(() => {
      skipButton.click();
    });
    expect(host.querySelector(".tc-question-page")?.getAttribute("data-direction")).toBe("next");
  });

  it("does not crash when a mounted IssueThreadInteractionCard becomes hidden as superseded", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.companies.all, []);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const wrap = (node: React.ReactNode) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ThemeProvider>
            <CompanyProvider>
              <TooltipProvider>{node}</TooltipProvider>
            </CompanyProvider>
          </ThemeProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );

    act(() => {
      root.render(wrap(<IssueThreadInteractionCard interaction={pendingAskUserQuestionsInteraction} />));
    });
    expect(host.textContent).not.toBe("");

    const superseded = {
      ...pendingAskUserQuestionsInteraction,
      status: "expired" as const,
      result: {
        version: 1 as const,
        answers: [],
        expirationReason: "superseded_by_newer_interaction" as const,
        supersededByInteractionId: "interaction-newer",
        summaryMarkdown: null,
      },
    };
    act(() => {
      root.render(wrap(<IssueThreadInteractionCard interaction={superseded} />));
    });
    expect(host.innerHTML).toBe("");
  });

  // The answered receipt that the live update shows, next to the form that submits the answers.
  function answerFlow(onSubmit: () => Promise<void>) {
    const answered = answeredAskUserQuestionsInteraction;
    const oneQuestion = { ...multiStepQuestionSet, questions: multiStepQuestionSet.questions.slice(0, 1) };
    const form = renderInApp(<QuestionForm id={answered.id} questionSet={oneQuestion} onSubmit={onSubmit} />).host;
    act(() => form.querySelector<HTMLElement>(`#${answered.id}-channel-stable`)!.click());
    return {
      submit: () => act(async () => {
        Array.from(form.querySelectorAll("button")).find(button => button.textContent?.includes("Submit answers"))!.click();
        await Promise.resolve();
      }),
      showReceipts: () => [
        renderInApp(<CoordinatorInteractionReceipt interaction={answered} />).host,
        renderInApp(<TaskChatCompactInteractionCard interaction={answered} />).host,
      ],
    };
  }
  const playing = (host: HTMLElement) => host.querySelector('[data-interaction-celebration-burst="true"]') !== null;
  const check = (host: HTMLElement) => host.querySelector(".interaction-celebrate-icon-slot.size-5 .interaction-success-check");

  it("shows the receipt with its check when the live update arrives before the submit response, and never restarts it", async () => {
    let respond!: () => void;
    const flow = answerFlow(() => new Promise<void>((resolve) => { respond = resolve; }));
    await flow.submit();
    // A slow save must not outlive the celebration.
    act(() => vi.advanceTimersByTime(INTERACTION_CELEBRATION_TTL_MS * 2));
    const receipts = flow.showReceipts();
    expect(receipts.map(playing)).toEqual([true, true]);
    const checks = receipts.map(check);
    expect(checks.every(Boolean)).toBe(true);

    act(() => vi.advanceTimersByTime(INTERACTION_CELEBRATION_DURATION_MS));
    expect(receipts.map(playing)).toEqual([false, false]);
    // The same element stays in the same slot: it settles, it does not blink out.
    expect(receipts.map(check)).toEqual(checks);

    await act(async () => { respond(); await Promise.resolve(); });
    expect(receipts.map(playing)).toEqual([false, false]);
    expect(flow.showReceipts().map(playing)).toEqual([false, false]);
  });

  it("plays the check once when the submit response arrives before the receipt", async () => {
    const flow = answerFlow(async () => {});
    await flow.submit();
    const receipts = flow.showReceipts();
    expect(receipts.map(playing)).toEqual([true, true]);
    act(() => vi.advanceTimersByTime(INTERACTION_CELEBRATION_DURATION_MS));
    expect(receipts.map(playing)).toEqual([false, false]);
    expect(receipts.map(check).every(Boolean)).toBe(true);
  });

  it("does not celebrate a receipt after the submit failed", async () => {
    const flow = answerFlow(async () => { throw new Error("offline"); });
    await flow.submit();
    expect(isInteractionRecentlyCelebrated(answeredAskUserQuestionsInteraction.id)).toBe(false);
    expect(flow.showReceipts().map(playing)).toEqual([false, false]);
  });

  it("goes straight to the final check with reduced motion", async () => {
    mockReducedMotion(true);
    const flow = answerFlow(async () => {});
    await flow.submit();
    const receipts = flow.showReceipts();
    expect(receipts.map(playing)).toEqual([false, false]);
    expect(receipts.map(check).every(Boolean)).toBe(true);
  });

  it("does not start on a receipt that already shows, and uses CSS tokens without inline spark styles", () => {
    const render = () => renderInApp(<CoordinatorInteractionReceipt interaction={answeredAskUserQuestionsInteraction} />).host;
    const showing = render();
    act(() => markInteractionCelebrated(answeredAskUserQuestionsInteraction.id));
    expect(playing(showing)).toBe(false);

    const sparks = render().querySelectorAll<HTMLElement>(".interaction-celebrate-spark");
    expect(sparks.length).toBe(8);
    for (const spark of sparks) {
      expect(spark.getAttribute("style")).toBeNull();
      expect(spark.getAttribute("data-spark-index")).not.toBeNull();
    }
  });
});
