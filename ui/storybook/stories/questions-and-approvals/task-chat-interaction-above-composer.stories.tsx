import { bindTaskViewport } from "@/hooks/task-viewport";
import { useState, type CSSProperties } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ONBOARDING_WELCOME_CHOICE_KEY_PREFIX, type IssueThreadInteraction, type IssueWorkMode } from "@paperclipai/shared";
import { ChevronLeft, Ellipsis } from "lucide-react";
import { MobileBottomNav } from "@/components/MobileBottomNav";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import { TaskChatInteractionCard } from "@/components/task-chat/TaskChatInteractionCard";
import { TaskChatProtocolCard } from "@/components/task-chat/TaskChatProtocolCard";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import type { TaskChatItem, TaskChatRuntimeRequestItem } from "@/components/task-chat/task-chat-model";
import { useMobileNavVisibility } from "@/hooks/useMobileNavVisibility";
import {
  genericPendingRequestConfirmationInteraction,
  pendingAskUserQuestionsInteraction,
  pendingRequestCheckboxConfirmationInteraction,
  pendingRequestConfirmationInteraction,
  pendingRequestItemVerdictsInteraction,
  pendingSuggestedTasksInteraction,
  pendingToolActionWriteInteraction,
  issueThreadInteractionFixtureMeta,
} from "@/fixtures/issueThreadInteractionFixtures";
import { composerAgentAppearance, composerAgents } from "../../prototypes/composer-model-picker/fixtures";
import { storybookAgentMap } from "../../fixtures/paperclipData";

const agentMap = new Map(composerAgents.map((agent) => [agent.id, {
  id: agent.id,
  name: agent.name,
  appearance: composerAgentAppearance(agent.id),
}]));
const assignees = composerAgents.map((agent) => ({ id: `agent:${agent.id}`, label: agent.name }));
const mobileQuestionInteraction = {
  ...pendingAskUserQuestionsInteraction,
  id: "interaction-mobile-question",
  title: "Question",
  payload: {
    ...pendingAskUserQuestionsInteraction.payload,
    title: "Question",
    questions: [{
      ...pendingAskUserQuestionsInteraction.payload.questions[0],
      id: "draft-choice",
      prompt: "Should I use the existing draft?",
      helpText: undefined,
      options: [
        { id: "keep", label: "Use the existing draft" },
        { id: "fresh", label: "Start fresh" },
      ],
    }],
  },
};

const mobileDetailedQuestionInteraction = {
  ...pendingAskUserQuestionsInteraction,
  id: "interaction-mobile-detailed-question",
  payload: {
    ...pendingAskUserQuestionsInteraction.payload,
    questions: [pendingAskUserQuestionsInteraction.payload.questions[0]],
  },
};

function InteractionAboveComposer({ interaction, mobile = false }: { interaction: IssueThreadInteraction; mobile?: boolean }) {
  const [workMode, setWorkMode] = useState<IssueWorkMode>("standard");
  const [open, setOpen] = useState(true);
  const [pending, setPending] = useState(true);
  const [messages, setMessages] = useState<string[]>([]);
  const resolve = () => { setPending(false); setOpen(false); };
  const content = (
    <TaskChatInteractionCard
      item={{ id: `interaction:${interaction.id}`, kind: "interaction", interaction }}
      presentation="takeover"
      agentMap={storybookAgentMap}
      currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
      onAcceptInteraction={async () => resolve()}
      onRejectInteraction={async () => resolve()}
      onSubmitInteractionAnswers={async () => resolve()}
      onSubmitInteractionVerdicts={async () => resolve()}
    />
  );
  const composer = (
    <TaskChatComposer
      onAdd={async (body) => {
        setMessages((current) => [...current, body]);
        if (interaction.kind === "ask_user_questions") setOpen(false);
      }}
      workMode={workMode}
      onWorkModeChange={setWorkMode}
      enableReassign
      currentAssigneeValue="agent:codex"
      reassignOptions={assignees}
      agentMap={agentMap}
      mobile={mobile}
      takeover={pending && open ? {
        id: interaction.id,
        label: interaction.title ?? "Pending input",
        pendingCount: 1,
        content,
        onDismiss: () => setOpen(false),
        onSkip: resolve,
        inlineSkip: interaction.kind === "ask_user_questions" || interaction.kind === "request_item_verdicts",
        hideSkip: interaction.kind !== "ask_user_questions" && interaction.kind !== "request_item_verdicts",
        hideLabel: interaction.kind === "request_confirmation" && Boolean(interaction.payload.toolAction),
      } : null}
      pendingTakeover={pending && interaction.kind !== "ask_user_questions"
        ? { count: 1, label: "1 pending input", onOpen: () => setOpen(true) }
        : null}
    />
  );

  if (mobile) return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center gap-3 px-4 text-sm">
        <ChevronLeft className="size-4 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium">PAP-1715 · Interaction review</span>
        <Ellipsis className="size-4 text-muted-foreground" aria-hidden />
      </header>
      <main className="flex flex-1 flex-col p-4 pb-(--tc-composer-visible-nav-offset)"
        style={{ "--tc-composer-bottom": "var(--tc-composer-visible-nav-offset)" } as CSSProperties}>
        <div className="-mx-4 flex flex-1 flex-col">
          <div className="space-y-4 px-4 text-sm">
            {messages.map((body, index) => <p key={index} className="ml-8 rounded-lg bg-secondary px-3 py-2">{body}</p>)}
          </div>
          <div className="min-h-4 flex-1" />
          <TaskChatComposerDock mobile streamlined={false}>{composer}</TaskChatComposerDock>
        </div>
      </main>
      <MobileBottomNav visible />
    </div>
  );

  return (
    <div className="flex min-h-screen flex-col bg-background p-6 text-foreground">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
        <header className="text-sm">
          <h1 className="text-base font-semibold">PAP-1715 · Interaction review</h1>
          <p className="text-muted-foreground">A pending decision stays visible while you write a normal message.</p>
        </header>
        <div className="flex-1 space-y-3 py-6">
          {messages.map((body, index) => <p key={index} className="ml-auto max-w-fit rounded-lg bg-secondary px-3 py-2 text-sm">{body}</p>)}
        </div>
        {composer}
      </div>
    </div>
  );
}

const meta = {
  id: "composer-interaction-above-composer",
  title: "Tasks and conversations/Questions and approvals/Composer/Interaction above composer",
  component: InteractionAboveComposer,
  parameters: {
    layout: "fullscreen",
    options: { showPanel: false },
    docs: { description: { component: "The production task interaction card and composer shown together. Dismissed questions do not contribute a composer pending indicator; other unresolved inputs retain one. Skip or a decision resolves the card. This local composition does not model persisted dismissal or the thread's history entry; use Task Chat Unanswered Questions for that fixture journey." } },
    paperclip: {
      "capabilities": [
        "questions-and-approvals/questions",
        "questions-and-approvals/confirmations",
        "questions-and-approvals/audience"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "The mobile thread uses the production task viewport binding. Corrected local dismissal/send harness: questions leave no pending badge; confirmations retain reopen. Production cards/composer; persisted dismissal is covered separately by unanswered-question fixtures."
    },
  },
  args: { interaction: pendingAskUserQuestionsInteraction, mobile: false },
} satisfies Meta<typeof InteractionAboveComposer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AskUserQuestions: Story = {};
export const OnboardingStartingPoint: Story = {
  args: {
    interaction: {
      ...pendingAskUserQuestionsInteraction,
      id: "interaction-onboarding-starting-point",
      idempotencyKey: `${ONBOARDING_WELCOME_CHOICE_KEY_PREFIX}${pendingAskUserQuestionsInteraction.issueId}`,
      title: "Choose a starting point",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const interview = canvas.getByRole("radio", { name: "Interview me about my goals Recommended" });
    await expect(within(interview).getByText("Recommended", { exact: true })).toBeVisible();
    await expect(canvas.getAllByText("Recommended", { exact: true })).toHaveLength(1);
  },
};
export const AskUserQuestionsAndSend: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const editor = canvas.getByRole("textbox", { name: "editable markdown" });
    await userEvent.click(editor);
    await userEvent.type(editor, "I can keep working while I decide.");
    await userEvent.click(canvas.getByRole("button", { name: "Send" }));
    await expect(canvas.getByText("I can keep working while I decide.")).toBeVisible();
    await expect(canvas.queryByTestId("task-chat-composer-takeover")).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: /1 pending input/i })).not.toBeInTheDocument();
  },
};
export const DismissQuestionWithoutPendingBadge: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /^Dismiss / }));
    await expect(canvas.queryByTestId("task-chat-composer-takeover")).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: /1 pending input/i })).not.toBeInTheDocument();
    await expect(canvas.getByRole("textbox", { name: "editable markdown" })).toBeVisible();
  },
};
export const DismissConfirmationKeepsPendingBadge: Story = {
  args: { interaction: genericPendingRequestConfirmationInteraction },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /^Dismiss / }));
    await expect(canvas.getByRole("button", { name: /1 pending input/i })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /1 pending input/i }));
    await expect(canvas.getByTestId("task-chat-composer-takeover")).toBeVisible();
  },
};
export const PlanReview: Story = { args: { interaction: pendingRequestConfirmationInteraction } };
export const SimpleConfirmation: Story = { args: { interaction: genericPendingRequestConfirmationInteraction } };
export const CheckboxConfirmation: Story = { args: { interaction: pendingRequestCheckboxConfirmationInteraction } };
export const ItemVerdicts: Story = { args: { interaction: pendingRequestItemVerdictsInteraction } };
export const SuggestedTasks: Story = { args: { interaction: pendingSuggestedTasksInteraction } };
export const ToolReview: Story = { args: { interaction: pendingToolActionWriteInteraction } };

const runtimeRequest: TaskChatRuntimeRequestItem = {
  id: "runtime-question",
  kind: "protocol",
  surface: "runtime_request",
  runId: "storybook-run",
  requestId: "runtime-question",
  requestKind: "user_input",
  turnId: "storybook-turn",
  requestType: "input",
  status: "pending",
  prompt: "The agent needs your input to continue.",
  choices: [],
  fields: [],
  questionSet: {
    schema: "paperclip.question_set.v1",
    title: "Runtime question",
    questions: [{
      id: "environment",
      prompt: "Which environment should the run target?",
      answerMode: "single_select",
      required: true,
      options: [{ id: "staging", label: "Staging" }, { id: "production", label: "Production" }],
    }],
  },
};

function RuntimeQuestionAboveComposer() {
  const [open, setOpen] = useState(true);
  return <div className="flex min-h-screen flex-col bg-background p-6 text-foreground">
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end">
      <TaskChatComposer
        onAdd={async () => {}}
        workMode="standard"
        takeover={open ? {
          id: runtimeRequest.id,
          label: "Runtime question",
          pendingCount: 1,
          content: <TaskChatProtocolCard item={runtimeRequest} presentation="takeover" onRuntimeRequestDecision={async () => setOpen(false)} />,
          onDismiss: () => setOpen(false),
          onSkip: () => setOpen(false),
          inlineSkip: true,
        } : null}
      />
    </div>
  </div>;
}

export const RuntimeQuestion: Story = { render: () => <RuntimeQuestionAboveComposer /> };
export const MobileQuestionsWithBottomBar: Story = {
  args: { interaction: mobileQuestionInteraction, mobile: true },
  globals: { viewport: { value: "mobile1", isRotated: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId("task-chat-composer-takeover")).toBeVisible();
    await expect(canvas.getByTestId("task-chat-composer-input")).toBeVisible();
    await expect(canvas.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
  },
};
export const MobileDetailedQuestionsWithBottomBar: Story = {
  name: "Mobile detailed questions with bottom bar",
  args: { interaction: mobileDetailedQuestionInteraction, mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = canvas.getByTestId("task-chat-composer-takeover");
    await expect(canvas.getByRole("radio", { name: /Only collapse hidden descendants/ })).toBeVisible();
    await expect(canvas.getByRole("radio", { name: /Collapse all descendants by default/ })).toBeVisible();
    await expect(canvas.getByRole("radio", { name: "Other" })).toBeVisible();
    await expect(card.scrollHeight).toBeLessThanOrEqual(card.clientHeight);
    const composer = canvas.getByTestId("task-chat-composer-input");
    const nav = canvas.getByRole("navigation", { name: "Mobile navigation" });
    await expect(composer).toBeVisible();
    await expect(card.getBoundingClientRect().bottom).toBeLessThan(composer.getBoundingClientRect().top);
    await expect(composer.getBoundingClientRect().bottom).toBeLessThan(nav.getBoundingClientRect().top);
  },
};
export const MobileConfirmationWithBottomBar: Story = {
  args: { interaction: genericPendingRequestConfirmationInteraction, mobile: true },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
export const MobileToolReviewWithBottomBar: Story = {
  args: { interaction: pendingToolActionWriteInteraction, mobile: true },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

const markdownSummaryRequest = {
  ...genericPendingRequestConfirmationInteraction,
  id: "interaction-confirmation-markdown-summary",
  title: "Review the creative brief (v1)",
  summary: "The `creative-brief` document is saved on this task. It covers:\n\n- **Brand voice and audience:** Gen Z core buyers and holiday gift buyers for Gen Alpha.\n- **10 trend themes, plus 1 seasonal,** each with a lifespan rating and a source.",
};
/** The collapsed timeline row previews an agent's markdown summary as one line of plain text. */
export const PendingRequestMarkdownSummary: Story = {
  args: { interaction: markdownSummaryRequest },
  render: ({ interaction }) => <div className="min-h-dvh bg-background p-6 text-foreground"><div className="mx-auto max-w-3xl">
    <TaskChatInteractionCard item={{ id: `interaction:${interaction.id}`, kind: "interaction", interaction }}
      showPendingRequest onReviewRequest={() => {}} agentMap={storybookAgentMap}
      currentUserId={issueThreadInteractionFixtureMeta.currentUserId} />
  </div></div>,
  play: async ({ canvasElement }) => {
    const row = await within(canvasElement).findByRole("button", { name: /Open request: Review the creative brief/ });
    await expect(row).toHaveTextContent("The creative-brief document is saved on this task. It covers: Brand voice and audience:");
    await expect(row.textContent).not.toMatch(/[`*]/);
  },
};

const longThreadItems: TaskChatItem[] = [
  { id: "scrub-1", kind: "message", author: "agent", authorName: "Mayer", text: "### Stage 1 — Positioning summary\n\n- **Option A:** Multi-harness access directly inside Slack.\n- **Option B:** Governed approvals in channel threads.\n- **Option C:** Every agent lives in Slack as a team member." },
  { id: "scrub-2", kind: "message", author: "human", text: "Let's lead with Option A as primary and weave Option C into Waves 2 and 3. Tier 1 marquee launch." },
  { id: "scrub-3", kind: "message", author: "agent", authorName: "Mayer", text: "### Stage 2 — Locked Messaging Brief & Tier 1 Campaign Plan\n\n#### Wave 1 — Launch Day\n- Hero 90s launch film showing multi-harness collaboration in `#product-launch`.\n- Blog post and changelog announcement.\n- Three interactive thread GIFs (handoff, approval card, background progress).\n- Social pack: X thread, LinkedIn clip, Discord release note, newsletter.\n\n#### Wave 2 — Day +3\n- Deep-dive video on setting up specialized channel bots.\n- Customer spotlight walkthrough.\n- Four one-click Slack team templates.\n\n#### Wave 3 — Day +7\n- Technical architecture post on syncing Slack threads with issue state and budgets.\n- Enterprise security one-pager.\n\nReview the Wave 1 scope above and confirm below when you want me to start Stage 3 media production." },
];

function ScrollScrubThreadStory({ interaction, mobile = false }: { interaction: IssueThreadInteraction; mobile?: boolean }) {
  const [workMode, setWorkMode] = useState<IssueWorkMode>("standard");
  const [open, setOpen] = useState(true);
  const navVisible = useMobileNavVisibility(mobile, "/PAPER/issues/PAPER-104");
  const composer = (
    <TaskChatComposer
      onAdd={async () => {}}
      workMode={workMode}
      onWorkModeChange={setWorkMode}
      enableReassign
      currentAssigneeValue="agent:codex"
      reassignOptions={assignees}
      agentMap={agentMap}
      mobile={mobile}
      takeover={open ? {
        id: interaction.id,
        label: interaction.title ?? "Pending input",
        pendingCount: 1,
        content: (
          <TaskChatInteractionCard
            item={{ id: `interaction:${interaction.id}`, kind: "interaction", interaction }}
            presentation="takeover"
            agentMap={storybookAgentMap}
            currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
            onAcceptInteraction={async () => setOpen(false)}
            onRejectInteraction={async () => setOpen(false)}
            onSubmitInteractionAnswers={async () => setOpen(false)}
            onSubmitInteractionVerdicts={async () => setOpen(false)}
          />
        ),
        onDismiss: () => setOpen(false),
        onSkip: () => setOpen(false),
        inlineSkip: interaction.kind === "ask_user_questions",
        hideSkip: interaction.kind !== "ask_user_questions",
      } : null}
    />
  );

  if (mobile) {
    return (
      <div data-mobile="true" className="paperclip-app-shell flex h-dvh flex-col overflow-x-clip bg-background text-foreground">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border/70 px-4 text-sm">
          <ChevronLeft className="size-4 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium">PAPER-104 · Launch Slack in Paperclip</span>
          <Ellipsis className="size-4 text-muted-foreground" aria-hidden />
        </header>
        <main
          id="main-content"
          data-mobile-nav={navVisible ? "visible" : "hidden"}
          style={{ "--tc-composer-bottom": navVisible ? "var(--tc-composer-visible-nav-offset)" : "var(--tc-composer-hidden-nav-offset)" } as CSSProperties}
          className="flex min-h-0 flex-1 flex-col pb-(--tc-composer-visible-nav-offset)"
        >
          <div ref={bindTaskViewport} data-task-chat-shell="" className="flex min-h-0 flex-1 flex-col">
            <div data-testid="task-chat-thread" className="relative flex min-h-0 flex-1 flex-col">
              <TaskChatThreadView items={longThreadItems} />
              <TaskChatComposerDock mobile streamlined={false}>{composer}</TaskChatComposerDock>
            </div>
          </div>
        </main>
        <MobileBottomNav visible={navVisible} />
      </div>
    );
  }

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-border/70 px-4 text-xs">
        <span className="font-medium">TASKS · Launch Slack in Paperclip</span>
        <span className="font-mono text-muted-foreground">PAPER-104</span>
      </header>
      <div data-testid="task-chat-thread" className="relative flex min-h-0 flex-1 flex-col" style={{ "--tc-shell-max-w": "48rem" } as CSSProperties}>
        <TaskChatThreadView items={longThreadItems} />
        <TaskChatComposerDock mobile={false} streamlined={false}>{composer}</TaskChatComposerDock>
      </div>
    </div>
  );
}

/** Scrolling up through the thread continuously scrubs a large takeover card into a 1-line bar. */
export const ScrollScrubInThread: Story = {
  render: ({ interaction }) => <ScrollScrubThreadStory interaction={interaction} />,
};

/** Mobile thread with scroll-scrubbed takeover card and touch passthrough. */
export const MobileScrollScrubInThread: Story = {
  args: { interaction: mobileDetailedQuestionInteraction, mobile: true },
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: ({ interaction }) => <ScrollScrubThreadStory interaction={interaction} mobile />,
};
