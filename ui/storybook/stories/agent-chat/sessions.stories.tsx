import type { Meta, StoryObj } from "@storybook/react-vite";
import { SessionsPrototype } from "../../prototypes/sessions/SessionsPrototype";

const meta = {
  id: "agent-conversations-sessions",
  title: "Tasks and conversations/Agent conversations and project handoff/Sessions",
  component: SessionsPrototype,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Sessions (ORG-1423): Craft-style work threads with agents. A session is a task the signed-in person touched that an agent owns. Filters map task statuses (Needs review = in review or blocked), Flagged reuses task pins, Archived reuses the inbox archive, Labels are task labels. The reading pane is the production task thread; the board is the task kanban. Production Layout and page run against an in-memory API.",
      },
    },
    paperclip: {
      "capabilities": [
        "agent-chat/history"
      ],
      "status": "proposed",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Production Layout, Sessions page, KanbanBoard and task thread over in-memory sessions. New session opens the production New task dialog with the default agent. Sends append locally; no agents run."
    },
  },
  render: (args) => <SessionsPrototype key={JSON.stringify(args)} {...args} />,
} satisfies Meta<typeof SessionsPrototype>;
export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = { name: "01 · List, nothing selected", args: { scenario: "list" } };
export const Selected: Story = { name: "02 · Session selected", args: { scenario: "selected" } };
export const Board: Story = { name: "03 · Board", args: { scenario: "board" } };
export const Empty: Story = { name: "04 · No sessions yet", args: { scenario: "empty" } };
export const Panes: Story = { name: "05 · Three panes, one blank", args: { scenario: "panes" } };
