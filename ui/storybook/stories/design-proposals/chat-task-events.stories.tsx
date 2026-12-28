import type { Meta, StoryObj } from "@storybook/react-vite";
import { ChatFrame } from "../../prototypes/chat-task-events/ChatFrame";
import {
  Digest,
  LogLines,
  TaskCards,
  TaskChips,
  TimelineRail,
  TodayEvents,
} from "../../prototypes/chat-task-events/StreamVariantsA";
import { Ledger, SystemNotes, ViewerSide } from "../../prototypes/chat-task-events/StreamVariantsB";
import { DockedTray, PanelPointer, TasksPanel } from "../../prototypes/chat-task-events/SurfaceVariants";

const meta = {
  id: "design-proposals-chat-task-events",
  title: "Design proposals/Components/Task events in agent chat",
  component: ChatFrame,
  parameters: {
    layout: "fullscreen",
    designProposalTheme: false,
    initialEntries: ["/PAP/chats/mayer"],
    docs: {
      description: {
        component:
          "Design experiment: ten ways to show task decisions inside an agent chat, beside the receipt cards the chat had before the quiet lines. Every story uses the same reply, the same five decisions and the same three tasks.",
      },
    },
    paperclip: {
      capabilities: ["agent-chat/history", "inbox-search/decisions"],
      home: "design-proposals",
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      exception: "Design experiment comparing ten presentations of task decisions in an agent chat. Kept as a record of the exploration.",
      notes:
        "Static chat frame built from the production class strings. The baseline mounts a frozen copy of the receipt card from before the quiet lines; the ten variants are prototypes on fixtures with no data fetching or navigation.",
    },
  },
  globals: { theme: "dark" },
} satisfies Meta<typeof ChatFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Today: Story = {
  name: "00 · Before (receipt cards)",
  args: { label: "BEFORE", title: "Receipt cards", note: "One bordered card per decision, 24px apart. Five decisions outweigh the reply." },
  render: (args) => <ChatFrame {...args}><TodayEvents /></ChatFrame>,
};

export const QuietLogLines: Story = {
  name: "01 · Quiet log lines",
  args: { label: "01", title: "Quiet log lines", note: "Same weight as “Ran two commands”. No cards; one line per decision." },
  render: (args) => <ChatFrame {...args}><LogLines /></ChatFrame>,
};

export const OneCardPerTask: Story = {
  name: "02 · One card per task",
  args: { label: "02", title: "One card per task", note: "Grouped by task. Title and status lead; decisions are sub-rows." },
  render: (args) => <ChatFrame {...args}><TaskCards /></ChatFrame>,
};

export const CollapsedDigest: Story = {
  name: "03 · Collapsed digest",
  args: { label: "03", title: "Collapsed digest", note: "One row for the whole burst. Resting state." },
  render: (args) => <ChatFrame {...args}><Digest /></ChatFrame>,
};

export const CollapsedDigestExpanded: Story = {
  name: "03b · Collapsed digest, expanded",
  args: { label: "03b", title: "Collapsed digest, expanded", note: "Click the row to read the five decisions." },
  render: (args) => <ChatFrame {...args}><Digest expanded /></ChatFrame>,
};

export const Chips: Story = {
  name: "04 · Task chips",
  args: { label: "04", title: "Task chips", note: "Tasks as inline references under the reply. One chip per task; detail on hover." },
  render: (args) => <ChatFrame {...args}><TaskChips /></ChatFrame>,
};

export const Timeline: Story = {
  name: "05 · Timeline rail",
  args: { label: "05", title: "Timeline rail", note: "A journal with a time gutter. Clock times replace relative ones." },
  render: (args) => <ChatFrame {...args}><TimelineRail /></ChatFrame>,
};

export const CenteredSystemNotes: Story = {
  name: "06 · Centered system notes",
  args: { label: "06", title: "Centered system notes", note: "Decisions as conversation metadata, like a date divider." },
  render: (args) => <ChatFrame {...args}><SystemNotes /></ChatFrame>,
};

export const YourSide: Story = {
  name: "07 · Your side of the thread",
  args: { label: "07", title: "Your side of the thread", note: "What you decided sits on your side. System closes stay neutral." },
  render: (args) => <ChatFrame {...args}><ViewerSide /></ChatFrame>,
};

export const LedgerTable: Story = {
  name: "08 · Ledger",
  args: { label: "08", title: "Ledger", note: "One table: outcome, request, task, time. Built for scanning." },
  render: (args) => <ChatFrame {...args}><Ledger /></ChatFrame>,
};

export const Docked: Story = {
  name: "09 · Docked tray",
  args: { label: "09", title: "Docked tray", note: "Tasks are state, not messages. They stay above the composer; the thread stays clean." },
  render: (args) => <ChatFrame {...args} dock={<DockedTray />} />,
};

export const DockedCollapsed: Story = {
  name: "09b · Docked tray, collapsed",
  args: { label: "09b", title: "Docked tray, collapsed", note: "Resting state: one line with a status glyph per task." },
  render: (args) => <ChatFrame {...args} dock={<DockedTray expanded={false} />} />,
};

export const SidePanel: Story = {
  name: "10 · Tasks panel",
  args: { label: "10", title: "Tasks panel", note: "The thread keeps a one-line pointer. Tasks and their decisions live in a side-panel tab." },
  render: (args) => <ChatFrame {...args} aside={<TasksPanel />}><PanelPointer /></ChatFrame>,
};
