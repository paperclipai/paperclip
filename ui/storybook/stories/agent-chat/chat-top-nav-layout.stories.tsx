import { expect, userEvent, within } from "storybook/test";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { AgentChatPrototype } from "../../prototypes/agent-chat/AgentChatPrototype";

const meta = {
  id: "agent-chat-dec-chat-layout",
  title: "Tasks and conversations/Agent conversations and project handoff/Chat top-nav layout",
  component: AgentChatPrototype,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Default desktop chat layout inside the real Paperclip Layout and AgentChat pages. Shows the pinned agent avatar grid at the top of the sidebar, uses a top-navigation agent picker instead of a secondary desktop agent list, and keeps the 3D agent character watching the cursor for the active conversation.",
      },
    },
    paperclip: {
      capabilities: ["agent-chat/discovery", "agent-chat/history"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts production Layout, CoordinatorSidebar, BreadcrumbBar, AgentConversationsSidebar (topNavSwitcher), and AgentChat backed by in-memory Storybook fixtures.",
    },
  },
  args: {
    sidebarScenario: "conversation",
    scenario: "returning",
    contextInitiallyOpen: false,
    coordinator: true,
  },
  render: (args) => <AgentChatPrototype key={JSON.stringify(args)} {...args} />,
} satisfies Meta<typeof AgentChatPrototype>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopTopNav: Story = {
  name: "01 · Desktop · Top nav switcher (Dark)",
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" }, { timeout: 10_000 });
    await expect(grid).toBeVisible();
    await expect(await within(grid).findByRole("button", { name: "Pin agent" }, { timeout: 10_000 })).toBeVisible();
    await expect(
      await canvas.findByRole("button", { name: /Switch agent\. Currently Researcher/ }, { timeout: 10_000 }),
    ).toBeVisible();
    await expect(
      await canvas.findByRole("button", { name: "More actions for Researcher" }, { timeout: 10_000 }),
    ).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /Pin Researcher/ })).toBeNull();
    await expect(canvas.queryByRole("navigation", { name: "Agent conversations" })).toBeNull();
  },
};

export const DesktopTopNavLight: Story = {
  name: "02 · Desktop · Top nav switcher (Light)",
  globals: { theme: "light" },
};

export const AgentPickerOpen: Story = {
  name: "03 · Desktop · Agent picker open",
  args: {
    unreadMessageCounts: { "chat-analyst": 3, "chat-writer": 12 },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    await expect(
      await canvas.findByRole("region", { name: "Pinned agents" }, { timeout: 10_000 }),
    ).toBeVisible();
    const trigger = await canvas.findByRole(
      "button",
      { name: /Switch agent\. Currently Researcher/ },
      { timeout: 10_000 },
    );
    await userEvent.click(trigger);
    const dialog = await page.findByRole("dialog");
    await expect(await within(dialog).findByPlaceholderText("Search by name or role…")).toBeVisible();
    await expect(await within(dialog).findByLabelText("3 unread messages from Analyst")).toHaveTextContent("3");
  },
};

export const ContextPanelOpen: Story = {
  name: "04 · Desktop · Context panel open",
  args: {
    contextInitiallyOpen: true,
  },
};

export const UnreadOtherChats: Story = {
  name: "05 · Desktop · Unread badge in top nav",
  args: {
    unreadMessageCounts: { "chat-analyst": 3, "chat-writer": 12 },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const grid = await canvas.findByRole("region", { name: "Pinned agents" }, { timeout: 10_000 });
    await expect(await within(grid).findByLabelText("3 unread messages from Analyst")).toHaveTextContent("3");
    await expect(
      await canvas.findByLabelText("15 unread messages in other chats"),
    ).toHaveTextContent("15");
  },
};
