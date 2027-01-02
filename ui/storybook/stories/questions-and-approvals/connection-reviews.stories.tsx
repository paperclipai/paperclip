import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { RequestConfirmationInteraction } from "@paperclipai/shared";
import { TaskChatThread } from "@/components/TaskChatThread";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import {
  pendingToolActionWriteInteraction,
  pendingToolActionDestructiveInteraction,
  runningToolActionInteraction,
  executedToolActionInteraction,
  failedToolActionInteraction,
  declinedToolActionInteraction,
  expiredToolActionInteraction,
} from "@/fixtures/issueThreadInteractionFixtures";
import { expect, within, userEvent } from "storybook/test";
import { toolsApi } from "@/api/tools";
import { issuesApi } from "@/api/issues";
import { ReviewQueueCard } from "@/pages/apps/ReviewQueueCard";
import type { ToolActionRequestListItem } from "@paperclipai/shared";
import { storybookAgentMap } from "../../fixtures/paperclipData";

const readRequest: RequestConfirmationInteraction = {
  ...pendingToolActionWriteInteraction,
  requestedResolverPolicy: "human_only",
  effectiveResolverPolicy: "human_only",
  resolverPolicyProvenance: "explicit",
  effectiveResolverPolicySource: "requested",
  payload: {
    ...pendingToolActionWriteInteraction.payload,
    supersedeOnUserComment: false,
    allowDeclineReason: true,
    toolAction: {
      ...pendingToolActionWriteInteraction.payload.toolAction!,
      toolName: "notion.search",
      toolDisplayName: "Read recent pages",
      appDisplayName: "Notion",
      risk: "read",
      previewMarkdown:
        "Read the 10 most recently edited pages in your connected Notion workspace.",
      argumentsSummaryJson: '{"sort":"last_edited_time","page_size":10}',
      rememberActionScope:
        "This agent can read recent pages on this Notion connection, with different search options, within this project.",
    },
  },
};
const meta = {
  id: "chat-comments-connection-reviews",
  title: "Tasks and conversations/Questions and approvals/Chat & Comments/Connection Reviews",
  parameters: { layout: "fullscreen",
    paperclip: {
      "capabilities": [
        "questions-and-approvals/tool-review",
        "connection-setup/task-request"
      ],
      "implementation": "production",
      "boundary": "fixtures"
    },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function TaskScreen({
  initial = [readRequest],
  fail = false,
  forbidden = false,
  hold = false,
  concurrent = false,
  executedSummary = "Found 10 pages, including Roadmap and Meeting notes.",
}: {
  initial?: RequestConfirmationInteraction[];
  fail?: boolean;
  forbidden?: boolean;
  hold?: boolean;
  concurrent?: boolean;
  executedSummary?: string;
}) {
  const [interactions, setInteractions] = useState(initial);
  const [errorOnce, setErrorOnce] = useState(fail);
  useEffect(() => {
    if (!concurrent) return;
    const timer = setTimeout(
      () =>
        setInteractions([
          {
            ...readRequest,
            ...executedToolActionInteraction,
            id: readRequest.id,
            resolvedByUserId: "another-reviewer",
          },
        ]),
      1800,
    );
    return () => clearTimeout(timer);
  }, [concurrent]);
  const update = (id: string, patch: Partial<RequestConfirmationInteraction>) =>
    setInteractions((rows) =>
      rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <TaskChatThread
        comments={[]}
        timelineEvents={[]}
        interactions={interactions}
        agentMap={storybookAgentMap}
        issueStatus="in_review"
        enableLiveTranscriptPolling={false}
        currentUserId="storybook-board"
        onAdd={async () => {}}
        threadHeader={
          <div className="p-4">
            <h1 className="text-xl font-semibold">
              Find our recent Notion pages
            </h1>
            <p className="text-sm text-muted-foreground">
              {interactions.some((row) => row.status === "pending")
                ? "The agent needs your permission to continue."
                : "Connection review history"}
            </p>
          </div>
        }
        onAcceptInteraction={async (
          interaction,
          _keys,
          _options,
          rememberAction,
        ) => {
          if (hold) await new Promise(() => {});
          if (forbidden) {
            throw Object.assign(
              new Error("You do not have permission to approve this destructive action"),
              {
                status: 403,
                body: {
                  error: "You do not have permission to approve this destructive action",
                  details: { code: "formal_approval_forbidden" },
                },
              },
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 700));
          if (errorOnce) {
            setErrorOnce(false);
            throw new Error("Couldn’t save the decision. Please try again.");
          }
          const result = {
            version: 1 as const,
            outcome: "accepted" as const,
            toolAction: {
              version: 1 as const,
              status: "executing" as const,
              rememberedAction: rememberAction,
              updatedAt: new Date().toISOString(),
            },
          };
          update(interaction.id, {
            status: "accepted",
            result,
            resolvedByUserId: "storybook-board",
            resolvedAt: new Date(),
          });
          setTimeout(
            () =>
              update(interaction.id, {
                result: {
                  ...result,
                  toolAction: {
                    ...result.toolAction,
                    status: "executed",
                    resultSummary: executedSummary,
                  },
                },
              }),
            1200,
          );
        }}
        onRejectInteraction={async (interaction, reason) => {
          if (hold) await new Promise(() => {});
          update(interaction.id, {
            status: "rejected",
            result: { version: 1, outcome: "rejected", reason },
            resolvedByUserId: "storybook-board",
            resolvedAt: new Date(),
          });
        }}
      />
    </div>
  );
}
export const InteractiveTask: Story = { render: () => <TaskScreen /> };
export const MultipleRequests: Story = {
  render: () => (
    <TaskScreen
      initial={[readRequest, pendingToolActionDestructiveInteraction]}
    />
  ),
};
export const RecoverableError: Story = { render: () => <TaskScreen fail /> };
export const AllStates: Story = {
  render: () => (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      {[
        readRequest,
        pendingToolActionWriteInteraction,
        pendingToolActionDestructiveInteraction,
        runningToolActionInteraction,
        executedToolActionInteraction,
        failedToolActionInteraction,
        declinedToolActionInteraction,
        expiredToolActionInteraction,
        {
          ...readRequest,
          id: "cancelled-review",
          status: "cancelled" as const,
          result: {
            version: 1 as const,
            outcome: "skipped" as const,
            reason: "Task cancelled",
          },
        },
        {
          ...executedToolActionInteraction,
          id: "remembered-review",
          result: {
            ...executedToolActionInteraction.result!,
            toolAction: {
              ...executedToolActionInteraction.result!.toolAction!,
              rememberedAction: true,
            },
          },
        },
      ].map((interaction, index) => (
        <IssueThreadInteractionCard
          key={index}
          interaction={interaction}
          agentMap={storybookAgentMap}
          onAcceptInteraction={() => {}}
          onRejectInteraction={() => {}}
        />
      ))}
    </div>
  ),
};

const clickAction =
  (name: string) =>
  async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name }),
    );
  };
export const Dismissed: Story = {
  render: () => <TaskScreen />,
  play: clickAction("Dismiss Approve tool action"),
};
export const Reopened: Story = {
  render: () => <TaskScreen />,
  play: async (context) => {
    await clickAction("Dismiss Approve tool action")(context);
    await clickAction("Review request")(context);
  },
};
export const Approving: Story = {
  render: () => <TaskScreen hold />,
  play: clickAction("Approve & run"),
};
export const SavingPermission: Story = {
  render: () => <TaskScreen hold />,
  play: async (context) => {
    await clickAction("Approval options")(context);
    await userEvent.click(await within(context.canvasElement.ownerDocument.body).findByRole("menuitem", { name: "Always allow" }));
  },
};
export const Declining: Story = {
  render: () => <TaskScreen hold />,
  play: clickAction("Decline"),
};
export const ApiFailure: Story = {
  render: () => <TaskScreen fail />,
  play: clickAction("Approve & run"),
};
export const ResolvedElsewhere: Story = {
  render: () => <TaskScreen concurrent />,
};
export const Narrow: Story = {
  render: () => (
    <div className="max-w-sm">
      <TaskScreen />
    </div>
  ),
};
export const ExpandedDetails: Story = {
  name: "Approval options",
  render: () => <TaskScreen />,
  play: clickAction("Approval options"),
};
export const Approved: Story = {
  render: () => (
    <TaskScreen
      initial={[
        {
          ...runningToolActionInteraction,
          result: {
            version: 1,
            outcome: "accepted",
            toolAction: {
              version: 1,
              status: "approved",
              updatedAt: new Date().toISOString(),
            },
          },
        },
      ]}
    />
  ),
};
export const Executing: Story = {
  render: () => <TaskScreen initial={[runningToolActionInteraction]} />,
};
export const ApprovedWaitingForConnection: Story = {
  parameters: { paperclip: { capabilities: ["questions-and-approvals/tool-review", "connection-setup/task-request"],
    implementation: "production", boundary: "fixtures",
    notes: "Saved approval awaiting app sign-in. Uses the production task thread and repair link; OAuth repair and provider execution are verified separately by the server integration fixture." } },
  render: () => <TaskScreen initial={[{
    ...readRequest,
    status: "accepted",
    payload: { ...readRequest.payload, toolAction: { ...readRequest.payload.toolAction!, expiresAt: null } },
    result: { version: 1, outcome: "accepted", toolAction: { version: 1, status: "approved",
      errorCode: "approved_action_connection_required", updatedAt: "2026-11-09T12:00:00Z" } },
  }]} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Your approval is saved.", { exact: false })).toBeVisible();
    await expect(canvas.getByRole("link", { name: "Reconnect Notion" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Approve & run" })).not.toBeInTheDocument();
  },
};
export const Succeeded: Story = {
  render: () => <TaskScreen initial={[executedToolActionInteraction]} />,
};
export const ResultDetails: Story = {
  render: () => <TaskScreen initial={[{
    ...executedToolActionInteraction,
    result: {
      ...executedToolActionInteraction.result!,
      toolAction: {
        ...executedToolActionInteraction.result!.toolAction!,
        resultSummary: JSON.stringify({ pages: [{ title: "Roadmap" }, { title: "Meeting notes" }] }),
      },
    },
  }]} />,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Show result details" }));
  },
};
export const ExecutionFailed: Story = {
  render: () => <TaskScreen initial={[failedToolActionInteraction]} />,
};
export const GitHubAccessNeeded: Story = {
  render: () => <TaskScreen initial={[{
    ...failedToolActionInteraction,
    payload: { ...failedToolActionInteraction.payload, toolAction: {
      ...failedToolActionInteraction.payload.toolAction!, appDisplayName: "GitHub", toolDisplayName: "Create repository",
      previewMarkdown: "Create a private repository for the storefront prototype.",
      argumentsSummaryJson: '{"name":"storefront-prototype","private":true}',
    } },
    result: { ...failedToolActionInteraction.result!, toolAction: {
      ...failedToolActionInteraction.result!.toolAction!, errorCode: "github_access_denied",
      errorMessage: "failed to create repository: POST https://api.github.com/user/repos: 403 Resource not accessible by integration []",
    } },
  }]} />,
};
export const GitHubRepoOutsideAppAccess: Story = {
  render: () => <TaskScreen initial={[{
    ...failedToolActionInteraction,
    payload: { ...failedToolActionInteraction.payload, toolAction: {
      ...failedToolActionInteraction.payload.toolAction!, appDisplayName: "GitHub", toolDisplayName: "Create issue",
      previewMarkdown: "Open an issue on external-org/public-repo.",
      argumentsSummaryJson: '{"owner":"external-org","repo":"public-repo","title":"Bug report"}',
    } },
    result: { ...failedToolActionInteraction.result!, toolAction: {
      ...failedToolActionInteraction.result!.toolAction!, errorCode: "github_repo_outside_app_installations",
      errorMessage: "failed to create issue: POST https://api.github.com/repos/external-org/public-repo/issues: 403 Resource not accessible by integration []",
    } },
  }]} />,
};
export const Declined: Story = {
  render: () => <TaskScreen initial={[declinedToolActionInteraction]} />,
};
export const DeclinedWithoutReason: Story = {
  render: () => (
    <TaskScreen
      initial={[
        {
          ...declinedToolActionInteraction,
          result: { version: 1, outcome: "rejected" },
        },
      ]}
    />
  ),
};
export const Expired: Story = {
  render: () => <TaskScreen initial={[expiredToolActionInteraction]} />,
};
export const Cancelled: Story = {
  render: () => (
    <TaskScreen
      initial={[
        {
          ...readRequest,
          status: "cancelled",
          result: { version: 1, outcome: "skipped", reason: "Task cancelled" },
        },
      ]}
    />
  ),
};
export const PermissionSaved: Story = {
  render: () => (
    <TaskScreen
      initial={[
        {
          ...executedToolActionInteraction,
          result: {
            ...executedToolActionInteraction.result!,
            toolAction: {
              ...executedToolActionInteraction.result!.toolAction!,
              rememberedAction: true,
            },
          },
        },
      ]}
    />
  ),
};

function QueueScreen({
  empty = false,
  layout = "queue",
}: {
  empty?: boolean;
  layout?: "queue" | "decisions";
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const list = toolsApi.listActionRequests;
    const approve = toolsApi.approveActionRequest;
    const decline = toolsApi.declineActionRequest;
    const interactions = issuesApi.listInteractions;
    let pending = !empty;
    const now = new Date();
    const githubInteraction: RequestConfirmationInteraction = {
      ...readRequest,
      id: "interaction-github-assessment",
      issueId: "issue-pr-assessment",
      title: "Approve tool action",
      summary: "This action needs your approval before it runs.",
      payload: {
        ...readRequest.payload,
        prompt: "This action needs your approval before it runs.",
        toolAction: {
          ...readRequest.payload.toolAction!,
          actionRequestId: "req-github-assessment",
          toolName: "github:start_pr_assessment",
          toolDisplayName: "Start a pull request assessment",
          appDisplayName: "GitHub bot",
          risk: "write",
          previewMarkdown: "Run an automated code review and test assessment for PR #1482 on paperclipai/paperclip.",
          argumentsSummaryJson: '{"repository":"paperclipai/paperclip","pullRequestNumber":1482,"depth":"standard"}',
          expiresAt: null,
        },
      },
    };
    const items: ToolActionRequestListItem[] = [
      {
        request: {
          id: githubInteraction.payload.toolAction!.actionRequestId,
          issueId: githubInteraction.issueId,
          interactionId: githubInteraction.id,
          status: "pending",
          createdAt: new Date(now.getTime() - 4 * 60_000),
        },
        toolTitle: "Start a pull request assessment",
        toolName: "github:start_pr_assessment",
        connectionId: "github-bot-connection",
        connectionName: "GitHub bot",
        applicationName: "GitHub",
        brandKey: "github",
        riskLevel: "write",
        requestedByAgentId: githubInteraction.createdByAgentId,
        requestedByAgent: {
          id: githubInteraction.createdByAgentId ?? "agent-mayer",
          name: "Mayer",
          urlKey: "mayer",
          status: "active",
          appearance: null,
          avatarUrl: null,
        },
        responsibleUser: {
          id: "user-alex",
          name: "Alex Morgan",
          avatarUrl: null,
        },
        task: {
          id: githubInteraction.issueId,
          identifier: "PAP-16328",
          title: "Show requesting agent, responsible user, and originating task on plugin review cards",
          status: "in_progress",
        },
        runId: "run-pr-assessment-1",
      } as ToolActionRequestListItem,
      {
        request: {
          id: "req-notion-fallback",
          issueId: "issue-notion-sync",
          interactionId: null,
          status: "pending",
          previewMarkdown: "Update the **Q2 Launch Checklist** page with the latest milestone dates.",
          createdAt: new Date(now.getTime() - 22 * 60_000),
        },
        toolTitle: "Update page",
        toolName: "notion:update_page",
        connectionId: "notion-connection",
        connectionName: "Notion",
        applicationName: "Notion",
        riskLevel: "write",
        requestedByAgentId: "agent-ops",
        requestedByAgent: {
          id: "agent-ops",
          name: "Release Coordinator",
          urlKey: "release-coordinator",
          status: "active",
          appearance: null,
          avatarUrl: null,
        },
        responsibleUser: {
          id: "user-sam",
          name: "Sam Rivera",
          avatarUrl: null,
        },
        task: {
          id: "issue-notion-sync",
          identifier: "PAP-16290",
          title: "Refresh Q2 launch milestones in Notion",
          status: "in_review",
        },
        runId: "run-notion-sync-1",
      } as ToolActionRequestListItem,
    ];
    toolsApi.listActionRequests = async () => ({
      actionRequests: pending ? (layout === "decisions" ? items : [items[0]]) : [],
    });
    toolsApi.approveActionRequest = async () => {
      pending = false;
      return { ...items[0].request, status: "executed" };
    };
    toolsApi.declineActionRequest = async () => {
      pending = false;
      return { ...items[0].request, status: "rejected" };
    };
    issuesApi.listInteractions = async (issueId) => (issueId === githubInteraction.issueId ? [githubInteraction] : []);
    setReady(true);
    return () => {
      toolsApi.listActionRequests = list;
      toolsApi.approveActionRequest = approve;
      toolsApi.declineActionRequest = decline;
      issuesApi.listInteractions = interactions;
    };
  }, [empty, layout]);
  return (
    <div className="mx-auto max-w-3xl space-y-4 p-6">
      <h1 className="text-2xl font-semibold">{layout === "decisions" ? "Reviews" : "Connection reviews"}</h1>
      {ready ? <ReviewQueueCard layout={layout} emptyState="reassure" /> : null}
    </div>
  );
}
export const DestructiveSingleClickPending: Story = {
  render: () => (
    <TaskScreen
      initial={[pendingToolActionDestructiveInteraction]}
      executedSummary="Deleted 12 rows (Leads!A30:D41) from Q3 Growth Leads."
    />
  ),
};

export const DestructiveSingleClickExecuted: Story = {
  render: () => (
    <TaskScreen
      initial={[
        {
          ...pendingToolActionDestructiveInteraction,
          id: "interaction-tool-action-destructive-executed",
          status: "accepted",
          resolvedByUserId: "storybook-board",
          resolvedAt: new Date("2026-04-20T15:02:00.000Z"),
          result: {
            version: 1,
            outcome: "accepted",
            toolAction: {
              version: 1,
              status: "executed",
              resultSummary: "Deleted 12 rows (Leads!A30:D41) from Q3 Growth Leads.",
              updatedAt: "2026-04-20T15:02:04.000Z",
            },
          },
        },
      ]}
    />
  ),
};

export const DestructivePermissionDenied: Story = {
  render: () => (
    <TaskScreen
      initial={[pendingToolActionDestructiveInteraction]}
      forbidden
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Approve & run" }));
    await expect(
      await canvas.findByText("You do not have permission to approve this destructive action.", { exact: false }),
    ).toBeVisible();
  },
};

export const ReviewsPageDecisions: Story = {
  render: () => <QueueScreen layout="decisions" />,
};
export const ConnectionsQueue: Story = { render: () => <QueueScreen /> };
export const ConnectionsEmpty: Story = { render: () => <QueueScreen empty /> };
