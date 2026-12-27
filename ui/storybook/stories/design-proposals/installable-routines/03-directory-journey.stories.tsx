import type { Meta, StoryObj } from "@storybook/react-vite";
import { DesignPageShell } from "../../../support/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { DesignProposalAccess } from "../../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../../support/design-proposals/task-page-data";
import { RoutinesDirectoryWorkspace } from "../../../prototypes/installable-routines/RoutineTemplateDirectory";
import { INITIAL_INSTALLED_ROUTINES } from "../../../prototypes/installable-routines/fixtures";
import type { InstalledCompanyRoutine } from "../../../prototypes/installable-routines/types";

function RoutinesDirectoryShell({
  initialView = "directory",
  initialRoutines = INITIAL_INSTALLED_ROUTINES,
  initialSelectedSlug = null,
}: {
  initialView?: "mine" | "directory";
  initialRoutines?: readonly InstalledCompanyRoutine[];
  initialSelectedSlug?: string | null;
}) {
  return (
    <DesignProposalAccess>
      <DesignPageShell
        title="Routines"
        sidebarStorageKey="paperclip.design-proposal.installable-routines.sidebar"
        sidebar={
          <DesignSidebar
            recentTasks={recentTasks.map((item) => item.issue)}
            onNewTask={() => {}}
          />
        }
      >
        <div className="mx-auto max-w-5xl">
          <RoutinesDirectoryWorkspace
            initialView={initialView}
            initialRoutines={initialRoutines}
            initialSelectedSlug={initialSelectedSlug}
          />
        </div>
      </DesignPageShell>
    </DesignProposalAccess>
  );
}

const meta = {
  id: "design-proposals-installable-routines-03-directory-journey",
  title: "Design proposals/Installable routines/03 Directory journey",
  component: RoutinesDirectoryShell,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/routines"],
    paperclip: {
      capabilities: ["routines/definition", "routines/management"],
      home: "design-proposals",
      status: "proposed",
      implementation: "production",
      boundary: "fixtures",
      exception: "Full-page Routines Directory journey composing production RoutineTemplateDirectory, RoutineTemplateStarterShelf, and RoutinesViewSwitch inside DesignPageShell.",
      notes: "Interactive Routines Directory embedded inside /routines with My routines | Directory switch, Inspector Sheet drawer, live install into My routines, and first-use empty state starter shelf.",
    },
  },
} satisfies Meta<typeof RoutinesDirectoryShell>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Full Routines page on the Directory tab inside the production app shell. */
export const DirectoryInAppShell: Story = {
  name: "Directory in Routines (desktop)",
  args: { initialView: "directory" },
};

/** Directory with the Template Inspector drawer open on Codie's Hourly pull request follow-up. */
export const DirectoryInspectorOpen: Story = {
  name: "Directory with Inspector drawer open",
  args: {
    initialView: "directory",
    initialSelectedSlug: "hourly-pr-followup",
  },
};

/** First-use empty state on My routines: starter shelf right in context instead of a barren empty screen. */
export const FirstUseEmptyState: Story = {
  name: "First-use empty state (starter shelf)",
  args: {
    initialView: "mine",
    initialRoutines: [],
  },
};

/** Mobile viewport preview of the Directory (390px). */
export const DirectoryMobile: Story = {
  name: "Directory (mobile 390px)",
  render: () => (
    <div className="mx-auto min-h-screen max-w-sm border-x border-border bg-background p-4">
      <div className="mb-4">
        <h1 className="text-lg font-semibold text-foreground">Routines</h1>
      </div>
      <RoutinesDirectoryWorkspace initialView="directory" />
    </div>
  ),
};
