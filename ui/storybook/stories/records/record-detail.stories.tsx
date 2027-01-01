import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  AUTONOMOUS_COMPANY_POST_RECORD_ID,
  GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID,
  installRecordsStorybookFixtures,
  RecordsStorybookHost,
  type RecordsFixtureSeedOptions,
} from "../../support/records-fixtures";

const meta = {
  id: "feature-records-record-detail",
  title: "Automation and structured work/Record databases/Record detail and document",
  component: RecordsStorybookHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: [`/PAP/databases/item/${AUTONOMOUS_COMPANY_POST_RECORD_ID}`],
    paperclip: {
      capabilities: ["records/record-documents-and-tasks", "records/schema-and-relations"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production full-page RecordDetail (/records/item/:recordId) and side-peek RecordDetailDrawer over Table view, covering compact borderless property rows, bidirectional relation pickers, linked tasks (PAP-142, PAP-145), optimistic concurrency conflict recovery, and seamless Markdown page notes.",
    },
  },
  beforeEach: ({ parameters }) => {
    const fixtureOptions = (parameters.recordsFixture ?? {}) as RecordsFixtureSeedOptions;
    return installRecordsStorybookFixtures(fixtureOptions).cleanup;
  },
} satisfies Meta<typeof RecordsStorybookHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FullPageRecordDetail: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", {
      name: "How to run an autonomous software company",
    });
    await canvas.findByText("open source AI agent orchestration");
    await expect(canvas.getAllByText("PAP-142").length).toBeGreaterThan(0);
    await expect(canvas.getAllByText("PAP-145").length).toBeGreaterThan(0);
    await expect(
      canvas.getByText(/Model persistent nouns in Record Databases/i),
    ).toBeInTheDocument();
    await expect(canvas.queryByText(/Rev 3/i)).not.toBeInTheDocument();
  },
};

export const SlideOverDetailDrawerOverTable: Story = {
  parameters: {
    initialEntries: [
      `/PAP/databases/aeo/blog-posts?record=${AUTONOMOUS_COMPANY_POST_RECORD_ID}`,
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Record Databases vs Issue Trackers for AI Teams");

    const drawer = await within(document.body).findByRole("dialog");
    const d = within(drawer);
    await d.findByRole("button", {
      name: "How to run an autonomous software company",
    });
    await expect(d.getByRole("link", { name: /Open full page/i })).toBeInTheDocument();
    await expect(d.getAllByText("PAP-142").length).toBeGreaterThan(0);
  },
};

export const CampaignDrawerWithRelationTables: Story = {
  parameters: {
    initialEntries: [
      `/PAP/databases/marketing/campaigns?record=${GOOGLE_ANTIGRAVITY_CAMPAIGN_RECORD_ID}`,
    ],
    recordsFixture: {
      seedMarketingCampaign: true,
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Record Databases Launch");

    const drawer = await within(document.body).findByRole("dialog");
    const d = within(drawer);
    await d.findByRole("button", {
      name: "Google Antigravity in Paperclip",
    });
    await d.findByRole("heading", { name: "Waves" });
    await d.findByRole("heading", { name: "Assets" });
    await d.findByRole("heading", { name: "Deliverables" });
    await d.findByRole("heading", { name: "Publications" });
    await d.findByText("Google Antigravity — Wave 1: Launch Day");
    await d.findByText("Google Antigravity Announcement Card (16:9 + 1:1)");
    await d.findByText("Google Antigravity Harness Setup & Reference");
    await d.findByText("X (@paperclip) — Google Antigravity Launch Thread (D+0)");
  },
};

export const MarkdownDocumentEditMode: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", {
      name: "How to run an autonomous software company",
    });

    await userEvent.click(canvas.getByRole("button", { name: "Edit notes" }));

    const editor = await canvas.findByRole("textbox", {
      name: "Record document Markdown body",
    });
    await expect(editor).toHaveTextContent(
      /How to run an autonomous software company/i,
    );
    await expect(
      canvasElement.querySelector(".paperclip-mdxeditor"),
    ).not.toBeNull();
    await expect(
      canvas.getByRole("button", { name: "Save" }),
    ).toBeEnabled();
  },
};

export const GenerationConflictBanner: Story = {
  parameters: {
    recordsFixture: {
      simulateGenerationConflict: true,
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const editWordCountBtn = await canvas.findByRole("button", {
      name: "Edit Word Count for How to run an autonomous software company",
    });
    await userEvent.click(editWordCountBtn);
    const input = canvas.getByRole("spinbutton", {
      name: "Edit Word Count for How to run an autonomous software company",
    });
    await userEvent.clear(input);
    await userEvent.type(input, "2950{Enter}");

    await canvas.findByText(
      /This record was updated by another user or agent/i,
    );
    await expect(
      canvas.getByRole("button", { name: "Reload latest" }),
    ).toBeInTheDocument();
  },
};
