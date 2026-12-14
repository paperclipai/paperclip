import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { RecordPlanChecklistPreview } from "../../support/design-proposals/workflow-coordination/RecordPlanChecklistPreview";

const meta = {
  id: "design-record-plan-and-reviews",
  title: "Design proposals/Pages/Records/Plan checklist and reviews",
  component: RecordPlanChecklistPreview,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/records/item/rec-github-review-bots"],
    docs: {
      description: {
        component:
          "Lightweight Plan & requirements checklist and inline snapshot-bound reviews on Record pages and drag-resizable slide-over drawers. Uses colored semantic StatusGlyph tokens for finished, waiting-on-review, in-progress, and stale items; Paperclip's production MarkdownEditor for editing the Record page; an Open full record page button directly beside Close on drawers; structured visual rule cards with a dedicated On database row; and context-tagged Primary Agent (Maia) prompts.",
      },
    },
    paperclip: {
      capabilities: [
        "records/record-documents-and-tasks",
        "records/schema-and-relations",
        "steering/approval-queue",
      ],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested Record Plan Checklist, snapshot-bound review staleness, resizable drawer with full-page expand, and MarkdownEditor integration before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, AgentAvatar, MarkdownEditor, MarkdownBody, StatusGlyph, IssueStatusBadge, Badge, Popover, Sheet, Input, and SelectPopover. Zero raw CEL is exposed to users.",
    },
  },
} satisfies Meta<typeof RecordPlanChecklistPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CampaignPlanChecklist: Story = {
  args: { recordId: "rec-github-review-bots" },
};

export const DeliverableAssetFanInGate: Story = {
  args: { recordId: "rec-launch-blog" },
};

export const SharedBlogPostTwoResponsibilities: Story = {
  args: { recordId: "rec-pillar-guide" },
};

export const SlideOverDrawerOverDatabaseTable: Story = {
  args: { recordId: "rec-github-review-bots", presentation: "drawer_over_table" },
};

export const RequirementEditPopoverOpen: Story = {
  args: { recordId: "rec-github-review-bots", defaultOpenRequirementId: "rreq-docs" },
};

export const EditingMarkdownBrief: Story = {
  args: { recordId: "rec-launch-blog", defaultEditingBody: true },
};

export const Light: Story = {
  args: { recordId: "rec-pillar-guide" },
  globals: { theme: "light" },
};

export const Phone: Story = {
  args: { recordId: "rec-github-review-bots", shell: false },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const BlockedTransitionAndStaleEditJourney: Story = {
  args: { recordId: "rec-launch-blog" },
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Attempting to move to Published while required assets are incomplete explains the blocker", async () => {
      const statusTrigger = await canvas.findByRole("button", { name: "Record status" });
      await userEvent.click(statusTrigger);
      const publishedOption = await within(canvasElement.ownerDocument.body).findByRole("option", {
        name: "Published",
      });
      await userEvent.click(publishedOption);
      await expect(await canvas.findByRole("alert")).toHaveTextContent(
        "Can’t move to Published yet — waiting on All committed visual assets uploaded & approved",
      );
    });

    await step("Editing an approved Markdown page uses Paperclip's MarkdownEditor and marks sign-off Stale", async () => {
      const founderRow = canvas.getByTestId("checklist-item-rreq-blog-founder");
      await expect(founderRow).toHaveTextContent("Approved on revision 3");

      await userEvent.click(canvas.getByRole("button", { name: /Edit page/i }));
      const editor = await canvas.findByRole("textbox", { name: "Record document Markdown body" });
      await expect(canvasElement.querySelector(".paperclip-mdxeditor")).not.toBeNull();
      await userEvent.click(editor);
      await userEvent.type(editor, " Updated positioning claim.");
      await userEvent.click(canvas.getByRole("button", { name: "Save page" }));

      await expect(await canvas.findByText("Doc rev 4")).toBeVisible();
      await expect(canvas.getByTestId("checklist-item-rreq-blog-founder")).toHaveTextContent("Stale after edit");
      await expect(
        within(canvas.getByTestId("checklist-item-rreq-blog-founder")).getByRole("button", {
          name: "Re-approve rev 4",
        }),
      ).toBeVisible();
    });
  },
};
