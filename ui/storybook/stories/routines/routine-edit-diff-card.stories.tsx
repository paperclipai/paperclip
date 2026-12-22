import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  RoutineEditDiffCard,
  RoutineEditNoticeCard,
  type RoutineEditDiffCardData,
} from "@/components/task-chat/TaskChatRoutineEditCard";

const instructionsEditCard: RoutineEditDiffCardData = {
  id: "story-instructions-edit",
  kind: "updated",
  routineId: "routine-pr-followup",
  routineTitle: "Hourly pull request follow-up",
  routineHref: "/routines/routine-pr-followup",
  historyHref: "/routines/routine-pr-followup?tab=history",
  cadenceSummary: "Every hour",
  statusLabel: "Active",
  fromRevisionId: "rev-19",
  fromRevisionNumber: 19,
  toRevisionId: "rev-20",
  toRevisionNumber: 20,
  actorName: "Codie",
  timestamp: "6:47 AM",
  fieldChanges: [],
  beforeInstructions: [
    "# Hourly pull request follow-up",
    "",
    "Review open pull requests in paperclipai/paperclip and keep them moving.",
    "",
    "## Eligibility",
    "- Eligible PRs: any open PR created by our team.",
    "- Run checks and report blockers back to the owning issue.",
  ].join("\n"),
  afterInstructions: [
    "# Hourly pull request follow-up",
    "",
    "Review open pull requests in paperclipai/paperclip and keep them moving.",
    "",
    "## Eligibility",
    "- Eligible PRs: ONLY PRs GitHub lists as authored by `cryppadotta` that trace to Paperclip work.",
    "- Skip PRs with a different or unverified author across backlog, handoffs, CI fixes, reviews, merges, and closeout.",
    "- Run checks and report blockers back to the owning issue.",
  ].join("\n"),
  canRestore: true,
  restoreWarnings: [],
};

const structuralAndInstructionsCard: RoutineEditDiffCardData = {
  ...instructionsEditCard,
  id: "story-structural-edit",
  fromRevisionId: "rev-18",
  fromRevisionNumber: 18,
  toRevisionId: "rev-21",
  toRevisionNumber: 21,
  editCount: 3,
  cadenceSummary: "Weekdays at 9:00 AM",
  fieldChanges: [
    {
      key: "schedule",
      label: "Schedule",
      kind: "schedule",
      before: "Every hour",
      after: "Weekdays at 9:00 AM",
      detail: "0 9 * * 1-5",
    },
    {
      key: "status",
      label: "Status",
      kind: "status",
      before: "Paused",
      after: "Active",
    },
    {
      key: "assignee",
      label: "Assignee",
      kind: "assignee",
      before: "Maya",
      after: "Codie",
    },
  ],
  restoreWarnings: [
    'Webhook trigger "GitHub PR hook" will be recreated with a new URL and signing secret.',
  ],
};

const meta = {
  id: "routines-edit-diff-card",
  title: "Automation and structured work/Routines, schedules, and triggers/Edit diff card in chat",
  component: RoutineEditDiffCard,
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-3xl p-6">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production inline routine edit diff card rendered in TaskChatThread whenever an agent or person creates, updates, or restores a routine during a task or standing agent chat.",
      },
    },
    paperclip: {
      capabilities: ["routines/definition", "routines/management", "routines/triggers"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production RoutineEditDiffCard and RoutineEditNoticeCard hydrated from GET /api/routines/:id/revisions/:revisionId/diff via useRoutineEditItems.",
    },
  },
} satisfies Meta<typeof RoutineEditDiffCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const InstructionsEdit: Story = {
  args: {
    data: instructionsEditCard,
  },
};

export const CoalescedStructuralAndInstructionsEdit: Story = {
  args: {
    data: structuralAndInstructionsCard,
  },
};

export const InlineUndoConfirmation: Story = {
  args: {
    data: structuralAndInstructionsCard,
    defaultConfirmUndo: true,
  },
};

export const SupersededEdit: Story = {
  args: {
    data: {
      ...instructionsEditCard,
      supersededByRevisionNumber: 23,
    },
  },
};

export const RestrictedFallback: Story = {
  args: {
    data: instructionsEditCard,
  },
  render: () => (
    <RoutineEditNoticeCard
      notice={{
        kind: "restricted",
        routineTitle: "Hourly pull request follow-up",
        revisionNumber: 20,
        message: "You don't have access to view this routine's revision diff.",
      }}
    />
  ),
};
