import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  installRecordsStorybookFixtures,
  RecordsStorybookHost,
  type RecordsFixtureSeedOptions,
} from "../../support/records-fixtures";

const meta = {
  id: "feature-records-table-and-schema",
  title: "Automation and structured work/Record databases/Table view and live schema",
  component: RecordsStorybookHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/records/aeo/search-queries"],
    paperclip: {
      capabilities: ["records/table-and-board-views", "records/schema-and-relations"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production RecordDatabaseDetail Table view for Search Queries with typed status, select, number, checkbox, agent, and bidirectional relation cells, saved filter/sort state, inline editing, and bidirectional relation linking in the side-peek drawer.",
    },
  },
  beforeEach: ({ parameters }) => {
    const fixtureOptions = (parameters.recordsFixture ?? {}) as RecordsFixtureSeedOptions;
    return installRecordsStorybookFixtures(fixtureOptions).cleanup;
  },
} satisfies Meta<typeof RecordsStorybookHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SearchQueriesTableView: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("open source AI agent orchestration");
    await expect(
      canvas.getAllByText("How to run an autonomous software company").length,
    ).toBeGreaterThan(0);
    await expect(canvas.getByText("LangGraph")).toBeInTheDocument();
    await expect(canvas.getByText("2,400")).toBeInTheDocument();
    await expect(
      canvas.queryByRole("button", { name: /^New$/i }),
    ).not.toBeInTheDocument();
    await expect(
      canvas.queryByRole("button", { name: /Add property/i }),
    ).not.toBeInTheDocument();
  },
};

export const ActiveFilterAndSort: Story = {
  parameters: {
    recordsFixture: {
      defaultViewByDatabase: {
        "aeo/search-queries": "filtered",
      },
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("open source AI agent orchestration");
    await expect(canvas.getByText("multi-agent budget hard stop governance")).toBeInTheDocument();
    await expect(
      canvas.queryByText("structured state vs task queues for AI agents"),
    ).not.toBeInTheDocument();
    await expect(
      canvas.getByRole("button", { name: "Reset" }),
    ).toBeInTheDocument();
  },
};

export const InlineCellAndSearchInteraction: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("open source AI agent orchestration");

    await userEvent.click(
      canvas.getByRole("button", { name: "Toggle search records" }),
    );
    const searchInput = await canvas.findByRole("textbox", {
      name: "Search records",
    });
    await userEvent.clear(searchInput);
    await userEvent.type(searchInput, "orchestration");

    await waitFor(() => {
      expect(
        canvas.queryByText("self-hosted AI team workflow runner"),
      ).not.toBeInTheDocument();
    });

    const editVolumeBtn = canvas.getByRole("button", {
      name: "Edit Monthly Volume for open source AI agent orchestration",
    });
    await userEvent.click(editVolumeBtn);

    const volumeInput = canvas.getByRole("spinbutton", {
      name: "Edit Monthly Volume for open source AI agent orchestration",
    });
    await userEvent.clear(volumeInput);
    await userEvent.type(volumeInput, "3100{Enter}");

    await canvas.findByText("3,100");
  },
};

export const BidirectionalRelationLinkingInDrawer: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByText("self-hosted AI team workflow runner"),
    );

    const drawer = await within(document.body).findByRole("dialog");
    const d = within(drawer);
    const linkCompetitorBtn = await d.findByRole("button", {
      name: "Link record to Competitors",
    });
    await userEvent.click(linkCompetitorBtn);

    const candidateBtn = await within(document.body).findByRole("button", {
      name: "CrewAI",
    });
    await userEvent.click(candidateBtn);

    await d.findByText("CrewAI");
  },
};
