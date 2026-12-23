import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { TeamsSettingsPage } from "@/components/teams/TeamsSettingsPage";
import { downgradedPlanEnforcement, storybookTeams } from "../../fixtures/teams";

const meta = {
  id: "teams-settings-page",
  title:
    "Agents and reusable capabilities/Team packages and installation/Teams Access Control/Settings Page",
  component: TeamsSettingsPage,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["teams/configuration"],
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Devserver-only Teams settings overview (disabled in production and staging unless VITE_ENABLE_TEAMS_DEV_UI=true). Covers populated list, empty state, non-admin viewer permissions, and downgraded read-only plan enforcement.",
    },
  },
} satisfies Meta<typeof TeamsSettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultPopulated: Story = {
  args: {
    teams: storybookTeams,
    canCreateTeam: true,
    planEnforcement: { status: "active" },
  },
  render: (args) => {
    const [selectedId, setSelectedId] = useState<string | null>(storybookTeams[0]?.id ?? null);
    return (
      <TeamsSettingsPage
        {...args}
        selectedTeamId={selectedId}
        onSelectTeam={(team) => setSelectedId(team.id)}
      />
    );
  },
};

export const EmptyState: Story = {
  args: {
    teams: [],
    canCreateTeam: true,
    planEnforcement: { status: "active" },
  },
};

export const MemberWithoutCreatePermission: Story = {
  args: {
    teams: storybookTeams.filter(
      (t) => t.id === "team-sales" || t.id === "team-product-eng",
    ),
    canCreateTeam: false,
    planEnforcement: { status: "active" },
  },
};

export const PlanDowngradedReadOnly: Story = {
  args: {
    teams: storybookTeams,
    canCreateTeam: true,
    planEnforcement: downgradedPlanEnforcement,
    onUpgradePlan: () => {},
  },
};
