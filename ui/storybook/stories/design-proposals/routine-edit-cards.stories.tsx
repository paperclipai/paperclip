import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  AgentMessage,
  ChatThreadFrame,
  ViewerMessage,
} from "../../prototypes/chat-record-cards/ChatThreadFrame";
import {
  RoutineEditDiffCard,
  RoutineEditNoticeCard,
} from "../../prototypes/routine-edit-cards/RoutineEditDiffCard";
import {
  COALESCED_MULTI_EDIT,
  CODIE_INSTRUCTIONS_EDIT,
  CREATED_ROUTINE_CARD,
  DELETED_ROUTINE_NOTICE,
  RESTORED_REVISION_EDIT,
  RESTRICTED_ROUTINE_NOTICE,
  SCHEDULE_AND_METADATA_EDIT,
  SUPERSEDED_EDIT,
} from "../../prototypes/routine-edit-cards/fixtures";

function RoutineEditFeedStoryHost({ narrow = false }: { narrow?: boolean }) {
  return (
    <ChatThreadFrame
      title="Codie"
      identifier="Agent chat"
      narrow={narrow}
    >
      <ViewerMessage>
        for your hourly review guidance, what is the set of PRs that are considered valid for you
        to push through? I basically want you to make sure you only deal with cryppadotta&apos;s
        prs and none other
      </ViewerMessage>

      <AgentMessage
        name="Codie"
        timestamp="6:47 AM"
        prose={
          <>
            <p>
              The hourly routine now handles only PRs that GitHub lists as authored by{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">cryppadotta</code>{" "}
              and that I can trace to your Paperclip work. That author rule applies to backlog
              items, handoffs, CI fixes, reviews, merges, and closeout. PRs with a different or
              unverified author are skipped.
            </p>
            <p>
              I saved and verified the rule in revision 20. It applies starting with the next
              hourly run.
            </p>
          </>
        }
      >
        <RoutineEditDiffCard data={CODIE_INSTRUCTIONS_EDIT} />
      </AgentMessage>
    </ChatThreadFrame>
  );
}

const meta = {
  id: "design-proposals-routine-edit-cards",
  title: "Design proposals/Components/Routine edit diff card in chat",
  component: RoutineEditFeedStoryHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/issues/PAP-13731"],
    docs: {
      description: {
        component:
          "Design proposal for rendering rich routine edit diff cards directly inside task and agent chat feeds whenever an agent creates, edits, or restores a routine. Reuses ChatRecordCardShell, ChatRecordSemanticChip, TaskChatDiffView, TaskChatDiffCounts, and buildLineDiff.",
      },
    },
    paperclip: {
      capabilities: ["routines/definition", "routines/history", "tasks/discussion"],
      home: "design-proposals",
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      exception:
        "Design exploration for presenting routine revision diffs and inline undo directly inside task and agent chat feeds.",
      notes:
        "Prototype routine edit diff card using Paperclip semantic tokens, unified diff hunks, structured field diffs, and non-destructive revision restore confirmation.",
    },
  },
  globals: { theme: "dark" },
} satisfies Meta<typeof RoutineEditFeedStoryHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CodieInstructionsEdit: Story = {
  name: "00 · Instructions edit (Codie rev 19 → 20)",
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = await canvas.findByTestId("chat-routine-edit-diff");
    await expect(card).toHaveTextContent("Hourly pull request follow-up");
    await expect(card).toHaveTextContent("Routine updated · rev 19 → 20");
    await expect(card).toHaveTextContent("cryppadotta");
    await userEvent.click(within(card).getByRole("button", { name: "Full diff" }));
    await expect(card).toHaveTextContent("Merge gate");
  },
};

export const ScheduleAndMetadataEdit: Story = {
  name: "01 · Schedule, status, assignee & instructions",
  render: () => (
    <ChatThreadFrame title="Triage automation setup" identifier="PAP-13740">
      <ViewerMessage>
        Move the weekly bug triage to every weekday at 9am PT, unpause it, assign it to you, and
        include Sentry traces in the instructions.
      </ViewerMessage>
      <AgentMessage
        name="Codie"
        timestamp="9:14 AM"
        prose={
          <p>
            Updated the schedule to weekdays at 9:00 AM PT, re-enabled the routine, assigned it to
            me, attached the triage token, and updated the instructions.
          </p>
        }
      >
        <RoutineEditDiffCard data={SCHEDULE_AND_METADATA_EDIT} />
      </AgentMessage>
    </ChatThreadFrame>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = await canvas.findByTestId("chat-routine-edit-diff");
    await expect(card).toHaveTextContent("Weekdays at 9:00 AM PT");
    await expect(card).toHaveTextContent("GITHUB_TRIAGE_TOKEN");
  },
};

export const CoalescedMultiEditTurn: Story = {
  name: "02 · Coalesced multi-edit turn (3 edits folded)",
  render: () => (
    <ChatThreadFrame title="Codie" identifier="Agent chat">
      <ViewerMessage>
        Bump the PR follow-up to every 30 minutes, trigger it when the PRs database changes, and
        keep the cryppadotta author filter.
      </ViewerMessage>
      <AgentMessage
        name="Codie"
        timestamp="10:05 AM"
        prose={
          <p>
            Done — I updated the schedule, added the database event trigger, and kept the author
            rule in place across revisions 19–21.
          </p>
        }
      >
        <RoutineEditDiffCard data={COALESCED_MULTI_EDIT} />
      </AgentMessage>
    </ChatThreadFrame>
  ),
};

export const InlineUndoFlow: Story = {
  name: "03 · Inline undo confirmation & restore",
  render: () => (
    <ChatThreadFrame title="Triage automation setup" identifier="PAP-13740">
      <AgentMessage
        name="Codie"
        timestamp="9:14 AM"
        prose={<p>Saved the updated schedule and secret binding in revision 8.</p>}
      >
        <RoutineEditDiffCard data={SCHEDULE_AND_METADATA_EDIT} defaultConfirmUndo />
      </AgentMessage>
    </ChatThreadFrame>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const confirm = await canvas.findByTestId("routine-edit-undo-confirm");
    await expect(confirm).toHaveTextContent("Restore revision 7 as revision 9?");
    await userEvent.click(within(confirm).getByRole("button", { name: /Restore rev 7/i }));
    await expect(canvas.getByTestId("chat-routine-edit-diff")).toHaveTextContent(
      "Restored rev 7 as rev 9",
    );
  },
};

export const RestoredAndSupersededStates: Story = {
  name: "04 · Restored revision & superseded edit",
  render: () => (
    <ChatThreadFrame title="Codie" identifier="Agent chat">
      <AgentMessage
        name="Codie"
        timestamp="6:47 AM"
        prose={<p>Updated the routine in revision 20 (since superseded by later edits).</p>}
      >
        <RoutineEditDiffCard data={SUPERSEDED_EDIT} />
      </AgentMessage>
      <AgentMessage
        name="Codie"
        timestamp="7:02 AM"
        prose={<p>Restored revision 19 as revision 21 per your request.</p>}
      >
        <RoutineEditDiffCard data={RESTORED_REVISION_EDIT} />
      </AgentMessage>
    </ChatThreadFrame>
  ),
};

export const RoutineCreatedCard: Story = {
  name: "05 · Routine created (rev 1)",
  render: () => (
    <ChatThreadFrame title="Docs maintenance" identifier="PAP-13742">
      <ViewerMessage>Set up a nightly routine to check for docs drift at 2am UTC.</ViewerMessage>
      <AgentMessage
        name="Codie"
        timestamp="11:30 PM"
        prose={<p>Created the nightly docs drift audit routine.</p>}
      >
        <RoutineEditDiffCard data={CREATED_ROUTINE_CARD} />
      </AgentMessage>
    </ChatThreadFrame>
  ),
};

export const NarrowMobileViewport: Story = {
  name: "06 · Narrow / mobile layout",
  args: { narrow: true },
};

export const EdgeNotices: Story = {
  name: "07 · Restricted & deleted fallbacks",
  render: () => (
    <ChatThreadFrame title="Routine history" identifier="PAP-13745">
      <AgentMessage name="Codie" timestamp="8:10 AM">
        <RoutineEditNoticeCard notice={RESTRICTED_ROUTINE_NOTICE} />
        <RoutineEditNoticeCard notice={DELETED_ROUTINE_NOTICE} />
      </AgentMessage>
    </ChatThreadFrame>
  ),
};
