import type { Meta, StoryObj } from "@storybook/react-vite";
import { TeamDetailPanel } from "@/components/teams/TeamDetailPanel";
import {
  addablePrincipalsFixture,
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
        "Devserver-only TeamDetailPanel with inline person/agent member picker, shared resources list, and minimal Name + Privacy settings.",
    },
  },
} satisfies Meta<typeof TeamDetailPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const LowTrustQuarantinePod: Story = {
  args: {
    team: externalTriagePodDetail,
    addableCandidates: addablePrincipalsFixture,
    canManageMembers: true,
    canEditSettings: true,
    defaultTab: "members",
  },
};

export const SalesSharedInboxTeam: Story = {
  args: {
    team: salesTeamDetail,
    addableCandidates: addablePrincipalsFixture,
    canManageMembers: true,
    canEditSettings: true,
    defaultTab: "resources",
  },
};

export const PeopleOpsConfidentialTeam: Story = {
  args: {
    team: peopleOpsDetail,
    addableCandidates: addablePrincipalsFixture,
    canManageMembers: true,
    canEditSettings: true,
    breakGlassContext: peopleOpsBreakGlassFixture,
    defaultTab: "members",
  },
};
