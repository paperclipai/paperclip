import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  AUTONOMOUS_COMPANY_POST_RECORD_ID,
  installRecordsStorybookFixtures,
  RecordsStorybookHost,
  type RecordsFixtureSeedOptions,
} from "../../support/records-fixtures";

const PRIVATE_CANDIDATES_FIXTURE: RecordsFixtureSeedOptions = {
  privateDatabasePaths: {
    "hiring/candidates": {
      grants: [
        { principalType: "user", principalId: "user-product", level: "edit" },
        { principalType: "user", principalId: "user-ops", level: "view" },
      ],
    },
  },
};

const meta = {
  id: "feature-records-permissions-and-sharing",
  title: "Automation and structured work/Record databases/Permissions and sharing",
  component: RecordsStorybookHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/databases/hiring/candidates"],
    recordsFixture: PRIVATE_CANDIDATES_FIXTURE,
    paperclip: {
      capabilities: ["records/permissions-and-sharing"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Production DatabaseShareDialog, OpenDatabaseConfirmDialog, private database lock indicators, Paperclip teammate and agent sharing (Can edit / Can view / Can manage), shared-agent residual memory caution, view-only reader enforcement, and redacted cross-database private relation chips.",
    },
  },
  beforeEach: ({ parameters }) => {
    const fixtureOptions = (parameters.recordsFixture ?? {}) as RecordsFixtureSeedOptions;
    return installRecordsStorybookFixtures(fixtureOptions).cleanup;
  },
} satisfies Meta<typeof RecordsStorybookHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PrivateDatabaseShareDialog: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    await expect(
      await canvas.findByRole("heading", { name: /Candidates/ }),
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole("img", { name: "Private database" }),
    ).toBeInTheDocument();

    const shareButton = await canvas.findByRole("button", {
      name: "Share database",
    });
    await userEvent.click(shareButton);

    const dialog = await body.findByRole("dialog", { name: /Share Candidates/i });
    const dialogScope = within(dialog);

    await expect(dialogScope.getByText("Private")).toBeInTheDocument();
    await expect(dialogScope.getByText("Riley Board")).toBeInTheDocument();
    await expect(dialogScope.getByText("Owner")).toBeInTheDocument();
    await expect(dialogScope.getByText("Morgan Patel")).toBeInTheDocument();
    await expect(dialogScope.getByText("Maya Lin")).toBeInTheDocument();

    const pickerTrigger = dialogScope.getByRole("combobox", {
      name: "Add a person or agent",
    });
    await userEvent.click(pickerTrigger);

    const jordanOption = await dialogScope.findByRole("option", {
      name: /Jordan Chen/i,
    });
    await userEvent.click(jordanOption);

    const levelSelect = dialogScope.getByRole("combobox", {
      name: "Invite access level",
    });
    await userEvent.selectOptions(levelSelect, "view");

    await userEvent.click(dialogScope.getByRole("button", { name: /^Add$/i }));

    await waitFor(() => {
      expect(
        dialogScope.getByRole("combobox", {
          name: "Access level for Jordan Chen",
        }),
      ).toHaveValue("view");
    });
  },
};

export const DatabasesIndexPrivacyAndOpenConfirmation: Story = {
  parameters: {
    initialEntries: ["/PAP/databases"],
    recordsFixture: {
      privateDatabasePaths: {
        "hiring/candidates": {
          grants: [
            { principalType: "user", principalId: "user-product", level: "edit" },
          ],
        },
        "aeo/competitors": {
          grants: [],
        },
      },
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    await expect(
      await canvas.findByRole("heading", { name: "Databases" }),
    ).toBeInTheDocument();
    await expect(
      await canvas.findAllByRole("img", { name: "Private database" }),
    ).toHaveLength(2);

    // Make "Blog Posts" private directly from its row kebab menu
    await userEvent.click(
      canvas.getByRole("button", { name: "Actions for Blog Posts" }),
    );
    await userEvent.click(await body.findByRole("menuitem", { name: "Make private" }));

    await waitFor(() => {
      expect(
        canvas.getAllByRole("img", { name: "Private database" }),
      ).toHaveLength(3);
    });

    // Trigger one-way "Open to company…" confirmation on "Candidates"
    await userEvent.click(
      canvas.getByRole("button", { name: "Actions for Candidates" }),
    );
    await userEvent.click(
      await body.findByRole("menuitem", { name: "Open to company…" }),
    );

    const alertDialog = await body.findByRole("alertdialog");
    await expect(
      within(alertDialog).getByText("Open Candidates to the company?"),
    ).toBeInTheDocument();
  },
};

export const SharedAgentMemoryCaution: Story = {
  parameters: {
    initialEntries: ["/PAP/databases/hiring/candidates"],
    recordsFixture: PRIVATE_CANDIDATES_FIXTURE,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    const shareButton = await canvas.findByRole("button", {
      name: "Share database",
    });
    await userEvent.click(shareButton);

    const dialog = await body.findByRole("dialog", { name: /Share Candidates/i });
    const dialogScope = within(dialog);

    await userEvent.click(
      dialogScope.getByRole("combobox", { name: "Add a person or agent" }),
    );

    const codexOption = await dialogScope.findByRole("option", {
      name: /CodexCoder/i,
    });
    await userEvent.click(codexOption);

    await expect(
      await dialogScope.findByText(
        /This shared agent can retain private database context in its memory and workspace/i,
      ),
    ).toBeInTheDocument();
  },
};

export const ViewOnlyTeammateAccess: Story = {
  parameters: {
    initialEntries: ["/PAP/databases/hiring/candidates"],
    recordsFixture: {
      ...PRIVATE_CANDIDATES_FIXTURE,
      viewerRole: "view_only",
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    await expect(
      await canvas.findByRole("heading", { name: /Candidates/ }),
    ).toBeInTheDocument();

    // View-only teammate cannot add views or inline-edit cells
    expect(canvas.queryByRole("button", { name: "Add view" })).toBeNull();

    const cellButtons = await canvas.findAllByRole("button", {
      name: /^Edit Status for /i,
    });
    expect(cellButtons.length).toBeGreaterThan(0);
    expect(cellButtons[0]).toBeDisabled();

    // Toolbar shows "Access" and opens a read-only member roster
    const accessBtn = canvas.getByRole("button", {
      name: "View database access",
    });
    await userEvent.click(accessBtn);

    const dialog = await body.findByRole("dialog", { name: /Share Candidates/i });
    const dialogScope = within(dialog);
    await expect(dialogScope.getByText("Morgan Patel")).toBeInTheDocument();
    await expect(dialogScope.getByText("Can edit")).toBeInTheDocument();
    await expect(dialogScope.getByText("Can view")).toBeInTheDocument();
    expect(
      dialogScope.queryByRole("combobox", { name: "Add a person or agent" }),
    ).toBeNull();
  },
};

export const RedactedPrivateDatabaseRelations: Story = {
  parameters: {
    initialEntries: [`/PAP/databases/item/${AUTONOMOUS_COMPANY_POST_RECORD_ID}`],
    recordsFixture: {
      privateDatabasePaths: {
        "aeo/search-queries": { grants: [] },
      },
      unreadableDatabasePaths: ["aeo/search-queries"],
    } satisfies RecordsFixtureSeedOptions,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      await canvas.findByText("How to run an autonomous software company"),
    ).toBeInTheDocument();

    const redactedChips = await canvas.findAllByText("Private record");
    expect(redactedChips.length).toBeGreaterThan(0);
    expect(
      canvas.queryByText("open source AI agent orchestration"),
    ).toBeNull();
  },
};
