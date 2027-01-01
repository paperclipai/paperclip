// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@/context/ThemeContext";
import { CompanyProvider } from "@/context/CompanyContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { QuestionForm } from "./QuestionForm";
import { AttentionQueueRow } from "@/components/AttentionQueueRow";
import { DecisionResolver } from "@/components/DecisionResolver";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import { ToastProvider } from "@/context/ToastContext";
import type { DecisionOutcome } from "@/api/decisions";
import type { AttentionItem } from "@paperclipai/shared";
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
    queryClient.setQueryData(queryKeys.companies.all, []);
    queryClient.setQueryData(queryKeys.decisions.list("company-1", "open"), []);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <QueryClientProvider client={queryClient}>
              <ToastProvider>
                <CompanyProvider>
                  <MemoryRouter>{node}</MemoryRouter>
                </CompanyProvider>
              </ToastProvider>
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
    const singleHost = renderInTree(
      <QuestionForm
        id="align-q-single"
        presentation="decision"
        questionSet={sampleQuestionSet}
        onSubmit={() => undefined}
      />,
    );

    const radios = Array.from(singleHost.querySelectorAll<HTMLElement>('[role="radio"]'));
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

    const multiQuestionSet: PaperclipQuestionSet = {
      ...sampleQuestionSet,
      questions: [sampleQuestionSet.questions[1]!],
    };
    const multiHost = renderInTree(
      <QuestionForm
        id="align-q-multi"
        presentation="decision"
        questionSet={multiQuestionSet}
        onSubmit={() => undefined}
      />,
    );

    const checkboxes = Array.from(multiHost.querySelectorAll<HTMLElement>('[role="checkbox"]'));
    expect(checkboxes.length).toBe(3);
    for (const checkbox of checkboxes) {
      const slot = checkbox.firstElementChild as HTMLElement | null;
      expect(slot?.getAttribute("aria-hidden")).toBe("true");
      expect(slot?.className).toContain("h-5");
      expect(slot?.className).toContain("items-center");
      const indicator = slot?.firstElementChild as HTMLElement | null;
      expect(indicator?.className).toContain("h-4");
      expect(indicator?.className).toContain("w-4");
      expect(indicator?.className).toContain("rounded-sm");
    }
  });

  it("flattens expanded AttentionQueueRow for ask_user_questions and keeps its collapse control", () => {
    const queueItem: AttentionItem = {
      id: "attention-q-1",
      companyId: "company-1",
      sourceKind: "issue_thread_interaction",
      subject: {
        kind: "issue",
        id: pendingAskUserQuestionsInteraction.id,
        companyId: "company-1",
        title: pendingAskUserQuestionsInteraction.title ?? "Questions",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-1",
        metadata: {
          kind: "ask_user_questions",
          issueId: pendingAskUserQuestionsInteraction.issueId,
        },
      },
      whyNow: "Needs answers",
      decisionVerbs: [{ id: "answer", label: "Answer", description: null }],
      inlineResolvable: true,
      entryRule: "interaction.pending",
      exitRule: "interaction.resolved",
      dedupKey: `interaction:${pendingAskUserQuestionsInteraction.id}`,
      dismissalKey: `attention:interaction:${pendingAskUserQuestionsInteraction.id}`,
      severity: "high",
      rank: 1,
      activityAt: "2026-07-09T12:00:00.000Z",
      createdAt: "2026-07-09T12:00:00.000Z",
      updatedAt: "2026-07-09T12:00:00.000Z",
      relatedIssue: {
        kind: "issue",
        id: pendingAskUserQuestionsInteraction.issueId,
        companyId: "company-1",
        title: "Test task",
        identifier: "PAP-1",
        status: "in_progress",
        href: "/PAP/issues/PAP-1",
        metadata: {},
      },
      project: null,
      workspace: null,
      detail: null,
      dismissal: null,
      audience: { kind: "pool", userId: null, reason: "none" },
      stale: null,
      changeFingerprint: "fixture.question",
      closeModes: ["archive", "snooze"],
      obligationKey: null,
      obligationLeadId: null,
      required: true,
      expiresAt: null,
      ruleKey: null,
      originAgentName: "Mayer",
      queues: [],
      shelf: false,
      retentionDays: 30,
      keep: false,
      archivedAt: null,
      retentionVersion: 1,
      decideBy: null,
      decideByAttribution: null,
      snoozedUntil: null,
      trainingExampleId: null,
      interaction: pendingAskUserQuestionsInteraction,
    };

    const host = renderInTree(
      <AttentionQueueRow
        item={queueItem}
        companyId="company-1"
        expanded
        onToggleExpand={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    expect(host.querySelector("[data-attention-row]")).not.toBeNull();
    expect(host.querySelector("[data-needs-you-panel]")).toBeNull();
    const collapseButton = host.querySelector('button[aria-label="Collapse decision"]');
    expect(collapseButton?.textContent).toContain("See less");
    expect(host.querySelectorAll('[role="radio"]').length).toBeGreaterThan(0);
  });

  it("centers radio indicators in DecisionResolver CompactDecision inside an h-5 first-line slot", () => {
    const compactDecision: DecisionOutcome = {
      id: "decision-compact-1",
      companyId: "company-1",
      bundleId: null,
      originAgentId: "agent-1",
      originIssueId: "issue-1",
      originRunId: "run-1",
      ruleKey: null,
      title: "Choose rollout strategy",
      body: "Pick how to ship the update.",
      options: [
        { id: "ship", label: "Ship now", description: "Deploy immediately.", effects: [] },
        { id: "wait", label: "Wait", effects: [] },
      ],
      inputs: null,
      status: "open",
      executionStatus: null,
      chosenOptionId: null,
      inputValues: null,
      decidedByUserId: null,
      decidedAt: null,
      expiresAt: "2027-01-01T00:00:00.000Z",
      idempotencyKey: null,
      targetSnapshots: {},
      continuationPolicy: "wake_origin_agent",
      metadata: {},
      createdAt: "2026-07-09T12:00:00.000Z",
      updatedAt: "2026-07-09T12:00:00.000Z",
      executions: [],
    };

    const host = renderInTree(
      <DecisionResolver
        companyId="company-1"
        decisionId={compactDecision.id}
        recordedDecision={compactDecision}
        leading={<span>PAP-1</span>}
      />,
    );

    const radios = Array.from(host.querySelectorAll<HTMLElement>('[role="radio"]'));
    expect(radios.length).toBe(2);
    for (const radio of radios) {
      const slot = radio.firstElementChild as HTMLElement | null;
      expect(slot?.getAttribute("aria-hidden")).toBe("true");
      expect(slot?.className).toContain("h-5");
      expect(slot?.className).toContain("items-center");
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
