import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ResponsibilityCoordinationPreview } from "../../support/design-proposals/workflow-coordination/ResponsibilityCoordinationPreview";

const meta = {
  id: "design-responsibility-coordination",
  title: "Design proposals/Pages/Responsibilities/Single-page coordination",
  component: ResponsibilityCoordinationPreview,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/responsibilities/feature-launches"],
    docs: {
      description: {
        component:
          "Single-page multiplayer Responsibility design modeled on RoutinePage. Header omits the pencil action and moves company-wide/restricted access into the kebab menu. Left rail shows a single-line Status toggle (no stats summary or owner block), optional numeric Evaluation, cooperating Routines (opening a drag-resizable single-column RoutinePage slide-over drawer with 'When this runs', extracted Skills, MarkdownEditor instructions, and full-page expand), linked Record Databases (opening a drag-resizable Database drawer with Table/Board views of records rather than a single record), reusable Requirements (with dedicated 'On database' row, structured visual rule tokens, and full-page Requirement editor), and aggregated Skills with per-routine provenance. Right column pairs a context-tagged Primary Agent (Maia) prompt with Needs your review, MarkdownEditor Standards, and active/waiting Work.",
      },
    },
    paperclip: {
      capabilities: [
        "routines/definition",
        "routines/triggers",
        "records/record-documents-and-tasks",
        "steering/approval-queue",
      ],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested single-page Responsibility, Routine drawer, Database drawer, Requirement page, and Primary Agent chat coordination exploration before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, AgentAvatar, ToggleSwitch, MarkdownEditor, MarkdownBody, StatusGlyph, IssueStatusBadge, Popover, Sheet, Input, and SelectPopover. All slide-over drawers support pointer/keyboard drag-resizing and full-page expansion next to Close.",
    },
  },
} satisfies Meta<typeof ResponsibilityCoordinationPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FeatureLaunchesMultiRoutine: Story = {};

export const OrganicDiscoveryWithEvaluation: Story = {
  args: { scenario: "organicDiscovery" },
};

export const SingleRoutineSupportRestricted: Story = {
  args: { scenario: "supportInbox" },
};

export const RoutineDrawerOpen: Story = {
  args: { defaultOpenRoutineId: "rtn-film-script" },
};

export const DatabaseDrawerOpen: Story = {
  args: { defaultOpenDatabaseId: "db-campaigns" },
};

export const LinkedRecordDrawerOpen: Story = {
  args: { defaultOpenRecordId: "rec-github-review-bots" },
};

export const RequirementPopoverOpen: Story = {
  args: { defaultOpenRequirementId: "req-visuals-approved" },
};

export const RequirementFullPageExpanded: Story = {
  args: { defaultFullPageRequirementId: "req-visuals-approved" },
};

export const EditingStandardsInline: Story = {
  args: { defaultEditingStandards: true },
};

export const Light: Story = {
  globals: { theme: "light" },
};

export const Phone: Story = {
  args: { shell: false },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const ApproveUnblocksWaitingTasksJourney: Story = {
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Clean header/rail invariants: no top-right pencil, no Owner field, no stats clutter, zero raw CEL", async () => {
      await expect(await canvas.findByRole("heading", { name: "Feature Launches" })).toBeVisible();
      await expect(canvas.queryByRole("button", { name: "Edit standards" })).not.toBeInTheDocument();
      await expect(canvas.queryByText("Owner & access")).not.toBeInTheDocument();
      await expect(canvasElement.textContent).not.toContain("reviews waiting");
      await expect(canvasElement.textContent).not.toContain("r.props.");
      await expect(canvasElement.textContent).not.toContain("rows.all(");
    });

    await step("Clicking Campaigns opens the Campaigns Database table in a resizable drawer, not a single record", async () => {
      await userEvent.click(canvas.getByRole("button", { name: "Open database: Campaigns" }));
      const body = within(canvasElement.ownerDocument.body);
      await expect(await body.findByRole("table", { name: "Campaigns records table" })).toBeVisible();
      await expect(body.getByText("Slack Two-Way Thread Sync")).toBeVisible();
      await expect(body.getByRole("separator", { name: "Resize drawer" })).toBeInTheDocument();
      await userEvent.click(body.getByRole("button", { name: "Close drawer" }));
    });

    await step("Editing Standards mounts Paperclip's production MarkdownEditor", async () => {
      await userEvent.click(canvas.getByRole("button", { name: /^Edit$/i }));
      const editor = await canvas.findByRole("textbox", { name: "Responsibility standards Markdown" });
      await expect(editor).toBeVisible();
      await expect(canvasElement.querySelector(".paperclip-mdxeditor")).not.toBeNull();
      await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    });

    await step("Approving Messaging Brief clears the review and unblocks waiting Wave 1 tasks", async () => {
      const task412 = canvas.getByTestId("work-task-PAP-412");
      await expect(task412).toHaveTextContent("Waiting on Messaging brief sign-off");

      const reviewCard = canvas.getByTestId("pending-review-rev-msg-1");
      await userEvent.click(within(reviewCard).getByRole("button", { name: "Approve" }));

      await expect(canvas.queryByTestId("pending-review-rev-msg-1")).not.toBeInTheDocument();
      await expect(canvas.getByTestId("work-task-PAP-412")).not.toHaveTextContent(
        "Waiting on Messaging brief sign-off",
      );
      await expect(await canvas.findByRole("status")).toHaveTextContent("2 waiting tasks are now ready");
    });
  },
};
