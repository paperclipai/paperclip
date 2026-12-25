import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  installRecordsStorybookFixtures,
  RecordsStorybookHost,
  type RecordsFixtureSeedOptions,
} from "../../support/records-fixtures";

const meta = {
  id: "feature-records-databases-and-folders",
  title: "Automation and structured work/Record databases/Databases and lazy folders",
  component: RecordsStorybookHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/records"],
    paperclip: {
      capabilities: ["records/databases-and-folders"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production RecordDatabases and RecordPathRoute pages for browsing agent-created databases across derived nested lazy slash-path folders (aeo/, aeo/research/, hiring/), scoped folder subtrees, folder kebab rename action, and empty state.",
    },
  },
  beforeEach: ({ parameters }) => {
    const fixtureOptions = (parameters.recordsFixture ?? {}) as RecordsFixtureSeedOptions;
    return installRecordsStorybookFixtures(fixtureOptions).cleanup;
  },
} satisfies Meta<typeof RecordsStorybookHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllDatabasesAndFolders: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Search Queries");
    await expect(canvas.getByText("Blog Posts")).toBeInTheDocument();
    await expect(canvas.getByText("Competitors")).toBeInTheDocument();
    await expect(canvas.getByText("Candidates")).toBeInTheDocument();
    await expect(canvas.queryByText("Folders")).not.toBeInTheDocument();
    await expect(
      canvas.queryByRole("columnheader", { name: "Path" }),
    ).not.toBeInTheDocument();
    const folderRail = canvas.getByRole("complementary", { name: "Database folders" });
    await expect(within(folderRail).getByText("aeo")).toBeInTheDocument();
    await expect(within(folderRail).getByText("hiring")).toBeInTheDocument();
  },
};

export const ScopedFolderView: Story = {
  parameters: {
    initialEntries: ["/PAP/records/aeo"],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Search Queries");
    await expect(
      canvas.queryByRole("button", { name: /Rename folder/i }),
    ).not.toBeInTheDocument();
    await expect(
      canvas.getByRole("button", { name: "Actions for folder aeo" }),
    ).toBeInTheDocument();
    await expect(canvas.getByText("Blog Posts")).toBeInTheDocument();
    await expect(canvas.getByText("Backlink Targets")).toBeInTheDocument();
    await expect(canvas.queryByText("Candidates")).not.toBeInTheDocument();
  },
};

export const InteractiveFolderFiltering: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Search Queries");

    const folderRail = canvas.getByRole("complementary", { name: "Database folders" });
    await userEvent.click(within(folderRail).getByRole("link", { name: /hiring/i }));

    await waitFor(() => {
      expect(canvas.queryByText("Search Queries")).not.toBeInTheDocument();
    });
    await expect(canvas.getByText("Candidates")).toBeInTheDocument();
  },
};

export const RenameFolderFromKebabMenu: Story = {
  parameters: {
    initialEntries: ["/PAP/records/aeo"],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Search Queries");

    await userEvent.click(
      canvas.getByRole("button", { name: "Actions for folder aeo" }),
    );
    await userEvent.click(
      await within(document.body).findByRole("menuitem", { name: "Rename" }),
    );

    const dialog = await within(document.body).findByRole("dialog", {
      name: "Rename folder",
    });
    const d = within(dialog);

    const folderInput = d.getByLabelText("Folder");
    await userEvent.clear(folderInput);
    await userEvent.type(folderInput, "growth");

    await expect(d.getByRole("button", { name: "Save" })).toBeEnabled();
  },
};

export const EmptyState: Story = {
  parameters: {
    recordsFixture: {
      emptyDatabases: true,
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("No databases yet");
    await expect(
      canvas.queryByRole("button", { name: /New database/i }),
    ).not.toBeInTheDocument();
  },
};

export const ExportDatabaseDialogFromKebabMenu: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Search Queries");

    await userEvent.click(
      canvas.getByRole("button", { name: "Actions for Search Queries" }),
    );
    await userEvent.click(
      await within(document.body).findByRole("menuitem", { name: /Export/i }),
    );

    const dialog = await within(document.body).findByRole("dialog", {
      name: "Export",
    });
    const d = within(dialog);
    await expect(d.getByLabelText("Export format")).toHaveValue("markdown_csv");
    await expect(d.getByLabelText("Include content")).toHaveValue("everything");
    await expect(d.getByRole("button", { name: "Export" })).toBeEnabled();
  },
};
