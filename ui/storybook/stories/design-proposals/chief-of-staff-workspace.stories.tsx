import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ChiefOfStaffWorkspacePreview } from "../../support/design-proposals/ChiefOfStaffWorkspacePreview";

const meta = {
  id: "design-chief-of-staff-workspace",
  title: "Design proposals/Pages/Chief of staff workspace",
  component: ChiefOfStaffWorkspacePreview,
  args: {
    initialPanelOpen: true,
    initialActiveTab: "tasks",
    needsAttention: false,
    storageKeySuffix: "default",
  },
  argTypes: {
    initialPanelOpen: {
      control: "boolean",
      description: "Whether the Claude Projects-inspired right workspace panel starts open.",
    },
    initialActiveTab: {
      control: "select",
      options: ["tasks", "context", "files", "team"],
      description: "Initial active tab in the right-hand workspace panel.",
    },
    needsAttention: {
      control: "boolean",
      description: "Include an inline pending decision card in Chief of Staff chat and a blocked subtask in the Tasks tab.",
    },
    storageKeySuffix: {
      control: "text",
      description: "Isolates persisted pane width preferences per story variant.",
    },
  },
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/chats/chief-of-staff"],
    docs: {
      description: {
        component:
          "Claude Projects-inspired Chief of Staff chat workspace staged under Design proposals. The primary pane centers the human conversation with Chief of Staff (TaskChatBubble, CoordinatorPresentation, inline task references, pending decision cards, and composer). The resizable, maximizable, and collapsible right pane uses Paperclip's real SidePanelTabs, SidePanelLauncher, SidePanelWindowControls, and useSidePanelTabs with a default Tasks tab showing delegated parent tasks and nested subtasks assigned to specialist agents alongside Context (editable project instructions and team roster) and Files (shared briefs and specs).",
      },
    },
    paperclip: {
      capabilities: [
        "agent-chat/history",
        "agent-chat/handoff",
        "tasks/organize",
        "documents-artifacts/documents",
        "navigation-preferences/navigation",
        "inbox-search/decisions",
      ],
      home: "design-proposals",
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      exception:
        "Claude Projects-inspired Chief of Staff chat workspace staged under Design proposals for review before production route adoption.",
      notes:
        "Composes real DesignPageShell, DesignSidebar, SidePanelTabs, SidePanelLauncher, SidePanelWindowControls, SidePanelToggleButton, useSidePanelTabs, TaskChatBubble, CoordinatorPresentation, CoordinatorChatPendingQuestion, StatusIcon, IssueStatusBadge, AgentAvatar, MarkdownBody, NewIssueDialog, and CommandPalette against synthetic local fixtures. Filtering, subtask expansion, status updates, instruction editing, document previews, decision resolution, and chat replies operate on local fixture state and do not verify backend persistence, permissions, or live agent execution.",
    },
  },
} satisfies Meta<typeof ChiefOfStaffWorkspacePreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultWorkspace: Story = {};

export const LightMode: Story = {
  globals: { theme: "light" },
  args: { storageKeySuffix: "light" },
};

export const DarkMode: Story = {
  globals: { theme: "dark" },
  args: { storageKeySuffix: "dark" },
};

export const InteractiveTaskDrilldown: Story = {
  args: { storageKeySuffix: "interactive" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // 1. Verify initial Tasks panel and nested subtasks render
    await canvas.findByTestId("cos-tasks-panel");
    await expect(canvas.getByTestId("subtask-row-PAP-502")).toBeVisible();

    // 2. Collapse and re-expand subtasks on PAP-501
    const toggleSubtasks = canvas.getByRole("button", { name: /Collapse subtasks for PAP-501/ });
    await userEvent.click(toggleSubtasks);
    await waitFor(() => expect(canvas.queryByTestId("subtask-row-PAP-502")).toBeNull());

    await userEvent.click(canvas.getByRole("button", { name: /Expand subtasks for PAP-501/ }));
    await expect(canvas.getByTestId("subtask-row-PAP-502")).toBeVisible();

    // 3. Filter tasks by Review, verify filtered groups can collapse/expand, then reset to All
    const filterGroup = canvas.getByRole("group", { name: "Task status filter" });
    await userEvent.click(within(filterGroup).getByRole("button", { name: /Review/ }));
    await expect(canvas.getByTestId("subtask-row-PAP-503")).toBeVisible();
    await waitFor(() => expect(canvas.queryByTestId("task-row-PAP-511")).toBeNull());

    await userEvent.click(canvas.getByRole("button", { name: /Collapse subtasks for PAP-501/ }));
    await waitFor(() => expect(canvas.queryByTestId("subtask-row-PAP-503")).toBeNull());
    await userEvent.click(canvas.getByRole("button", { name: /Expand subtasks for PAP-501/ }));
    await expect(canvas.getByTestId("subtask-row-PAP-503")).toBeVisible();

    await userEvent.click(within(filterGroup).getByRole("button", { name: /All/ }));
    await expect(canvas.getByTestId("task-row-PAP-511")).toBeVisible();

    // 4. Click PAP-501 to open its Task Detail tab
    await userEvent.click(canvas.getByTestId("chat-task-ref-PAP-501"));
    await expect(await canvas.findByTestId("task-detail-PAP-501")).toBeVisible();

    // 5. Switch to Context tab and confirm project instructions render
    await userEvent.click(canvas.getByRole("tab", { name: /^Context$/ }));
    await expect(await canvas.findByTestId("cos-context-panel")).toBeVisible();
    await expect(canvas.getByText(/Workspace mission/)).toBeVisible();

    // 6. Switch to Files tab and open a project document tab
    await userEvent.click(canvas.getByRole("tab", { name: /^Files/ }));
    await expect(await canvas.findByTestId("cos-files-panel")).toBeVisible();
    await userEvent.click(canvas.getByTestId("file-card-doc-launch-brief"));
    await expect(await canvas.findByTestId("document-detail-doc-launch-brief")).toBeVisible();

    // 7. Send a message in the Chief of Staff chat composer
    const composer = canvas.getByRole("textbox", { name: "Message Chief of Staff" });
    await userEvent.type(composer, "Prioritize PAP-503 review after lunch.");
    await userEvent.click(canvas.getByRole("button", { name: "Send message" }));
    await expect(await canvas.findByText(/review after lunch\./i)).toBeVisible();
    await expect(await canvas.findByText(/passed that direction along to the team/i)).toBeVisible();
  },
};

export const NeedsAttention: Story = {
  args: {
    needsAttention: true,
    storageKeySuffix: "needs-attention",
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // Blocked subtask is visible in Tasks tab and pending decision renders in chat
    await expect(await canvas.findByTestId("subtask-row-PAP-507")).toBeVisible();
    await expect(await canvas.findByTestId("cos-pending-decision")).toBeVisible();

    // Resolve the decision via the real CoordinatorChatPendingQuestion radio + submit control
    await userEvent.click(
      await canvas.findByRole("radio", { name: /Pause affected subtasks immediately/ }),
    );
    await userEvent.click(canvas.getByRole("button", { name: "Confirm policy" }));

    await waitFor(() =>
      expect(canvas.getByTestId("cos-decision-resolved-banner")).toBeVisible(),
    );
  },
};

export const RightPaneCollapsed: Story = {
  args: {
    initialPanelOpen: false,
    storageKeySuffix: "collapsed",
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(await canvas.findByTestId("cos-primary-chat")).toBeVisible();
    await expect(canvas.queryByTestId("cos-tasks-panel")).toBeNull();

    // Reopen via SidePanelToggleButton
    await userEvent.click(canvas.getByRole("button", { name: "Toggle side panel" }));
    await expect(await canvas.findByTestId("cos-tasks-panel")).toBeVisible();
  },
};
