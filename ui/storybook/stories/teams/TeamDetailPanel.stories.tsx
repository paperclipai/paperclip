import type { Meta, StoryObj } from "@storybook/react-vite";
import { TeamDetailPanel } from "@/components/teams/TeamDetailPanel";
import {
  externalTriagePodDetail,
  peopleOpsBreakGlassFixture,
  peopleOpsDetail,
  salesTeamDetail,
} from "../../fixtures/teams";

const meta = {
  id: "teams-detail-panel",
  title:
    "Agents and reusable capabilities/Team packages and installation/Teams Access Control/Team Detail Panel",
  component: TeamDetailPanel,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["teams/configuration"],
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Devserver-only TeamDetailPanel showing Members (humans + agents, low-trust single-team badge, role controls), Shared Resources (connectors, secrets, record databases, routines, environments, budget), and Settings tabs.",
    },
  },
} satisfies Meta<typeof TeamDetailPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const LowTrustQuarantinePod: Story = {
  args: {
    team: externalTriagePodDetail,
    canManageMembers: true,
    canEditSettings: true,
    defaultTab: "members",
  },
};

export const SalesSharedInboxTeam: Story = {
  args: {
    team: salesTeamDetail,
    canManageMembers: true,
    canEditSettings: true,
    defaultTab: "resources",
  },
};

export const PeopleOpsConfidentialTeam: Story = {
  args: {
    team: peopleOpsDetail,
    canManageMembers: true,
    canEditSettings: true,
    breakGlassContext: peopleOpsBreakGlassFixture,
    defaultTab: "members",
  },
};
