import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  ExperimentalMinichatSettingPreview,
  MinichatPrototype,
} from "../../prototypes/minichat/MinichatPrototype";

const meta = {
  id: "agent-chat-minichat",
  title: "Tasks and conversations/Agent conversations and project handoff/Minichat",
  component: MinichatPrototype,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Reusable floating, draggable Minichat window that any page can trigger via a header icon. Messages continue in the user's standing 1:1 agent chat while attaching minimal, invisible page-context metadata surfaced through a quiet 'Sent from <kind>' indicator with hover details. Gated behind Settings → Experimental → Minichat.",
      },
    },
    paperclip: {
      capabilities: ["agent-chat/discovery", "agent-chat/history"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production MinichatWindow, MinichatTriggerButton, SentFromContextBadge, and ExperimentalMinichatSetting rendered across Record, Database, Agent Config, Routine, and Skill host scenes.",
    },
  },
  render: (args) => <MinichatPrototype key={JSON.stringify(args)} {...args} />,
} satisfies Meta<typeof MinichatPrototype>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RecordPageDark: Story = {
  name: "01 · Record page · Open (Dark)",
  args: {
    page: "record",
    initialOpen: true,
  },
};

export const RecordPageLight: Story = {
  name: "02 · Record page · Open (Light)",
  globals: { theme: "light" },
  args: {
    page: "record",
    initialOpen: true,
  },
};

export const SentFromHoverDetails: Story = {
  name: "03 · Sent from record · Hover details",
  args: {
    page: "record",
    initialOpen: true,
    initialHoverDetailsOpen: true,
  },
};

export const AgentPickerOpen: Story = {
  name: "04 · Agent picker open",
  args: {
    page: "record",
    initialOpen: true,
    initialPickerOpen: true,
    unreadCounts: { "agent-qa": 3, "agent-cto": 1 },
  },
};

export const DatabasePageDragged: Story = {
  name: "05 · Database page · Draggable & repositioned",
  args: {
    page: "database",
    initialOpen: true,
    initialOffset: { x: -160, y: 42 },
  },
};

export const AgentConfigPage: Story = {
  name: "06 · Agent config · Default to this agent",
  args: {
    page: "agent_config",
    initialOpen: true,
  },
};

export const RoutinePage: Story = {
  name: "07 · Routine page · Assigned agent default",
  args: {
    page: "routine",
    initialOpen: true,
  },
};

export const SkillPage: Story = {
  name: "08 · Skill page · Skill context",
  args: {
    page: "skill",
    initialOpen: true,
  },
};

export const MinimizedPillAndAnimations: Story = {
  name: "09 · Minimized pill & Animations playground",
  args: {
    page: "record",
    initialOpen: true,
    initialMinimized: true,
    initialAgentWorking: true,
    showAnimationControls: true,
  },
};

export const ExperimentalSettingToggle: Story = {
  name: "10 · Settings · Experimental toggle",
  render: () => <ExperimentalMinichatSettingPreview />,
};
