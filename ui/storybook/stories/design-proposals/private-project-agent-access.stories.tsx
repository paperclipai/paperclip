import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { PrivateProjectAgentAccessProposal } from "../../support/design-proposals/PrivateProjectAgentAccessProposal";

const meta = {
  id: "design-private-project-agent-access",
  title: "Design proposals/Patterns/Private project agent access",
  component: PrivateProjectAgentAccessProposal,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/issues"],
    docs: {
      description: {
        component:
          "Design proposal for adding agents to private projects inline during task creation, on blocked task recovery, and in project access management. All three tabs share local fixture state so granting or revoking Mayer's access to F500 updates the composer, assignee picker, blocked task recovery card, and project access list together. No production APIs or permissions change.",
      },
    },
    paperclip: {
      capabilities: ["projects/privacy", "tasks/create", "recovery/source-action"],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested UI design for adding agents to private projects inline during task creation, on blocked task recovery, and in project access management before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, AgentAvatar, InlineBanner, IssueStatusBadge, TaskChatBubble, TaskChatLiveRunPill, Badge, Button, Input, and Popover. Demonstrates the inline composer warning and one-click add flow, assignee picker access indicators, read-only non-manager state, blocked task recovery with Add & retry, and project access management with the human-intersection security note. Fixture state only; does not prove server authorization or persistence.",
    },
  },
} satisfies Meta<typeof PrivateProjectAgentAccessProposal>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NewTaskWarning: Story = {};

export const NewTaskWarningLight: Story = {
  globals: { theme: "light" },
};

export const NewTaskAssigneePicker: Story = {
  args: { initialAssigneePickerOpen: true },
};

export const NewTaskAccessAdded: Story = {
  args: { initialMemberAgentIds: ["codex", "researcher", "mayer"] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByTestId("composer-private-project-warning")).not.toBeInTheDocument();
    await expect(canvas.getByRole("button", { name: "Create task" })).toBeEnabled();
  },
};

export const NewTaskReadOnly: Story = {
  args: { canManage: false },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Mayer doesn’t have access to F500")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Add Mayer to F500" })).not.toBeInTheDocument();
    await expect(canvas.getByText(/Only the project owner, a team lead, or an admin/)).toBeVisible();
  },
};

export const BlockedTaskRecovery: Story = {
  args: { initialSurface: "recovery" },
};

export const ProjectAccessSheet: Story = {
  args: { initialSurface: "project-access" },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const InlineAddJourney: Story = {
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);
    await step("Warn inline and disable send before Mayer is added", async () => {
      await expect(await canvas.findByText("Mayer doesn’t have access to F500")).toBeVisible();
      await expect(
        canvas.getByRole("button", { name: "Create task (agent needs project access)" }),
      ).toBeDisabled();
    });
    await step("Add Mayer inline and unlock task creation", async () => {
      await userEvent.click(canvas.getByRole("button", { name: "Add Mayer to F500" }));
      await expect(await canvas.findByTestId("composer-private-project-added")).toBeVisible();
      const createButton = canvas.getByRole("button", { name: "Create task" });
      await expect(createButton).toBeEnabled();
      await userEvent.click(createButton);
      await expect(await canvas.findByText(/Created DEMO-43 in F500 assigned to Mayer/)).toBeVisible();
    });
    await step("Verify Mayer appears in Project access", async () => {
      await userEvent.click(canvas.getByRole("tab", { name: "Project access" }));
      await expect(await canvas.findByTestId("access-member-mayer")).toBeVisible();
    });
  },
};

export const RecoveryJourney: Story = {
  args: { initialSurface: "recovery" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Mayer doesn’t have access to F500")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Add Mayer to F500 & retry" }));
    await waitFor(() =>
      expect(
        canvas.getByText(/Got access to F500\. I’ve reviewed the pipeline/),
      ).toBeVisible(),
    );
  },
};

export const AddFailureRetry: Story = {
  args: { failAdd: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Add Mayer to F500" }));
    await expect(
      await canvas.findByText("Couldn’t add project access. No permissions changed. Try again."),
    ).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(await canvas.findByTestId("composer-private-project-added")).toBeVisible();
  },
};
