import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { ArrowUpRight } from "lucide-react";
import type { PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatCompactInteractionCard } from "@/components/task-chat/TaskChatCompactInteractionCard";
import { TaskChatInteractionCard } from "@/components/task-chat/TaskChatInteractionCard";
import { QuestionForm } from "@/components/task-chat/QuestionForm";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import type { AskUserQuestionsInteraction } from "@/lib/issue-thread-interactions";
import {
  answeredAskUserQuestionsInteraction,
  issueThreadInteractionFixtureMeta,
  pendingAskUserQuestionsInteraction,
} from "@/fixtures/issueThreadInteractionFixtures";
import { storybookAgentMap } from "../../fixtures/paperclipData";

const planQuestionSet: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  title: "Confirm task-page Tasks panel plan",
  description:
    'We will remove "Recently updated tasks" from the side panel launcher and remove "All tasks (200+)" from the Tasks tab. Choose how to show related tasks on a task page before we write code.',
  submitLabel: "Submit answers",
  questions: [
    {
      id: "empty-state",
      prompt: "Should the side panel launcher show Tasks when a task has 0 related tasks?",
      answerMode: "single_select",
      required: true,
      options: [
        {
          id: "keep-visible",
          label: "Keep Tasks visible with empty state",
          description:
            "Always show Tasks in the side panel launcher. Show a short empty-state message when no related tasks exist.",
          recommended: true,
        },
        {
          id: "hide-empty",
          label: "Hide Tasks when 0 related tasks exist",
          description:
            "Hide Tasks from the side panel launcher until the task has a parent, source, subtask, or created task.",
        },
      ],
      customAnswer: {
        enabled: true,
        label: "Other",
        placeholder: "Describe how empty related tasks should behave…",
      },
    },
    {
      id: "grouping",
      prompt: "Which task relationships should appear in the Tasks panel?",
      helpText: "Select all groups that should be visible in the panel.",
      answerMode: "multi_select",
      required: true,
      options: [
        {
          id: "subtasks",
          label: "Direct subtasks",
          description: "Child tasks created under this task.",
          recommended: true,
        },
        {
          id: "parent-source",
          label: "Parent and source tasks",
          description: "Links back to the parent task or initiating chat.",
        },
        {
          id: "created-tasks",
          label: "Created follow-up tasks",
        },
      ],
      customAnswer: {
        enabled: true,
        label: "Other",
        placeholder: "Add another relationship type…",
      },
    },
  ],
};

const multiSelectQuestionSet: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  title: "Select rollout checks",
  description: "Choose every check to run before promoting this release.",
  submitLabel: "Submit answers",
  questions: [
    {
      id: "checks",
      prompt: "Which verification steps should run before merge?",
      answerMode: "multi_select",
      required: true,
      options: [
        {
          id: "unit",
          label: "Unit and component tests",
          description: "Run targeted Vitest specs for modified packages.",
          recommended: true,
        },
        {
          id: "storybook",
          label: "Storybook visual snapshots across light and dark themes with long wrapping option text",
          description: "Verify radio and checkbox indicators stay aligned with the first line of text.",
        },
        {
          id: "e2e",
          label: "Smoke E2E",
        },
      ],
      customAnswer: {
        enabled: true,
        label: "Other",
        placeholder: "Specify an extra check…",
      },
    },
  ],
};

const planQuestionInteraction: AskUserQuestionsInteraction = {
  ...pendingAskUserQuestionsInteraction,
  id: "interaction-plan-question-set",
  title: "Confirm task-page Tasks panel plan",
  summary: "Review the saved plan and choose the behavior for empty state and task grouping. Your answers let us start the code changes.",
  payload: {
    version: 1,
    title: "Confirm task-page Tasks panel plan",
    submitLabel: "Submit answers",
    supersedeOnUserComment: true,
    questions: [
      {
        id: "empty-state",
        prompt: "Should the side panel launcher show Tasks when a task has 0 related tasks?",
        selectionMode: "single",
        required: true,
        allowOther: true,
        options: [
          {
            id: "keep-visible",
            label: "Keep Tasks visible with empty state",
            description:
              "Always show Tasks in the side panel launcher. Show a short empty-state message when no related tasks exist.",
          },
          {
            id: "hide-empty",
            label: "Hide Tasks when 0 related tasks exist",
            description:
              "Hide Tasks from the side panel launcher until the task has a parent, source, subtask, or created task.",
          },
        ],
      },
      {
        id: "grouping",
        prompt: "Which task relationships should appear in the Tasks panel?",
        selectionMode: "multi",
        required: true,
        allowOther: true,
        options: [
          { id: "subtasks", label: "Direct subtasks", description: "Child tasks created under this task." },
          { id: "parent-source", label: "Parent and source tasks", description: "Links back to the parent task or initiating chat." },
          { id: "created-tasks", label: "Created follow-up tasks" },
        ],
      },
    ],
    questionSet: planQuestionSet,
  },
};

const multiSelectInteraction: AskUserQuestionsInteraction = {
  ...pendingAskUserQuestionsInteraction,
  id: "interaction-multi-select-question-set",
  title: "Select rollout checks",
  summary: "Pick the verification suite to execute before opening the PR.",
  payload: {
    version: 1,
    title: "Select rollout checks",
    submitLabel: "Submit answers",
    supersedeOnUserComment: true,
    questions: [
      {
        id: "checks",
        prompt: "Which verification steps should run before merge?",
        selectionMode: "multi",
        required: true,
        allowOther: true,
        options: [
          { id: "unit", label: "Unit and component tests", description: "Run targeted Vitest specs for modified packages." },
          {
            id: "storybook",
            label: "Storybook visual snapshots across light and dark themes with long wrapping option text",
            description: "Verify radio and checkbox indicators stay aligned with the first line of text.",
          },
          { id: "e2e", label: "Smoke E2E" },
        ],
      },
    ],
    questionSet: multiSelectQuestionSet,
  },
};

function TaskFooterLink({ identifier, title }: { identifier: string; title: string }) {
  return (
    <a
      href={`#task-${identifier}`}
      onClick={(event) => event.preventDefault()}
      className="flex max-w-full items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
    >
      <span className="shrink-0">{identifier}</span>
      <span className="truncate">{title}</span>
      <ArrowUpRight className="size-4 shrink-0" />
    </a>
  );
}

function SubtaskQuestionInChatView() {
  return (
    <div className="mx-auto max-w-2xl p-6">
      <section data-testid="coordinator-chat-pending-question" className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Mayer needs your input on{" "}
          <span className={ANALYTICS_WORK_CONTENT_CLASS}>Fix task list semantics on task page</span>.
        </p>
        <article className="coordinator-decision-card space-y-4 rounded-xl border border-border bg-card p-6">
          <IssueThreadInteractionCard
            interaction={planQuestionInteraction}
            presentationVariant="coordinator-decision"
            primaryActionOnRight
            questionView="inbox"
            agentMap={storybookAgentMap}
            currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
            footerSlot={<TaskFooterLink identifier="TASK-104" title="Fix task list semantics on task page" />}
            onSubmitInteractionAnswers={async () => undefined}
            onCancelInteraction={async () => undefined}
          />
        </article>
      </section>
    </div>
  );
}

function InboxNeedsYouQuestionView() {
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <article className="coordinator-decision-card space-y-3" data-attention-card="attention-question-plan" data-card-type="answer_questions">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">Answer questions</span>
            <span className="text-xs text-muted-foreground">from Mayer</span>
          </div>
          <div className="ms-auto flex items-center gap-3 text-xs text-muted-foreground" data-attention-context>
            <span>For you</span>
            <span>2m ago</span>
          </div>
        </div>
        <IssueThreadInteractionCard
          interaction={planQuestionInteraction}
          presentationVariant="coordinator-decision"
          primaryActionOnRight
          audienceStated
          questionView="inbox"
          agentMap={storybookAgentMap}
          currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
          footerSlot={<TaskFooterLink identifier="TASK-104" title="Fix task list semantics on task page" />}
          onSubmitInteractionAnswers={async () => undefined}
          onCancelInteraction={async () => undefined}
        />
      </article>

      <article className="coordinator-decision-card space-y-3" data-attention-card="attention-question-multi" data-card-type="answer_questions">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">Answer questions</span>
            <span className="text-xs text-muted-foreground">from Mayer</span>
          </div>
          <div className="ms-auto flex items-center gap-3 text-xs text-muted-foreground" data-attention-context>
            <span>For you</span>
            <span>Just now</span>
          </div>
        </div>
        <IssueThreadInteractionCard
          interaction={multiSelectInteraction}
          presentationVariant="coordinator-decision"
          primaryActionOnRight
          audienceStated
          questionView="inbox"
          agentMap={storybookAgentMap}
          currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
          footerSlot={<TaskFooterLink identifier="TASK-108" title="Flatten nested question containers" />}
          onSubmitInteractionAnswers={async () => undefined}
          onCancelInteraction={async () => undefined}
        />
      </article>
    </div>
  );
}

function DockedComposerQuestionView() {
  const [open, setOpen] = useState(true);
  return (
    <div className="mx-auto max-w-2xl p-6">
      <TaskChatComposer
        onAdd={() => undefined}
        workMode="standard"
        takeover={open ? {
          id: planQuestionInteraction.id,
          label: planQuestionInteraction.title ?? "Questions",
          pendingCount: 1,
          inlineSkip: true,
          content: (
            <TaskChatInteractionCard
              item={{ id: `interaction:${planQuestionInteraction.id}`, kind: "interaction", interaction: planQuestionInteraction }}
              presentation="takeover"
              agentMap={storybookAgentMap}
              currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
              onSubmitInteractionAnswers={async () => undefined}
            />
          ),
          onDismiss: () => setOpen(false),
          onSkip: () => setOpen(false),
        } : null}
      />
    </div>
  );
}

function InlineTimelineQuestionView() {
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <TaskChatCompactInteractionCard
        interaction={planQuestionInteraction}
        presentation="timeline"
        agentMap={storybookAgentMap}
        currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
        onSubmitInteractionAnswers={async () => undefined}
        onCancelInteraction={async () => undefined}
      />
    </div>
  );
}

function ClassicTaskDetailQuestionView() {
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <IssueThreadInteractionCard
        interaction={pendingAskUserQuestionsInteraction}
        agentMap={storybookAgentMap}
        currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
        onSubmitInteractionAnswers={async () => undefined}
        onCancelInteraction={async () => undefined}
      />
      <IssueThreadInteractionCard
        interaction={answeredAskUserQuestionsInteraction}
        agentMap={storybookAgentMap}
        currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
      />
    </div>
  );
}

function RadioAndCheckboxAlignmentView() {
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <article className="coordinator-decision-card space-y-4 rounded-xl border border-border bg-card p-6">
        <div className="text-base font-semibold text-foreground">Single-select radio alignment (with Recommended, descriptions, and Other)</div>
        <QuestionForm
          id="alignment-single"
          presentation="decision"
          questionSet={planQuestionSet}
          onSubmit={async () => undefined}
          onCancel={async () => undefined}
        />
      </article>
      <article className="coordinator-decision-card space-y-4 rounded-xl border border-border bg-card p-6">
        <div className="text-base font-semibold text-foreground">Multi-select checkbox alignment (with wrapping label, descriptions, and Other)</div>
        <QuestionForm
          id="alignment-multi"
          presentation="decision"
          questionSet={multiSelectQuestionSet}
          onSubmit={async () => undefined}
          onCancel={async () => undefined}
        />
      </article>
    </div>
  );
}

function AllQuestionSurfacesGallery() {
  return (
    <div className="space-y-10 pb-12">
      <section>
        <h2 className="px-6 pt-6 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          1. Subtask question surfaced in Agent Chat
        </h2>
        <SubtaskQuestionInChatView />
      </section>
      <section>
        <h2 className="px-6 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          2. Inbox / Needs You decision cards (single-select &amp; multi-select)
        </h2>
        <InboxNeedsYouQuestionView />
      </section>
      <section>
        <h2 className="px-6 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          3. Docked composer question card
        </h2>
        <DockedComposerQuestionView />
      </section>
      <section>
        <h2 className="px-6 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          4. Inline chat / task timeline question card
        </h2>
        <InlineTimelineQuestionView />
      </section>
      <section>
        <h2 className="px-6 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          5. Classic task detail question cards (pending &amp; answered)
        </h2>
        <ClassicTaskDetailQuestionView />
      </section>
    </div>
  );
}

const meta = {
  id: "question-surfaces-gallery",
  title: "Tasks and conversations/Questions and approvals/Question Surfaces Gallery",
  component: AllQuestionSurfacesGallery,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "All audited Paperclip question surfaces rendered with flattened single-container framing and vertically centered radio/checkbox indicators aligned to the first line of option text.",
      },
    },
    paperclip: {
      capabilities: ["questions-and-approvals/questions"],
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof AllQuestionSurfacesGallery>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllSurfaces: Story = {};

export const SubtaskQuestionInChat: Story = {
  render: () => <SubtaskQuestionInChatView />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("radio", { name: /Keep Tasks visible/ })).toBeVisible();
    await expect(canvas.getByRole("radio", { name: "Other" })).toBeVisible();
    await expect(canvasElement.querySelector("[data-needs-you-panel]")).toBeNull();
  },
};

export const InboxNeedsYouQuestions: Story = {
  render: () => <InboxNeedsYouQuestionView />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("radio", { name: "Other" })).toBeVisible();
    await expect(canvas.getByRole("checkbox", { name: /Unit and component tests/ })).toBeVisible();
    await expect(canvasElement.querySelector("[data-needs-you-panel]")).toBeNull();
  },
};

export const DockedComposerQuestion: Story = {
  render: () => <DockedComposerQuestionView />,
};

export const InlineTimelineQuestion: Story = {
  render: () => <InlineTimelineQuestionView />,
};

export const ClassicTaskDetailQuestions: Story = {
  render: () => <ClassicTaskDetailQuestionView />,
};

export const RadioAndCheckboxAlignment: Story = {
  render: () => <RadioAndCheckboxAlignmentView />,
};
