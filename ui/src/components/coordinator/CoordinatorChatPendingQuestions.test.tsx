// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import type { AskUserQuestionsInteraction } from "@/lib/issue-thread-interactions";
import { pendingAskUserQuestionsInteraction } from "@/fixtures/issueThreadInteractionFixtures";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, userId: "user-1" }),
}));

vi.mock("@/components/AttentionCloseMenu", () => ({
  useAttentionActionConfirmation: () => async () => {},
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: React.ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listInteractions: vi.fn().mockResolvedValue([]),
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    respondToInteraction: vi.fn(),
    submitInteractionVerdicts: vi.fn(),
    submitInteractionDecision: vi.fn(),
    cancelInteraction: vi.fn(),
    uploadAttachment: vi.fn(),
  },
}));

// Preload lazy AttentionInteractionResolver before rendering in jsdom.
import "@/components/AttentionInteractionResolver";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import { saveStructuredDraft } from "@/lib/composer-draft";
import { questionCardDescription, questionSetForInteraction } from "@/lib/question-card";
import { interactionQuestionDraftKey, retireQuestionDraft } from "@/lib/question-draft";
import { CoordinatorChatPendingQuestion } from "./CoordinatorChatPendingQuestions";

function makePromotedQuestionItem(
  interaction: AskUserQuestionsInteraction,
): AttentionItem {
  return {
    id: `issue_thread_interaction:${interaction.id}`,
    companyId: interaction.companyId,
    sourceKind: "issue_thread_interaction",
    subject: {
      kind: "interaction",
      id: interaction.id,
      companyId: interaction.companyId,
      title: interaction.title ?? "Questions",
      identifier: null,
      status: "pending",
      href: `/issues/PAP-15857#interaction-${interaction.id}`,
    },
    relatedIssue: {
      kind: "issue",
      id: interaction.issueId,
      companyId: interaction.companyId,
      title: "Launch Paperclip Projects rollout",
      identifier: "PAP-15857",
      status: "in_progress",
      href: "/issues/PAP-15857",
    },
    audience: { kind: "pool", userId: null, reason: "none" },
    stale: null,
    required: false,
    changeFingerprint: "test.promoted-question",
    closeModes: ["withdraw", "archive", "snooze"],
    obligationKey: null,
    obligationLeadId: null,
    whyNow: "Waiting on user answers.",
    decisionVerbs: [],
    inlineResolvable: true,
    entryRule: "pending",
    exitRule: "answered",
    dedupKey: interaction.id,
    dismissalKey: interaction.id,
    dismissal: null,
    severity: "medium",
    rank: 1,
    activityAt: new Date(interaction.createdAt).toISOString(),
    createdAt: new Date(interaction.createdAt).toISOString(),
    updatedAt: new Date(interaction.updatedAt).toISOString(),
    project: null,
    workspace: null,
    expiresAt: null,
    ruleKey: null,
    originAgentName: "Mayer",
    queues: [],
    shelf: false,
    retentionDays: 0,
    keep: false,
    archivedAt: null,
    retentionVersion: 1,
    decideBy: null,
    decideByAttribution: null,
    snoozedUntil: null,
    detail: {
      kind: "questions",
      questionCount: interaction.payload.questionSet?.questions.length ?? interaction.payload.questions.length,
      firstQuestionText: interaction.payload.questionSet?.questions[0]?.prompt ?? interaction.payload.questions[0]?.prompt ?? "",
      images: [],
    },
    trainingExampleId: null,
    interaction,
  };
}

describe("CoordinatorChatPendingQuestion parity with task-view ask-question form", () => {
  const roots: Root[] = [];
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => root.unmount());
    }
    container.remove();
  });

  async function renderPromoted(item: AttentionItem) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <QueryClientProvider client={queryClient}>
              <CoordinatorChatPendingQuestion item={item} />
            </QueryClientProvider>
          </TooltipProvider>
        </ThemeProvider>,
      );
    });
    return container;
  }

  it("renders a single header bar with icon, title, and right-aligned pagination, without duplicate descriptions or Required sub-labels", async () => {
    const interaction: AskUserQuestionsInteraction = {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-promoted-parity-1",
      title: "Rollout configuration",
      summary: "Interaction-level prompt that should not duplicate questionSet.description.",
      payload: {
        version: 1,
        title: "Rollout configuration",
        submitLabel: "Submit answers",
        supersedeOnUserComment: true,
        questions: [
          {
            id: "audience",
            prompt: "Who should get access to Projects first?",
            selectionMode: "single",
            required: true,
            allowOther: true,
            options: [
              { id: "internal", label: "Internal workspaces first" },
              { id: "all", label: "All workspaces immediately" },
            ],
          },
          {
            id: "telemetry",
            prompt: "Should we emit detailed rollout spans?",
            selectionMode: "single",
            required: false,
            allowOther: false,
            options: [
              { id: "yes", label: "Yes, emit rollout spans" },
              { id: "no", label: "No, keep standard metrics only" },
            ],
          },
        ],
        questionSet: {
          schema: "paperclip.question_set.v1",
          title: "Rollout configuration",
          description: "Choose how Projects should roll out before we enable the flag.",
          submitLabel: "Submit answers",
          questions: [
            {
              id: "audience",
              header: "Target audience",
              prompt: "Who should get access to Projects first?",
              answerMode: "single_select",
              required: true,
              options: [
                {
                  id: "internal",
                  label: "Internal workspaces first",
                  description: "Validate with our own company before opening up.",
                  recommended: true,
                },
                {
                  id: "all",
                  label: "All workspaces immediately",
                },
              ],
              customAnswer: { enabled: true, label: "Other" },
            },
            {
              id: "telemetry",
              header: "Observability",
              prompt: "Should we emit detailed rollout spans?",
              answerMode: "single_select",
              required: false,
              options: [
                { id: "yes", label: "Yes, emit rollout spans", recommended: true },
                { id: "no", label: "No, keep standard metrics only" },
              ],
            },
          ],
        },
      },
    };

    const host = await renderPromoted(makePromotedQuestionItem(interaction));

    // Uses the task-view card surface rather than the Needs You inbox decision card
    const article = host.querySelector("article");
    expect(article).not.toBeNull();
    expect(article?.className).not.toContain("coordinator-decision-card");

    // Single header bar contains ? icon, title, and right-aligned pagination
    const header = host.querySelector('[data-testid="question-card-header"]');
    expect(header).not.toBeNull();
    expect(header?.querySelector(".tc-question-icon")).not.toBeNull();
    expect(header?.textContent).toContain("Rollout configuration");
    const pagination = header?.querySelector('nav[aria-label="Question pagination"]');
    expect(pagination).not.toBeNull();
    expect(pagination?.textContent).toContain("1 of 2");
    expect(host.querySelectorAll('nav[aria-label="Question pagination"]').length).toBe(1);

    // Single concise subtitle from questionSet.description, no duplicate interaction.summary
    expect(host.textContent).toContain("Choose how Projects should roll out before we enable the flag.");
    expect(host.textContent).not.toContain("Interaction-level prompt that should not duplicate");

    // Subtle question.header above prompt; no "1." prefix and no "Required" sub-label
    expect(host.textContent).toContain("Target audience");
    const promptEl = host.querySelector("#interaction-promoted-parity-1-audience-prompt");
    expect(promptEl?.textContent?.trim()).toBe("Who should get access to Projects first?");
    expect(host.textContent).not.toContain("Required");

    // Inline Recommended badge inside the option label
    expect(host.textContent).toContain("Recommended");

    // Footer preserves source-task link alongside Cancel / Next
    const footer = host.querySelector("[data-decision-footer]");
    expect(footer).not.toBeNull();
    const taskLink = footer?.querySelector('a[href="/issues/PAP-15857#interaction-interaction-promoted-parity-1"]');
    expect(taskLink).not.toBeNull();
    expect(taskLink?.textContent).toContain("PAP-15857");
    expect(taskLink?.textContent).toContain("Launch Paperclip Projects rollout");
    expect(footer?.textContent).toContain("Cancel");
    expect(footer?.textContent).toContain("Next");

    // Navigating to page 2 updates header pagination and shows second question.header
    const nextPageBtn = header?.querySelector<HTMLButtonElement>('button[aria-label="Next question"]');
    expect(nextPageBtn).not.toBeNull();
    await act(async () => {
      nextPageBtn!.click();
    });
    expect(header?.textContent).toContain("2 of 2");
    expect(host.textContent).toContain("Observability");
    expect(host.textContent).toContain("Should we emit detailed rollout spans?");
    expect(host.querySelector("[data-decision-footer]")?.textContent).toContain("Submit answers");
  });

  it("falls back to interaction.summary when questionSet.description is absent", async () => {
    const interaction: AskUserQuestionsInteraction = {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-promoted-legacy-1",
      title: "Who should the launch post help?",
      summary: "The draft needs an audience before its examples can be chosen.",
      payload: {
        version: 1,
        title: "Who should the launch post help?",
        submitLabel: "Confirm audience",
        questions: [
          {
            id: "audience",
            prompt: "Who is the primary reader?",
            selectionMode: "single",
            required: true,
            options: [
              { id: "operators", label: "People setting up agents" },
              { id: "teammates", label: "Teammates using agents" },
            ],
          },
        ],
      },
    };

    const host = await renderPromoted(makePromotedQuestionItem(interaction));

    const header = host.querySelector('[data-testid="question-card-header"]');
    expect(header?.textContent).toContain("Who should the launch post help?");
    expect(host.textContent).toContain("The draft needs an audience before its examples can be chosen.");
    expect(host.textContent).toContain("Who is the primary reader?");
    expect(host.textContent).toContain("Confirm audience");
  });

  it("preserves leading Markdown code indentation in questionCardDescription", () => {
    const indentedDescription = "    const mode = 'staging';\n    run(mode);";
    const interactionWithSetDescription: AskUserQuestionsInteraction = {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-indented-set-desc",
      summary: "Fallback summary",
      payload: {
        ...pendingAskUserQuestionsInteraction.payload,
        questionSet: {
          schema: "paperclip.question_set.v1",
          description: indentedDescription,
          questions: [
            {
              id: "q1",
              prompt: "Approve snippet?",
              answerMode: "single_select",
              required: true,
              options: [{ id: "yes", label: "Yes" }],
            },
          ],
        },
      },
    };
    expect(
      questionCardDescription(
        interactionWithSetDescription,
        questionSetForInteraction(interactionWithSetDescription),
      ),
    ).toBe(indentedDescription);

    const indentedSummary = "    pnpm verify";
    const interactionWithSummary: AskUserQuestionsInteraction = {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-indented-summary",
      title: "Verify command",
      summary: indentedSummary,
      payload: {
        ...pendingAskUserQuestionsInteraction.payload,
        questionSet: {
          schema: "paperclip.question_set.v1",
          questions: [
            {
              id: "q1",
              prompt: "Should we run this?",
              answerMode: "single_select",
              required: true,
              options: [{ id: "yes", label: "Yes" }],
            },
          ],
        },
      },
    };
    expect(
      questionCardDescription(
        interactionWithSummary,
        questionSetForInteraction(interactionWithSummary),
      ),
    ).toBe(indentedSummary);
  });

  it("does not repeat interaction.summary inside InteractionQuestionForm on classic cards", async () => {
    const summaryText = "Explain why this rollout configuration is needed once.";
    const interaction: AskUserQuestionsInteraction = {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-classic-no-repeat",
      title: "Rollout configuration",
      summary: summaryText,
      payload: {
        ...pendingAskUserQuestionsInteraction.payload,
        questionSet: {
          schema: "paperclip.question_set.v1",
          questions: [
            {
              id: "audience",
              prompt: "Who should get access first?",
              answerMode: "single_select",
              required: true,
              options: [
                { id: "internal", label: "Internal" },
                { id: "all", label: "All" },
              ],
            },
          ],
        },
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const host = document.createElement("div");
    container.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <TooltipProvider>
              <IssueThreadInteractionCard
                interaction={interaction}
                presentationVariant="default"
                currentUserId="user-1"
                onSubmitInteractionAnswers={vi.fn()}
              />
            </TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    const occurrences = (host.textContent ?? "").split(summaryText).length - 1;
    expect(occurrences).toBe(1);
  });

  it("shares saved legacy single-freeText drafts between Needs You and promoted coordinator chat", async () => {
    const interaction: AskUserQuestionsInteraction = {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-legacy-freetext-draft",
      title: "Release notes",
      summary: null,
      payload: {
        version: 1,
        questions: [
          {
            id: "notes",
            prompt: "What should the release note say?",
            selectionMode: "single",
            required: true,
            options: [
              { id: "free", label: "Write release note", freeText: true },
            ],
          },
        ],
      },
    };

    const draftKey = interactionQuestionDraftKey(interaction, "user-1");
    expect(draftKey).toBeTruthy();

    try {
      // 1. Draft saved by Needs You (legacy renderer uses customText + customActive)
      saveStructuredDraft(draftKey!, {
        page: 0,
        answers: { notes: { selectedOptionIds: [], customText: "Shipped unified card" } },
        customActive: { notes: true },
      });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const promotedHost = document.createElement("div");
      container.appendChild(promotedHost);
      const promotedRoot = createRoot(promotedHost);
      roots.push(promotedRoot);

      await act(async () => {
        promotedRoot.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <TooltipProvider>
                <IssueThreadInteractionCard
                  interaction={interaction}
                  presentationVariant="task-question"
                  currentUserId="user-1"
                  onSubmitInteractionAnswers={vi.fn()}
                />
              </TooltipProvider>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });

      expect(promotedHost.textContent).toContain("Shipped unified card");

      // 2. Draft saved by QuestionForm (uses answer.text) restores in Needs You legacy renderer
      saveStructuredDraft(draftKey!, {
        page: 0,
        answers: { notes: { text: "Updated from coordinator chat" } },
        customActive: { notes: false },
      });

      const needsYouHost = document.createElement("div");
      container.appendChild(needsYouHost);
      const needsYouRoot = createRoot(needsYouHost);
      roots.push(needsYouRoot);

      await act(async () => {
        needsYouRoot.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <TooltipProvider>
                <IssueThreadInteractionCard
                  interaction={interaction}
                  presentationVariant="coordinator-decision"
                  currentUserId="user-1"
                  onSubmitInteractionAnswers={vi.fn()}
                />
              </TooltipProvider>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });

      expect(needsYouHost.textContent).toContain("Updated from coordinator chat");
    } finally {
      retireQuestionDraft(draftKey);
    }
  });
});
