import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import type { ConversationTaskHandoff, DecisionHistoryItem } from "@paperclipai/shared";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TaskChatCompactInteractionCard } from "@/components/task-chat/TaskChatCompactInteractionCard";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import type { TaskChatItem } from "@/components/task-chat/task-chat-model";
import { pendingSuggestedTasksInteraction } from "@/fixtures/issueThreadInteractionFixtures";
import type { SuggestTasksInteraction } from "@/lib/issue-thread-interactions";
import { prepareFixtureApi } from "../../support/capability-gaps/api";
import { storybookAgents } from "../../fixtures/paperclipData";

const mayer = { ...storybookAgents.find((agent) => agent.id === "agent-qa")!, name: "Mayer" };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function receipt(
  id: string,
  minutes: number,
  fields: Pick<DecisionHistoryItem, "label" | "title" | "outcome" | "issueIdentifier"> & Partial<DecisionHistoryItem>,
): TaskChatItem {
  return {
    id: `decision-receipt:${id}`,
    kind: "decision_receipt",
    receipt: {
      id,
      sourceKind: "issue_thread_interaction",
      sourceId: id,
      issueId: `task-${fields.issueIdentifier}`,
      issueTitle: null,
      agentId: mayer.id,
      agentName: "Mayer",
      projectId: null,
      projectName: null,
      action: { outcome: "answered", detail: null },
      resultOutcome: null,
      resolvedAt: ago(minutes),
      resolvedByUserId: "user-board",
      resolvedByAgentId: null,
      href: `/PAP/issues/${fields.issueIdentifier}#interaction-${id}`,
      target: null,
      ...fields,
    } as DecisionHistoryItem,
  };
}

const created: ConversationTaskHandoff = {
  id: "handoff-social",
  issueId: "task-PAP-15369",
  identifier: "PAP-15369",
  title: "Queue this week's social posts",
  status: "in_progress",
  createdAt: ago(243),
  sourceRunId: null,
  suggestionInteractionId: null,
};

const suggestion: SuggestTasksInteraction = {
  ...pendingSuggestedTasksInteraction,
  id: "story-chat-lines-suggestion",
  status: "pending",
  result: null,
  resolvedAt: null,
  payload: {
    ...pendingSuggestedTasksInteraction.payload,
    tasks: [{ clientKey: "audit", title: "Audit which routines should be Private", priority: "medium" }],
  },
};

const items: TaskChatItem[] = [
  {
    id: "request", kind: "message", author: "human", authorName: "Sam", isCurrentUser: true, timestamp: "4h ago",
    text: "Remind me this afternoon to switch the Daily Discord importance briefing to Private once the UI is live.",
  },
  {
    id: "reply", kind: "message", author: "agent", authorName: "Mayer", agent: mayer, timestamp: "4h ago",
    text: "Got it. I've scheduled a reminder for **today at 2:00 PM** to ping you here to switch the Daily Discord importance briefing to **Private** once the UI is live.",
  },
  { id: created.id, kind: "task_handoff", handoff: created },
  receipt("answered-rules", 241, { label: "Answers recorded", title: "Round 1: Social post follow-through rules", outcome: "answered", issueIdentifier: "PAP-15369" }),
  receipt("reviewed-posts", 194, { label: "3 approve, 2 hold", title: "Review 5 ready social posts", outcome: "answered", issueIdentifier: "PAP-15369", action: { outcome: "answered", detail: "3 approve, 2 hold" } }),
  receipt("answered-design", 181, { label: "Answers recorded", title: "Approve model upgrade design for PR #27618?", outcome: "answered", issueIdentifier: "PAP-15375" }),
  receipt("approved-review", 66, { label: "Approved", title: "Review requested", outcome: "accepted", issueIdentifier: "PAP-15381", action: { outcome: "approved", detail: null } }),
  {
    id: "finished", kind: "message", author: "agent", authorName: "Mayer", agent: mayer, timestamp: "51m ago",
    text: "PAP-15381 is done. CodexCoder shipped private visibility for routines and the review you approved is merged.",
  },
  receipt("closed-review", 51, { label: "Closed with task", title: "Review requested", outcome: "accepted", issueIdentifier: "PAP-15381", action: null, resultOutcome: "issue_closed", resolvedByUserId: null }),
  { id: suggestion.id, kind: "interaction", interaction: suggestion },
];

function ChatLines() {
  return (
    <CoordinatorPresentation.Provider value>
      <div className="coordinator-workspace min-h-dvh bg-background p-4 text-foreground md:p-6">
        <TaskChatPresentationProvider mode="streamlined">
          {/* The production thread shell: its test id scopes the thread's type rules. */}
          <div className="relative flex min-h-0 flex-1 flex-col" data-testid="task-chat-thread">
            <TaskChatThreadView
              items={items}
              scroll={false}
              renderInteraction={(item) => (
                <TaskChatCompactInteractionCard
                  interaction={item.interaction}
                  onAcceptInteraction={async () => {}}
                  onRejectInteraction={async () => {}}
                />
              )}
            />
          </div>
        </TaskChatPresentationProvider>
      </div>
    </CoordinatorPresentation.Provider>
  );
}

const meta = {
  id: "agent-chat-settled-lines",
  title: "Tasks and conversations/Agent conversations and project handoff/Chat settled lines",
  component: ChatLines,
  parameters: {
    layout: "fullscreen",
    throwPlayFunctionExceptions: true,
    paperclip: {
      capabilities: ["agent-chat/history", "agent-chat/handoff"],
      status: "proposed",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production thread view on fixtures. A created task renders as a task row, and closed requests on linked tasks as quiet lines, and they stack as one list; a pending suggestion stays a card. Fixtures cover a person's answer, a verdict summary and a request that closed with its task. Live projections, navigation and the entry light need runtime verification.",
    },
  },
  beforeEach: () => prepareFixtureApi([
    { path: "/api/workspace-preferences/me", read: () => ({ userId: "user-board", coordinatorWorkspaceEnabled: true, updatedAt: new Date().toISOString() }) },
  ]).cleanup,
} satisfies Meta<typeof ChatLines>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Dark: Story = {
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const receipts = canvas.getAllByTestId("coordinator-chat-decision-receipt");
    await expect(receipts).toHaveLength(5);
    await expect(canvas.getByTestId("task-link-row")).toHaveAttribute("href", expect.stringContaining("/issues/PAP-15369"));
    // History is lines, not cards; the pending suggestion is still a card.
    await expect(canvasElement.querySelector(".coordinator-decision-receipt, .coordinator-created-task")).toBeNull();
    await expect(canvas.getByText("Suggested Task")).toBeVisible();
  },
};
export const Light: Story = { globals: { theme: "light" } };
export const Phone: Story = { globals: { theme: "dark", viewport: { value: "mobile1" } } };

const replyReferenceItems: TaskChatItem[] = [
  {
    id: "ref-user-msg",
    kind: "message",
    author: "human",
    authorName: "Sam",
    isCurrentUser: true,
    timestamp: "10m ago",
    text: "in the tasks tab is there a way to filter by routine?",
  },
  {
    id: "ref-reply",
    kind: "message",
    author: "agent",
    authorName: "Mayer",
    agent: mayer,
    timestamp: "9m ago",
    replyTo: { id: "ref-user-msg", authorName: "You", isCurrentUser: true, excerpt: "in the tasks tab is there a way to filter by routine?" },
    text: "Yes — open the Filter menu in Tasks and choose Routine.",
  },
  {
    id: "ref-tasks",
    kind: "message",
    author: "agent",
    authorName: "Mayer",
    agent: mayer,
    timestamp: "6m ago",
    reportedTasks: [
      { id: "t-1", issueId: "t-1", identifier: "PAP-101", title: "Fix monitor deferral loop", status: "done" },
      { id: "t-2", issueId: "t-2", identifier: "PAP-102", title: "Polish reply reference spacing", status: "done" },
      { id: "t-3", issueId: "t-3", identifier: "PAP-103", title: "Audit routine visibility", status: "in_progress" },
      { id: "t-4", issueId: "t-4", identifier: "PAP-104", title: "Refresh weekly digest", status: "done" },
      { id: "t-5", issueId: "t-5", identifier: "PAP-105", title: "Verify staging deploy", status: "done" },
      { id: "t-6", issueId: "t-6", identifier: "PAP-106", title: "Update changelog notes", status: "todo" },
    ],
    text: "All six tasks are updated and tracked.",
  },
  {
    id: "ref-routine",
    kind: "message",
    author: "agent",
    authorName: "Mayer",
    agent: mayer,
    timestamp: "2m ago",
    chatMessage: {
      sourceTaskId: "t-routine-1",
      sourceTaskIdentifier: "PAP-200",
      sourceRunId: "run-routine-1",
      contentHash: "hash-routine-1",
    },
    sourceTask: {
      id: "t-routine-1",
      issueId: "t-routine-1",
      identifier: "PAP-200",
      title: "Daily morning open-loops briefing",
      status: "done",
    },
    text: "Good morning — here are today's open loops.",
  },
];

function ReplyReferenceVariants() {
  return (
    <CoordinatorPresentation.Provider value>
      <div className="coordinator-workspace min-h-dvh bg-background p-4 text-foreground md:p-6">
        <TaskChatPresentationProvider mode="streamlined">
          <div className="relative flex min-h-0 max-w-2xl flex-1 flex-col" data-testid="task-chat-thread">
            <TaskChatThreadView items={replyReferenceItems} scroll={false} />
          </div>
        </TaskChatPresentationProvider>
      </div>
    </CoordinatorPresentation.Provider>
  );
}

export const ReplyReferencesDark: Story = {
  globals: { theme: "dark" },
  render: () => <ReplyReferenceVariants />,
};

export const ReplyReferencesLight: Story = {
  globals: { theme: "light" },
  render: () => <ReplyReferenceVariants />,
};
