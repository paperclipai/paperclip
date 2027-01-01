import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import type { ChatProvider, Issue } from "@paperclipai/shared";
import { IssueRow } from "@/components/IssueRow";
import { InboxIssueMetaLeading } from "@/components/IssueColumns";

function makeIssue(overrides: Partial<Issue>): Issue {
  return {
    id: "issue-default",
    companyId: "company-1",
    identifier: "PAP-15425",
    title: "Investigate Slack webhook timeout",
    description: null,
    status: "in_progress",
    workMode: "standard",
    priority: "medium",
    reviewPolicy: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: "user-1",
    responsibleUserId: "user-1",
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    issueNumber: 15425,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date("2026-12-28T19:00:00Z"),
    updatedAt: new Date("2026-12-28T19:15:00Z"),
    ...overrides,
  };
}

const SAMPLE_ROWS: Array<{
  issue: Issue;
  isLive: boolean;
  assignee: string;
  unread?: boolean;
}> = [
  {
    issue: makeIssue({
      id: "row-manual",
      identifier: "PAP-13701",
      title: "Verify GitHub reviews with long discussions",
      originKind: "manual",
    }),
    isLive: true,
    assignee: "Mayer",
  },
  {
    issue: makeIssue({
      id: "row-slack",
      identifier: "PAP-15425",
      title: "Triage staging webhook latency spike",
      originKind: "chat_channel",
      externalChannelProvider: "slack",
    }),
    isLive: true,
    assignee: "Codie",
    unread: true,
  },
  {
    issue: makeIssue({
      id: "row-slack-ellipsis",
      identifier: "PAP-15426",
      title: "Investigate intermittent Slack webhook retries and duplicate task delivery across concurrent customer threads in staging and production",
      originKind: "chat_channel",
      externalChannelProvider: "slack",
    }),
    isLive: true,
    assignee: "Codie",
    unread: true,
  },
  {
    issue: makeIssue({
      id: "row-telegram",
      identifier: "PAP-15427",
      title: "Check nightly deploy health in Telegram ops group",
      originKind: "chat_channel",
      externalChannelProvider: "telegram",
    }),
    isLive: false,
    assignee: "Winston",
  },
  {
    issue: makeIssue({
      id: "row-github",
      identifier: "PAP-15428",
      title: "Review PR #4821 for workspace restore edge cases and verify CI passes",
      originKind: "chat_channel",
      externalChannelProvider: "github",
    }),
    isLive: true,
    assignee: "Mayer",
  },
  {
    issue: makeIssue({
      id: "row-discord",
      identifier: "PAP-15429",
      title: "Answer community question about self-hosted Docker Compose setup",
      originKind: "chat_channel",
      externalChannelProvider: "discord",
    }),
    isLive: false,
    assignee: "Winston",
  },
  {
    issue: makeIssue({
      id: "row-teams",
      identifier: "PAP-15430",
      title: "Follow up on Microsoft Teams file consent flow",
      originKind: "chat_channel",
      externalChannelProvider: "microsoft-teams",
    }),
    isLive: false,
    assignee: "Codie",
  },
  {
    issue: makeIssue({
      id: "row-imessage",
      identifier: "PAP-15431",
      title: "Send daily digest summary over iMessage",
      originKind: "chat_channel",
      externalChannelProvider: "imessage-photon",
    }),
    isLive: false,
    assignee: "Mayer",
  },
  {
    issue: makeIssue({
      id: "row-agentmail",
      identifier: "PAP-15432",
      title: "Reply to enterprise onboarding email thread",
      originKind: "chat_channel",
      externalChannelProvider: "agentmail",
    }),
    isLive: false,
    assignee: "Winston",
  },
  {
    issue: makeIssue({
      id: "row-speko",
      identifier: "PAP-15433",
      title: "Summarize inbound support call action items",
      originKind: "chat_channel",
      externalChannelProvider: "speko",
    }),
    isLive: false,
    assignee: "Codie",
  },
];

function TaskRowChannelOriginGallery({ narrow = false }: { narrow?: boolean }) {
  return (
    <div
      className={narrow ? "mx-auto max-w-xl rounded-lg border border-border bg-background p-2" : "mx-auto max-w-4xl rounded-lg border border-border bg-background p-2"}
      data-testid="channel-origin-task-list"
    >
      {SAMPLE_ROWS.map(({ issue, isLive, assignee, unread }) => (
        <IssueRow
          key={issue.id}
          issue={issue}
          presentation="task"
          stableLayout
          unreadState={unread ? "visible" : "hidden"}
          metadata={
            <InboxIssueMetaLeading
              issue={issue}
              isLive={isLive}
              showStatus={false}
              showIdentifier={false}
            />
          }
          desktopTrailing={
            <span className="w-20 shrink-0 truncate text-xs text-muted-foreground">{assignee}</span>
          }
          trailingMeta="just now"
        />
      ))}
    </div>
  );
}

const meta = {
  id: "chat-channels-task-row-channel-origin",
  title: "Apps, channels, and extensions/External chat and email/Tasks/Task row channel origin",
  component: TaskRowChannelOriginGallery,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["chat-channels/providers"],
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof TaskRowChannelOriginGallery>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllChannels: Story = {
  args: { narrow: false },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const provider of ["slack", "telegram", "github", "discord", "microsoft-teams", "imessage-photon", "agentmail", "speko"] as ChatProvider[]) {
      const icon = canvasElement.querySelector(`[data-slot="task-row-channel-origin"][data-channel-provider="${provider}"]`);
      await expect(icon).not.toBeNull();
    }
    await expect(canvas.getByText("Verify GitHub reviews with long discussions")).toBeVisible();
  },
};

export const NarrowEllipsis: Story = {
  args: { narrow: true },
};
