import type { Meta, StoryObj } from "@storybook/react-vite";
import { Routines } from "@/pages/Routines";
import { routineViewStorageKey } from "@/lib/routine-list-view";
import { directoryUsers, initialFolders, initialRoutines } from "../../prototypes/routines-list/data";
import { FolderColumn, FolderRows, FolderSections, FolderTabs, FolderViewMenu, RoutinesFrame } from "../../prototypes/routines-list/RoutinesListVariations";
import { prepareFixtureApi } from "../../support/capability-gaps/api";

const meta = {
  id: "design-routines-list-variations",
  title: "Design proposals/Pages/Routines list variations",
  component: RoutinesFrame,
  args: { narrow: false, children: null },
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/routines"],
    paperclip: {
      capabilities: ["routines/management"],
      status: "proposed",
      home: "design-proposals",
      exception: "Five candidate layouts for the Routines list, staged so one direction can be chosen before production changes.",
      implementation: "prototype",
      boundary: "fixtures",
      notes: "Before mounts the production Routines page with the routine directory enabled. A to E share one fixture set and the production row, table, group heading, search, filter and folder dialogs. Search, filters, sorting, grouping, columns, enable, archive and folder edits change local state. Running and creating routines only show a notice.",
    },
  },
  beforeEach: () => {
    localStorage.removeItem(routineViewStorageKey("company-storybook", "user-board"));
    return prepareFixtureApi([
      { path: "/api/instance/settings/experimental", read: () => ({ enableInstallableRoutines: true }) },
      { path: "/api/companies/company-storybook/routines", read: () => initialRoutines },
      { path: "/api/companies/company-storybook/folders", read: () => ({ kind: "routine", folders: initialFolders, allCount: initialRoutines.length, unfiledCount: 0 }) },
      { path: "/api/companies/company-storybook/user-directory", read: () => ({ users: directoryUsers }) },
    ]).cleanup;
  },
} satisfies Meta<typeof RoutinesFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Before: Story = { render: ({ narrow }) => <RoutinesFrame narrow={narrow}><Routines /></RoutinesFrame> };
export const AFolderSections: Story = { name: "A. Folder sections", render: ({ narrow }) => <RoutinesFrame narrow={narrow}><FolderSections /></RoutinesFrame> };
export const BFolderMenu: Story = { name: "B. Folder menu", render: ({ narrow }) => <RoutinesFrame narrow={narrow}><FolderViewMenu /></RoutinesFrame> };
export const CFolderTabs: Story = { name: "C. Folder tabs", render: ({ narrow }) => <RoutinesFrame narrow={narrow}><FolderTabs /></RoutinesFrame> };
export const DFolderRows: Story = { name: "D. Folder rows", render: ({ narrow }) => <RoutinesFrame narrow={narrow}><FolderRows /></RoutinesFrame> };
export const DInsideFolder: Story = { name: "D. Inside a folder", render: ({ narrow }) => <RoutinesFrame narrow={narrow}><FolderRows initialFolder="ops" /></RoutinesFrame> };
export const EFolderColumn: Story = { name: "E. Folder column", render: ({ narrow }) => <RoutinesFrame narrow={narrow}><FolderColumn /></RoutinesFrame> };
