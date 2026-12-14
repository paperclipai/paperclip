import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { RequirementPagePreview } from "../../support/design-proposals/workflow-coordination/RequirementPagePreview";

const meta = {
  id: "design-requirement-page",
  title: "Design proposals/Pages/Requirements/Requirement page",
  component: RequirementPagePreview,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/requirements/req-visuals-approved"],
    docs: {
      description: {
        component:
          "Full-page Requirement view reached by hitting the full-screen icon on any Requirement popover (from a Responsibility, Database, or Record checklist). Left rail shows the requirement key, inline-editable title, dedicated On database row (name + path + attachment rule), policy level, check kind, reviewer, responsibility, coverage, and skills extracted from guidance. Right column pairs a structured visual Enforced Rule card (highlighting Records, Stages, Relations, and Fields with zero raw CEL) and Primary Agent (Maia) chat prompt with full MarkdownEditor guidance.",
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
        "Requested dedicated full-page Requirement editor view and Storybook suite before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, MarkdownEditor, MarkdownBody, StatusGlyph, AgentAvatar, SelectPopover, Input, and Sheet. Enforced rules render as structured Record/Stage/Relation/Field visual tokens with zero raw CEL, guidance edits use Paperclip's production MarkdownEditor, and rule-edit prompts send exact requirement/database/responsibility IDs to Primary Agent chat.",
    },
  },
} satisfies Meta<typeof RequirementPagePreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const VisualAssetFanInRule: Story = {
  args: { requirementId: "req-visuals-approved" },
};

export const HumanReviewMarkdownInvalidation: Story = {
  args: { requirementId: "req-messaging-signoff" },
};

export const ExpectedDocumentationSkipRule: Story = {
  args: { requirementId: "req-launch-docs" },
};

export const AgentFactCheckSharedDatabase: Story = {
  args: { requirementId: "req-aeo-fact-check" },
};

export const EditingGuidanceInMarkdownEditor: Story = {
  args: {
    requirementId: "req-visuals-approved",
    defaultEditingGuidance: true,
  },
};

export const Light: Story = {
  args: { requirementId: "req-visuals-approved" },
  globals: { theme: "light" },
};

export const Phone: Story = {
  args: { requirementId: "req-messaging-signoff", shell: false },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const SendRuleChangeToPrimaryAgentJourney: Story = {
  args: { requirementId: "req-visuals-approved" },
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Dedicated On database row and visual rule tokens render with zero raw CEL", async () => {
      await expect(await canvas.findByText("On database")).toBeVisible();
      await expect(canvas.getByText("marketing/deliverables")).toBeVisible();
      await expect(canvasElement.textContent).not.toContain("r.props.");
      await expect(canvasElement.textContent).not.toContain("rows.all(");
    });

    await step("Editing guidance mounts Paperclip's production MarkdownEditor", async () => {
      await userEvent.click(canvas.getByRole("button", { name: /Edit guidance/i }));
      const editor = await canvas.findByRole("textbox", {
        name: "Requirement guidance Markdown body",
      });
      await expect(editor).toBeVisible();
      await expect(canvasElement.querySelector(".paperclip-mdxeditor")).not.toBeNull();
      await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    });

    await step("Asking Maia to adjust the requirement sends the request cleanly without exposing context clutter", async () => {
      await expect(canvasElement.textContent).not.toContain("Sends to Maia");
      const promptInput = canvas.getByRole("textbox", {
        name: "Ask Primary Agent to update this requirement",
      });
      await userEvent.type(promptInput, "Also allow SVG architecture diagrams in addition to PNG and MP4");
      await userEvent.click(canvas.getByRole("button", { name: /Send to Maia/i }));

      const receipt = await canvas.findByTestId("primary-agent-chat-receipt");
      await expect(receipt).toHaveTextContent("Sent to Maia:");
    });
  },
};
