import type { Meta, StoryObj } from "@storybook/react-vite";
import { ChatFrame } from "../../prototypes/chat-task-events/ChatFrame";
import { Briefing, LivingTaskCards, MiniBoard, TwoLists } from "../../prototypes/chat-task-mix/GroupedVariants";
import { LinesOnly, LinesWithMissingEvents } from "../../prototypes/chat-task-mix/LineVariants";
import {
  ActionDock,
  ColumnAsks,
  MarginNotes,
  QuietHistory,
  TaskLanes,
} from "../../prototypes/chat-task-mix/SpatialVariants";
import { AsksAndAnswers, MayerTellsYou, ThreeWeights, TodayMix } from "../../prototypes/chat-task-mix/StreamVariants";

const meta = {
  id: "design-proposals-chat-task-mix",
  title: "Design proposals/Components/Tasks and requests in agent chat",
  component: ChatFrame,
  parameters: {
    layout: "fullscreen",
    designProposalTheme: false,
    initialEntries: ["/PAP/chats/mayer"],
    docs: {
      description: {
        component:
          "Design experiment, round two: ten ways to show tasks and requests together in an agent chat. Every story renders the same eleven events on four tasks: three that need the viewer, three task milestones and five closed requests. Stories 11 and 12 are a follow-up that keeps the quiet lines from 03 and drops its dock.",
      },
    },
    paperclip: {
      capabilities: ["agent-chat/history", "inbox-search/decisions"],
      home: "design-proposals",
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      exception: "Design experiment comparing ten presentations of tasks and requests in an agent chat. Kept as a record of the exploration.",
      notes:
        "Static chat frame built from the production class strings. The baseline mounts a frozen copy of the receipt card from before the quiet lines and the shipped created-task card, and approximates the question form and the suggestion; the ten variants are prototypes on fixtures with no data fetching or navigation.",
    },
  },
  globals: { theme: "dark" },
} satisfies Meta<typeof ChatFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Today: Story = {
  name: "00 · Before, with the full mix",
  args: { label: "BEFORE", title: "Cards, same thread", note: "Three of the eleven events get no card: the move to review, the open approval and the finish (prose only)." },
  render: (args) => <ChatFrame {...args}><TodayMix /></ChatFrame>,
};

export const Weights: Story = {
  name: "01 · Three weights",
  args: { label: "01", title: "Three weights", note: "One stream in time order. Cards need you, bars are task milestones, lines are closed requests." },
  render: (args) => <ChatFrame {...args}><ThreeWeights /></ChatFrame>,
};

export const LivingCards: Story = {
  name: "02 · Living task cards",
  args: { label: "02", title: "Living task cards", note: "The task is the unit. Its history sits inside it; an open request is its footer." },
  render: (args) => <ChatFrame {...args}><LivingTaskCards /></ChatFrame>,
};

export const Dock: Story = {
  name: "03 · Action dock",
  args: { label: "03", title: "Action dock", note: "What needs you waits above the composer, one at a time. The thread keeps quiet history." },
  render: (args) => <ChatFrame {...args} dock={<ActionDock />}><QuietHistory /></ChatFrame>,
};

export const AskAnswer: Story = {
  name: "04 · Asks and answers",
  args: { label: "04", title: "Asks and answers", note: "A request is a call and a response. Agents ask on the left; you answer on the right." },
  render: (args) => <ChatFrame {...args}><AsksAndAnswers /></ChatFrame>,
};

export const BriefingCard: Story = {
  name: "05 · Briefing",
  args: { label: "05", title: "Briefing", note: "One card for the whole gap: what needs you, what moved, what closed." },
  render: (args) => <ChatFrame {...args}><Briefing /></ChatFrame>,
};

export const Board: Story = {
  name: "06 · Mini board",
  args: { label: "06", title: "Mini board", note: "State, not events. Each task sits in its status column; a request rides on its tile." },
  render: (args) => <ChatFrame {...args}><MiniBoard /></ChatFrame>,
};

export const Lanes: Story = {
  name: "07 · Task lanes",
  args: { label: "07", title: "Task lanes", note: "A lane per task. Read down for one task, across for one moment." },
  render: (args) => <ChatFrame {...args}><TaskLanes /></ChatFrame>,
};

export const Narrated: Story = {
  name: "08 · Mayer tells you",
  args: { label: "08", title: "Mayer tells you", note: "No system cards. The agent reports tasks and asks inside its own message." },
  render: (args) => <ChatFrame {...args}><MayerTellsYou /></ChatFrame>,
};

export const Margin: Story = {
  name: "09 · Margin notes",
  args: { label: "09", title: "Margin notes", note: "Only requests enter the conversation. Everything that already happened sits in the margin." },
  render: (args) => <ChatFrame {...args} aside={<MarginNotes />}><ColumnAsks /></ChatFrame>,
};

export const Lists: Story = {
  name: "10 · Two lists",
  args: { label: "10", title: "Two lists", note: "Requests are your to-do list; tasks are the agents'. Closed requests are checked off." },
  render: (args) => <ChatFrame {...args}><TwoLists /></ChatFrame>,
};

export const LinesNoDock: Story = {
  name: "11 · Lines only",
  args: { label: "11", title: "Lines only", note: "03 without the dock, on today's events. Created and closed requests become lines; open requests stay today's cards." },
  render: (args) => <ChatFrame {...args}><LinesOnly /></ChatFrame>,
};

export const LinesPlus: Story = {
  name: "12 · Lines, plus the missing events",
  args: { label: "12", title: "Lines, plus the missing events", note: "Adds what the chat does not receive today: the move to review, the finish and the open approval." },
  render: (args) => <ChatFrame {...args}><LinesWithMissingEvents /></ChatFrame>,
};
