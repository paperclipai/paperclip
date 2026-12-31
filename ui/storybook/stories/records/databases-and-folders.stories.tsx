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
    initialEntries: ["/PAP/databases"],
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
    const table = canvas.getByRole("table");
    await expect(within(table).getByRole("link", { name: "aeo" })).toBeInTheDocument();
    await expect(within(table).getByRole("link", { name: "aeo/research" })).toBeInTheDocument();
    await expect(within(table).getByRole("link", { name: "hiring" })).toBeInTheDocument();
    const folderRail = canvas.getByRole("complementary", { name: "Database folders" });
    await expect(within(folderRail).getByText("aeo")).toBeInTheDocument();
    await expect(within(folderRail).getByText("hiring")).toBeInTheDocument();
  },
};

const MULTI_GROUP_FIXTURE: RecordsFixtureSeedOptions = {
  privateFolderPrefixes: ["f500"],
  extraDatabases: [
    {
      id: "db-act-funnel",
      path: "activation/onboarding-funnel",
      name: "Onboarding Funnel",
      description: "Weekly signup-to-first-agent activation cohorts and drop-off experiments.",
      recordCount: 142,
      updatedAt: "2026-12-10T15:30:00.000Z",
    },
    {
      id: "db-eng-incidents",
      path: "eng/incident-reviews",
      name: "Incident Reviews",
      description: "Postmortems, root causes, and follow-up reliability tasks across services.",
      recordCount: 31,
      updatedAt: "2026-12-10T12:10:00.000Z",
    },
    {
      id: "db-eng-rfcs",
      path: "eng/architecture-rfcs",
      name: "Architecture RFCs",
      description: "Technical design proposals, decision logs, and rollout checklists.",
      recordCount: 19,
      updatedAt: "2026-12-09T20:45:00.000Z",
    },
    {
      id: "db-f500-accounts",
      path: "f500/target-accounts",
      name: "Target Accounts",
      description: "Restricted enterprise pipeline, executive sponsors, and security review status.",
      accessMode: "restricted",
      recordCount: 64,
      updatedAt: "2026-12-10T16:10:00.000Z",
    },
    {
      id: "db-f500-deals",
      path: "f500/deal-desk",
      name: "Deal Desk",
      description: "Active enterprise pricing approvals and redline tracking.",
      accessMode: "restricted",
      recordCount: 18,
      updatedAt: "2026-12-10T11:05:00.000Z",
    },
    {
      id: "db-mkt-campaigns",
      path: "marketing/launch-campaigns",
      name: "Launch Campaigns",
      description: "Coordinated release messaging, channel deliverables, and attribution notes.",
      recordCount: 27,
      updatedAt: "2026-12-08T18:00:00.000Z",
    },
    {
      id: "db-sec-audits",
      path: "security/vendor-reviews",
      name: "Vendor Reviews",
      description: "SOC 2 reports, subprocessors, and annual security assessments.",
      recordCount: 22,
      updatedAt: "2026-12-07T09:15:00.000Z",
    },
    {
      id: "db-root-glossary",
      path: "company-glossary",
      name: "Company Glossary",
      description: "Shared terminology and acronyms referenced across teams and agents.",
      recordCount: 84,
      updatedAt: "2026-12-06T14:00:00.000Z",
    },
  ],
};

export const GroupedMultiFolderOverview: Story = {
  parameters: {
    recordsFixture: MULTI_GROUP_FIXTURE,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Target Accounts");
    const table = canvas.getByRole("table");
    await expect(within(table).getByRole("link", { name: "activation" })).toBeInTheDocument();
    await expect(within(table).getByRole("link", { name: "aeo" })).toBeInTheDocument();
    await expect(within(table).getByRole("link", { name: "aeo/research" })).toBeInTheDocument();
    await expect(within(table).getByRole("link", { name: "eng" })).toBeInTheDocument();
    await expect(within(table).getByRole("link", { name: "f500" })).toBeInTheDocument();
    await expect(within(table).getByText("Ungrouped")).toBeInTheDocument();
    await expect(within(table).getByText("Company Glossary")).toBeInTheDocument();
  },
};

export const GroupedCollapseAndSearch: Story = {
  parameters: {
    recordsFixture: MULTI_GROUP_FIXTURE,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Target Accounts");

    // Collapse the eng group
    await userEvent.click(canvas.getByRole("button", { name: "Collapse eng group" }));
    await waitFor(() => {
      expect(canvas.queryByText("Incident Reviews")).not.toBeInTheDocument();
    });
    await expect(canvas.getByText("Target Accounts")).toBeInTheDocument();

    // Searching filters to matching groups and auto-expands collapsed matches
    const searchTrigger = canvas.getByRole("button", { name: "Search databases" });
    await userEvent.click(searchTrigger);
    const searchInput = await canvas.findByRole("textbox", { name: "Search databases" });
    await userEvent.type(searchInput, "incident");
    await expect(await canvas.findByText("Incident Reviews")).toBeInTheDocument();
    await expect(canvas.queryByText("Target Accounts")).not.toBeInTheDocument();
  },
};

export const ScopedFolderView: Story = {
  parameters: {
    initialEntries: ["/PAP/databases/aeo"],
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
    initialEntries: ["/PAP/databases/aeo"],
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
