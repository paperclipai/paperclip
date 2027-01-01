import type { Meta, StoryObj } from "@storybook/react-vite";
import { PROJECT_COLORS } from "@paperclipai/shared";
import { expect, userEvent, within } from "storybook/test";
import { NewProjectProposal } from "../../support/design-proposals/new-project/NewProjectProposal";

const meta = {
  id: "design-new-project",
  title: "Design proposals/Pages/Projects/New project",
  component: NewProjectProposal,
  tags: ["!autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Interactive design variations for the redesigned New Project dialog inspired by Claude Code’s layout and built with Paperclip’s UX patterns. Start in Playground to switch live between Variation A (Unified Context Panel), Variation B (Inline Drill-Down), and Variation C (Compact Operator Chips), or open individual stories to inspect sub-pickers, states, light mode, and mobile. All mutations stay in memory.",
      },
    },
    paperclip: {
      capabilities: ["projects/lifecycle", "projects/repositories", "projects/defaults"],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Interactive design proposal for the redesigned New Project dialog with multiple UX variations for user review before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses Dialog, Button, Textarea, Checkbox, DropdownMenu, Popover, Tooltip, Badge, SearchableSelect, ProjectTile, ColorSwatch, and ConnectionSetupFlow. Covers Name with searchable icon & color picker, optional goal/description, and a unified Context container holding searchable Environment selection, deterministic suggested recent repositories, multi-repo search & configuration (base branch, default repo, private-repo GitHub authorization), direct file/folder upload, and searchable checkbox pickers for Chats and Artifacts. Explicitly omits Google Drive folder and Link local folder. Local fixture state only; no production API calls.",
    },
  },
} satisfies Meta<typeof NewProjectProposal>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {
  name: "00 · Interactive Playground (Compare A / B / C)",
  args: {
    variation: "unified",
    showVariationBar: true,
  },
};

export const VariationAUnified: Story = {
  name: "01 · Variation A · Unified Context Panel",
  args: {
    variation: "unified",
  },
};

export const VariationBDrillDown: Story = {
  name: "02 · Variation B · Inline Drill-Down",
  args: {
    variation: "drilldown",
  },
};

export const VariationCCompact: Story = {
  name: "03 · Variation C · Compact Operator Chips",
  args: {
    variation: "compact",
    initialPreset: "populated",
  },
};

export const PopulatedContext: Story = {
  name: "04 · Populated context (repos, file, chats, artifact)",
  args: {
    variation: "unified",
    initialPreset: "populated",
  },
};

export const IconAndColorPicker: Story = {
  name: "05 · Icon and color picker open",
  args: {
    variation: "unified",
    initialName: "Paperclip",
    initialIcon: "sparkles",
    initialColor: PROJECT_COLORS[2],
    initialSubsurface: "icon-picker",
  },
};

export const ContextAddMenu: Story = {
  name: "06 · Context + menu open",
  args: {
    variation: "unified",
    initialSubsurface: "context-menu",
  },
};

export const RepositorySearchPopover: Story = {
  name: "07 · Repository search (Variation A)",
  args: {
    variation: "unified",
    initialRepoIds: ["1001"],
    initialSubsurface: "repo-picker",
  },
};

export const RepositorySearchDrillDown: Story = {
  name: "08 · Repository search (Variation B drill-down)",
  args: {
    variation: "drilldown",
    initialRepoIds: ["1001"],
    initialSubsurface: "repo-picker",
  },
};

export const AddChatsPicker: Story = {
  name: "09 · Add chats (search + checkboxes)",
  args: {
    variation: "unified",
    initialChatIds: ["chat-1"],
    initialSubsurface: "chats",
  },
};

export const AddArtifactsPicker: Story = {
  name: "10 · Add an artifact (search + checkboxes)",
  args: {
    variation: "unified",
    initialArtifactIds: ["art-2"],
    initialSubsurface: "artifacts",
  },
};

export const PrivateRepoGitConsent: Story = {
  name: "11 · Private repos with GitHub account consent",
  args: {
    variation: "unified",
    initialPreset: "private",
  },
};

export const GitHubDisconnected: Story = {
  name: "12 · GitHub not connected",
  args: {
    variation: "unified",
    initialPreset: "disconnected",
  },
};

export const LightTheme: Story = {
  name: "13 · Light theme",
  args: {
    variation: "unified",
    initialPreset: "populated",
  },
  globals: { theme: "light" },
};

export const Mobile: Story = {
  name: "14 · Mobile · Drill-down variation",
  args: {
    variation: "drilldown",
    initialPreset: "populated",
  },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const SuggestedAndContextJourney: Story = {
  name: "15 · Journey · Add suggested repo, chats, and create",
  args: {
    variation: "unified",
  },
  play: async ({ canvasElement, step }) => {
    const screen = within(canvasElement.ownerDocument.body);
    await step("Name the project and add a suggested repository", async () => {
      const nameInput = await screen.findByLabelText("Name");
      await userEvent.type(nameInput, "API performance");
      await userEvent.click(screen.getByRole("button", { name: /paperclipai\/paperclip$/ }));
      await expect(screen.getByRole("button", { name: "Remove paperclipai/paperclip" })).toBeVisible();
    });
    await step("Open Context + menu and confirm Google Drive and local folder are omitted", async () => {
      await userEvent.click(screen.getByRole("button", { name: "Add context" }));
      await expect(screen.queryByText(/Google Drive/i)).not.toBeInTheDocument();
      await expect(screen.queryByText(/Link local folder/i)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("menuitem", { name: "Add chats" }));
    });
    await step("Search and check a chat, add it, then create the project preview", async () => {
      const search = await screen.findByLabelText("Search chats");
      await userEvent.type(search, "latency");
      await userEvent.click(screen.getByRole("checkbox", { name: /API latency audit/ }));
      await userEvent.click(screen.getByRole("button", { name: "Add (1)" }));
      await userEvent.click(screen.getByRole("button", { name: "Create project" }));
      await expect(await screen.findByText("Preview created")).toBeVisible();
    });
  },
};
