import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { CreateEditTeamDialog } from "@/components/teams/CreateEditTeamDialog";
import { TeamsSettingsPage } from "@/components/teams/TeamsSettingsPage";
import type { TeamSummary } from "@/components/teams/types";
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
        "Devserver-only Teams settings list (disabled in production and staging unless VITE_ENABLE_TEAMS_DEV_UI=true). Covers populated list with interactive team creation, empty state, viewer without create permission, and downgraded read-only plan enforcement.",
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
    const [teams, setTeams] = useState<TeamSummary[]>(args.teams);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [createOpen, setCreateOpen] = useState(false);

    return (
      <>
        <TeamsSettingsPage
          {...args}
          teams={teams}
          selectedTeamId={selectedId}
          onSelectTeam={(team) => setSelectedId(team.id)}
          onCreateTeam={() => setCreateOpen(true)}
        />
        <CreateEditTeamDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          mode="create"
          onSubmit={(input) => {
            const next: TeamSummary = {
              id: `team-local-${Date.now()}`,
              companyId: "company-storybook",
              name: input.name,
              slug: input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
              defaultVisibility: input.defaultVisibility,
              isLowTrustPod: false,
              humanCount: 1,
              agentCount: 0,
              lowTrustAgentCount: 0,
              archivedAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            setTeams((prev) => [next, ...prev]);
            setSelectedId(next.id);
            setCreateOpen(false);
          }}
        />
      </>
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
