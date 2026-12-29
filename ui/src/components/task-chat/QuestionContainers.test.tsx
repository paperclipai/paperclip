// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QuestionForm } from "./QuestionForm";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import {
  answeredAskUserQuestionsInteraction,
  pendingAskUserQuestionsInteraction,
} from "@/fixtures/issueThreadInteractionFixtures";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleQuestionSet: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  title: "Confirm task-page Tasks panel plan",
  description: "Choose how to show related tasks on a task page.",
  questions: [
    {
      id: "empty-state",
      prompt: "Should the side panel launcher show Tasks when a task has 0 related tasks?",
      answerMode: "single_select",
      required: true,
      options: [
        {
          id: "keep",
          label: "Keep Tasks visible with empty state",
          description: "Always show Tasks in the side panel launcher.",
          recommended: true,
        },
        {
          id: "hide",
          label: "Hide Tasks when 0 related tasks exist",
        },
      ],
      customAnswer: { enabled: true, label: "Other" },
    },
    {
      id: "groups",
      prompt: "Which groups should appear?",
      answerMode: "multi_select",
      required: true,
      options: [
        { id: "subtasks", label: "Direct subtasks" },
        { id: "parent", label: "Parent task" },
      ],
      customAnswer: { enabled: true, label: "Other" },
    },
  ],
};

describe("Question container flattening and control alignment", () => {
  const roots: Root[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = "";
  });

  function renderInTree(node: React.ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>{node}</MemoryRouter>
            </QueryClientProvider>
          </TooltipProvider>
        </ThemeProvider>,
      );
    });
    return host;
  }

  it("does not wrap QuestionForm decision presentation in a nested NeedsYouPanel", () => {
    const host = renderInTree(
      <QuestionForm
        id="decision-q"
        presentation="decision"
        questionSet={sampleQuestionSet}
        onSubmit={() => undefined}
      />,
    );

    expect(host.querySelector("[data-needs-you-panel]")).toBeNull();
    expect(host.querySelectorAll('[role="radio"]').length).toBe(3);
  });

  it("centers radio and checkbox indicators inside an h-5 first-line alignment slot", () => {
    const host = renderInTree(
      <QuestionForm
        id="align-q"
        presentation="decision"
        questionSet={sampleQuestionSet}
        onSubmit={() => undefined}
      />,
    );

    const radios = Array.from(host.querySelectorAll<HTMLElement>('[role="radio"]'));
    expect(radios.length).toBe(3);
    for (const radio of radios) {
      const slot = radio.firstElementChild as HTMLElement | null;
      expect(slot?.getAttribute("aria-hidden")).toBe("true");
      expect(slot?.className).toContain("h-5");
      expect(slot?.className).toContain("items-center");
      const indicator = slot?.firstElementChild as HTMLElement | null;
      expect(indicator?.className).toContain("h-4");
      expect(indicator?.className).toContain("w-4");
      expect(indicator?.className).toContain("rounded-full");
    }
  });

  it("flattens legacy AskUserQuestionsCard in coordinator-decision presentation without nesting questions inside NeedsYouPanel", () => {
    const host = renderInTree(
      <IssueThreadInteractionCard
        interaction={pendingAskUserQuestionsInteraction}
        presentationVariant="coordinator-decision"
        onSubmitInteractionAnswers={() => undefined}
      />,
    );

    expect(host.querySelector("[data-needs-you-panel]")).toBeNull();
    const radios = Array.from(host.querySelectorAll<HTMLElement>('[role="radio"]'));
    expect(radios.length).toBeGreaterThan(0);
    for (const radio of radios) {
      const slot = radio.firstElementChild as HTMLElement | null;
      expect(slot?.className).toContain("h-5");
      expect(slot?.className).toContain("items-center");
    }
  });

  it("flattens legacy AskUserQuestionsCard in default presentation without nested rounded-2xl card borders", () => {
    const pendingHost = renderInTree(
      <IssueThreadInteractionCard
        interaction={pendingAskUserQuestionsInteraction}
        onSubmitInteractionAnswers={() => undefined}
      />,
    );
    const questionBlocks = Array.from(
      pendingHost.querySelectorAll<HTMLElement>("[data-question-index]"),
    );
    expect(questionBlocks.length).toBeGreaterThan(0);
    for (const block of questionBlocks) {
      expect(block.className).not.toContain("rounded-2xl");
      expect(block.className).not.toContain("bg-card");
    }

    const answeredHost = renderInTree(
      <IssueThreadInteractionCard interaction={answeredAskUserQuestionsInteraction} />,
    );
    expect(answeredHost.querySelector(".rounded-2xl.bg-card")).toBeNull();
  });
});
