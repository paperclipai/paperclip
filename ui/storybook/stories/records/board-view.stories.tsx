import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, userEvent, waitFor, within } from "storybook/test";
import {
  installRecordsStorybookFixtures,
  RecordsStorybookHost,
  type RecordsFixtureSeedOptions,
} from "../../support/records-fixtures";

const meta = {
  id: "feature-records-board-view",
  title: "Automation and structured work/Record databases/Board view",
  component: RecordsStorybookHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/databases/aeo/blog-posts"],
    recordsFixture: {
      defaultViewByDatabase: {
        "aeo/blog-posts": "board",
      },
    } satisfies RecordsFixtureSeedOptions,
    paperclip: {
      capabilities: ["records/table-and-board-views"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production RecordDatabaseDetail Kanban Board view grouped by status lanes (No Status, Idea, Drafting, In Review, Published) with colored columns, configurable Property visibility and Layout view settings, and drag-and-drop card movement.",
    },
  },
  beforeEach: ({ parameters }) => {
    const fixtureOptions = (parameters.recordsFixture ?? {}) as RecordsFixtureSeedOptions;
    return installRecordsStorybookFixtures(fixtureOptions).cleanup;
  },
} satisfies Meta<typeof RecordsStorybookHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const BlogPostsKanbanBoard: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("How to run an autonomous software company");

    await expect(
      canvas.getByRole("region", { name: "No Status column" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("region", { name: "Idea column" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("region", { name: "Drafting column" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("region", { name: "In Review column" }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("region", { name: "Published column" }),
    ).toBeInTheDocument();
  },
};

export const MoveCardAcrossStatusLanes: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const titleEl = await canvas.findByText(
      "Lazy slash-path folders for agent state organization",
    );
    const cardEl = titleEl.closest("[draggable='true']") as HTMLElement;
    const draftingLane = canvas.getByRole("region", { name: "Drafting column" });

    const dataTransfer = new DataTransfer();
    fireEvent.dragStart(cardEl, { dataTransfer });
    fireEvent.dragOver(draftingLane, { dataTransfer });
    fireEvent.drop(draftingLane, { dataTransfer });

    await waitFor(() => {
      expect(
        within(draftingLane).getByText(
          "Lazy slash-path folders for agent state organization",
        ),
      ).toBeInTheDocument();
    });
  },
};

export const ViewSettingsAndPropertyVisibility: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("How to run an autonomous software company");

    await userEvent.click(canvas.getByRole("button", { name: "View settings" }));
    const pop = within(document.body);
    await userEvent.click(await pop.findByRole("button", { name: /Property visibility/i }));

    await userEvent.click(await pop.findByRole("button", { name: "Show Target Queries" }));
    await waitFor(() => {
      expect(
        canvas.getAllByText("open source AI agent orchestration").length,
      ).toBeGreaterThan(0);
    });
  },
};
