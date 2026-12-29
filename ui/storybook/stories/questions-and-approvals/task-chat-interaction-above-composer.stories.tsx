import { bindTaskViewport } from "@/hooks/task-viewport";
import { useState, type CSSProperties } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ONBOARDING_WELCOME_CHOICE_KEY_PREFIX, type IssueThreadInteraction, type IssueWorkMode } from "@paperclipai/shared";
import { ChevronLeft, Ellipsis } from "lucide-react";
import { MobileBottomNav } from "@/components/MobileBottomNav";
import { disambiguateToolActionQueueItems } from "@/components/TaskChatThread";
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

const batchToolActionInteractions: IssueThreadInteraction[] = [
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-batch-tool-1",
    title: "Reply to Maya Chen",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "batch-req-1",
        invocationId: "batch-inv-1",
        appDisplayName: "Gmail",
        toolName: "gmail.send_reply",
        toolDisplayName: "Reply to Maya Chen",
        previewMarkdown:
          "Reply to **Maya Chen** (`maya@acme.co`) on *Q4 Launch Readiness* confirming Thursday's rollout window and updated checklist.",
        argumentsSummaryJson: JSON.stringify(
          { to: "maya@acme.co", subject: "Re: Q4 Launch Readiness", body: "Confirmed for Thursday 10:00 PT with the final accessibility checklist attached." },
          null,
          2,
        ),
      },
    },
  },
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-batch-tool-2",
    title: "Post in #product-launch",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "batch-req-2",
        invocationId: "batch-inv-2",
        appDisplayName: "Slack",
        toolName: "slack.post_message",
        toolDisplayName: "Post in #product-launch",
        previewMarkdown:
          "Post launch readiness summary in **#product-launch** tagging `@release-owners` with links to the final QA sign-off.",
        argumentsSummaryJson: JSON.stringify(
          { channel: "#product-launch", text: "Launch readiness checks are green. Wave 1 ships Thursday at 10:00 PT." },
          null,
          2,
        ),
      },
    },
  },
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-batch-tool-3",
    title: "Update Linear issue",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "batch-req-3",
        invocationId: "batch-inv-3",
        appDisplayName: "Linear",
        toolName: "linear.update_issue",
        toolDisplayName: "Update Linear issue",
        previewMarkdown:
          "Move **ENG-412 · Finalize launch communications** to **Ready to Ship** and add the rollout sign-off comment.",
        argumentsSummaryJson: JSON.stringify(
          { issueId: "ENG-412", state: "Ready to Ship", comment: "Outbound replies and channel posts queued for approval." },
          null,
          2,
        ),
      },
    },
  },
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-batch-tool-4",
    title: "Email Alex Rivera",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "batch-req-4",
        invocationId: "batch-inv-4",
        appDisplayName: "Gmail",
        toolName: "gmail.send_email",
        toolDisplayName: "Email Alex Rivera",
        previewMarkdown:
          "Send follow-up to **Alex Rivera** (`alex@partner.io`) sharing the partner press kit link and embargo time.",
        argumentsSummaryJson: JSON.stringify(
          { to: "alex@partner.io", subject: "Partner press kit & embargo timing", body: "Sharing the final press kit ahead of Thursday's 10:00 PT announcement." },
          null,
          2,
        ),
      },
    },
  },
];

function BatchToolReviewAboveComposer() {
  const [workMode, setWorkMode] = useState<IssueWorkMode>("standard");
  const [open, setOpen] = useState(true);
  const [queue, setQueue] = useState<IssueThreadInteraction[]>(batchToolActionInteractions);
  const [selectedId, setSelectedId] = useState<string>(batchToolActionInteractions[0]!.id);
  const [decisions, setDecisions] = useState<Array<{ title: string; decision: "approved" | "denied" }>>([]);

  const activeIndex = Math.max(0, queue.findIndex((item) => item.id === selectedId));
  const activeInteraction = queue[activeIndex] ?? null;

  const resolveCurrent = (decision: "approved" | "denied") => {
    if (!activeInteraction) return;
    setDecisions((prev) => [...prev, { title: activeInteraction.title ?? "Action", decision }]);
    const remaining = queue.filter((item) => item.id !== activeInteraction.id);
    setQueue(remaining);
    if (remaining.length > 0) {
      const next = remaining[Math.min(activeIndex, remaining.length - 1)]!;
      setSelectedId(next.id);
    } else {
      setOpen(false);
    }
  };

  const showPrevious = () => {
    if (queue.length < 2) return;
    const prevIdx = activeIndex <= 0 ? queue.length - 1 : activeIndex - 1;
    setSelectedId(queue[prevIdx]!.id);
  };

  const showNext = () => {
    if (queue.length < 2) return;
    const nextIdx = (activeIndex + 1) % queue.length;
    setSelectedId(queue[nextIdx]!.id);
  };

  return (
    <div className="flex min-h-screen flex-col bg-background p-6 text-foreground">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
        <header className="text-sm">
          <h1 className="text-base font-semibold">PAP-1715 · Batch tool-action approvals</h1>
          <p className="text-muted-foreground">
            Review and approve or deny all queued outbound actions in one batch with zero agent turns in between.
          </p>
        </header>
        <div className="flex-1 space-y-2 py-6">
          <p className="rounded-lg bg-muted/50 px-3 py-2 text-sm text-foreground">
            I drafted 4 outbound launch actions and queued them together for your review. Once you decide all 4, I will receive all outcomes in one wake.
          </p>
          {decisions.map((entry, idx) => (
            <p key={idx} className="text-xs text-muted-foreground">
              {entry.decision === "approved" ? "Approved" : "Denied"}: {entry.title}
            </p>
          ))}
        </div>
        <TaskChatComposer
          onAdd={async () => {}}
          workMode={workMode}
          onWorkModeChange={setWorkMode}
          enableReassign
          currentAssigneeValue="agent:codex"
          reassignOptions={assignees}
          agentMap={agentMap}
          takeover={open && activeInteraction ? {
            id: activeInteraction.id,
            label: activeInteraction.title ?? "Approve tool action",
            pendingCount: queue.length,
            pendingIndex: activeIndex,
            pendingItems: queue.length > 1
              ? queue.map((item) => ({
                  id: item.id,
                  label: item.title ?? "Approve tool action",
                  active: item.id === activeInteraction.id,
                }))
              : undefined,
            hideLabel: true,
            hideSkip: true,
            content: (
              <TaskChatInteractionCard
                key={activeInteraction.id}
                item={{ id: `interaction:${activeInteraction.id}`, kind: "interaction", interaction: activeInteraction }}
                presentation="takeover"
                agentMap={storybookAgentMap}
                currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
                onAcceptInteraction={async () => resolveCurrent("approved")}
                onRejectInteraction={async () => resolveCurrent("denied")}
              />
            ),
            onDismiss: () => setOpen(false),
            onSkip: () => resolveCurrent("denied"),
            onShowPrevious: showPrevious,
            onShowNext: showNext,
            onSelectPending: (id) => setSelectedId(id),
          } : null}
          pendingTakeover={queue.length > 0
            ? { count: queue.length, label: `${queue.length} pending input${queue.length === 1 ? "" : "s"}`, onOpen: () => setOpen(true) }
            : null}
        />
      </div>
    </div>
  );
}

/** Multi-card batch of queued tool-action approvals above the composer with stepping and queue switching. */
export const BatchToolReview: Story = {
  render: () => <BatchToolReviewAboveComposer />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId("task-chat-composer-takeover-progress")).toHaveTextContent("1 of 4");
    await expect(canvas.getByTestId("task-chat-composer-pending-queue")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Next pending input" }));
    await expect(canvas.getByTestId("task-chat-composer-takeover-progress")).toHaveTextContent("2 of 4");
    await userEvent.click(canvas.getByRole("button", { name: /Update Linear issue/ }));
    await expect(canvas.getByTestId("task-chat-composer-takeover-progress")).toHaveTextContent("3 of 4");
    await userEvent.click(canvas.getByRole("button", { name: "Approve & run" }));
    await expect(canvas.getByTestId("task-chat-composer-takeover-progress")).toHaveTextContent("3 of 3");
  },
};

const sameToolSupportReplies: IssueThreadInteraction[] = [
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-same-tool-1",
    title: "Approve tool action",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "same-tool-req-1",
        invocationId: "same-tool-inv-1",
        appDisplayName: "Plain Customer Support",
        toolName: "plain.replyToCustomerSupportThread",
        toolDisplayName: "replyToCustomerSupportThread",
        risk: "destructive",
        previewMarkdown:
          "replyToCustomerSupportThread. This can permanently change or remove data. · **Channel:** #customer-support\n\n**Markdown Content:**\n\nHi Maya,\n\nSorry you hit this issue — we merged the fix and it is live now. Could you try again?",
      },
    },
  },
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-same-tool-2",
    title: "Approve tool action",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "same-tool-req-2",
        invocationId: "same-tool-inv-2",
        appDisplayName: "Plain Customer Support",
        toolName: "plain.replyToCustomerSupportThread",
        toolDisplayName: "replyToCustomerSupportThread",
        risk: "destructive",
        previewMarkdown:
          "replyToCustomerSupportThread. This can permanently change or remove data. · **Channel:** #customer-support\n\n**Markdown Content:**\n\nHi Jordan,\n\nWe fixed the API key permissions regression in the latest release. Let us know if it works cleanly now.",
      },
    },
  },
  {
    ...pendingToolActionWriteInteraction,
    id: "interaction-same-tool-3",
    title: "Approve tool action",
    payload: {
      ...pendingToolActionWriteInteraction.payload,
      toolAction: {
        ...pendingToolActionWriteInteraction.payload.toolAction!,
        actionRequestId: "same-tool-req-3",
        invocationId: "same-tool-inv-3",
        appDisplayName: "Plain Customer Support",
        toolName: "plain.replyToCustomerSupportThread",
        toolDisplayName: "replyToCustomerSupportThread",
        risk: "destructive",
        previewMarkdown:
          "replyToCustomerSupportThread. This can permanently change or remove data. · **Subject:** Re: Gateway onboarding\n\n**Markdown Content:**\n\nHi Alex,\n\nOutbound gateway testing without a managed sandbox is now supported.",
      },
    },
  },
];

function SameToolBatchReviewAboveComposer() {
  const [workMode, setWorkMode] = useState<IssueWorkMode>("standard");
  const [open, setOpen] = useState(true);
  const [queue, setQueue] = useState<IssueThreadInteraction[]>(sameToolSupportReplies);
  const [selectedId, setSelectedId] = useState<string>(sameToolSupportReplies[0]!.id);

  const activeIndex = Math.max(0, queue.findIndex((item) => item.id === selectedId));
  const activeInteraction = queue[activeIndex] ?? null;

  const resolveCurrent = () => {
    if (!activeInteraction) return;
    const remaining = queue.filter((item) => item.id !== activeInteraction.id);
    setQueue(remaining);
    if (remaining.length > 0) {
      setSelectedId(remaining[Math.min(activeIndex, remaining.length - 1)]!.id);
    } else {
      setOpen(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-background p-6 text-foreground">
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
        <div className="flex-1 space-y-3 py-6">
          {queue.map((interaction) => (
            <TaskChatInteractionCard
              key={interaction.id}
              item={{ id: `interaction:${interaction.id}`, kind: "interaction", interaction }}
              presentation="timeline"
              agentMap={storybookAgentMap}
              currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
              onReviewRequest={(id) => {
                setSelectedId(id);
                setOpen(true);
              }}
            />
          ))}
        </div>
        <TaskChatComposer
          onAdd={async () => {}}
          workMode={workMode}
          onWorkModeChange={setWorkMode}
          enableReassign
          currentAssigneeValue="agent:codex"
          reassignOptions={assignees}
          agentMap={agentMap}
          takeover={open && activeInteraction ? {
            id: activeInteraction.id,
            label: "Approve tool action",
            pendingCount: queue.length,
            pendingIndex: activeIndex,
            pendingItems: queue.length > 1
              ? disambiguateToolActionQueueItems(
                  queue.map((item) => {
                    const action = item.kind === "request_confirmation" ? item.payload.toolAction : null;
                    return {
                      id: item.id,
                      baseLabel: action ? `${action.appDisplayName} · ${action.toolDisplayName}` : "Approve tool action",
                      active: item.id === activeInteraction.id,
                      toolAction: action,
                    };
                  }),
                )
              : undefined,
            hideLabel: true,
            hideSkip: true,
            content: (
              <TaskChatInteractionCard
                key={activeInteraction.id}
                item={{ id: `interaction:${activeInteraction.id}`, kind: "interaction", interaction: activeInteraction }}
                presentation="takeover"
                agentMap={storybookAgentMap}
                currentUserId={issueThreadInteractionFixtureMeta.currentUserId}
                onAcceptInteraction={async () => resolveCurrent()}
                onRejectInteraction={async () => resolveCurrent()}
              />
            ),
            onDismiss: () => setOpen(false),
            onSkip: () => resolveCurrent(),
            onShowPrevious: () => setSelectedId(queue[activeIndex <= 0 ? queue.length - 1 : activeIndex - 1]!.id),
            onShowNext: () => setSelectedId(queue[(activeIndex + 1) % queue.length]!.id),
            onSelectPending: (id) => setSelectedId(id),
          } : null}
        />
      </div>
    </div>
  );
}

/** Batch of same-tool outbound customer replies disambiguated by message excerpt in both queue pills and timeline rows. */
export const SameToolBatchReview: Story = {
  render: () => <SameToolBatchReviewAboveComposer />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const queue = canvas.getByTestId("task-chat-composer-pending-queue");
    const details = within(queue).getAllByTestId("pending-queue-item-detail");
    await expect(details).toHaveLength(3);
    await expect(details[0]).toHaveTextContent(/Hi Maya/);
    await expect(details[1]).toHaveTextContent(/Hi Jordan/);
    await expect(details[2]).toHaveTextContent(/Re: Gateway onboarding/);
  },
};
