import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ResourceAccessAudiencePicker } from "@/components/teams/ResourceAccessAudiencePicker";
import type { ResourceAccessAudienceValue } from "@/components/teams/types";
import { downgradedPlanEnforcement, storybookTeams } from "../../fixtures/teams";

const meta = {
  id: "teams-resource-access-picker",
  title:
    "Agents and reusable capabilities/Team packages and installation/Teams Access Control/Resource Access Audience Picker",
  component: ResourceAccessAudiencePicker,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["teams/configuration"],
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reusable Owner Team & Shared Teams picker designed for the resourceAccessAudience plugin UI slot across Projects, Connector Grants, Secrets, Record Databases, Routines, and Channels.",
    },
  },
} satisfies Meta<typeof ResourceAccessAudiencePicker>;

export default meta;
type Story = StoryObj<typeof meta>;

function InteractivePicker({
  resourceLabel,
  resourceKindLabel,
  initialValue,
  downgraded = false,
}: {
  resourceLabel: string;
  resourceKindLabel: string;
  initialValue: ResourceAccessAudienceValue;
  downgraded?: boolean;
}) {
  const [value, setValue] = useState<ResourceAccessAudienceValue>(initialValue);
  return (
    <div className="mx-auto max-w-xl">
      <ResourceAccessAudiencePicker
        resourceLabel={resourceLabel}
        resourceKindLabel={resourceKindLabel}
        teams={storybookTeams}
        value={value}
        onChange={setValue}
        planEnforcement={downgraded ? downgradedPlanEnforcement : { status: "active" }}
      />
    </div>
  );
}

export const ProjectSharing: Story = {
  args: {
    resourceLabel: "Project Apollo Diligence",
    resourceKindLabel: "Project",
    teams: storybookTeams,
    value: {
      ownerTeamId: "team-project-apollo",
      sharedTeams: [{ teamId: "team-infra-sre", permission: "read" }],
    },
    onChange: () => {},
  },
  render: () => (
    <InteractivePicker
      resourceLabel="Project Apollo Diligence"
      resourceKindLabel="Project"
      initialValue={{
        ownerTeamId: "team-project-apollo",
        sharedTeams: [{ teamId: "team-infra-sre", permission: "read" }],
      }}
    />
  ),
};

export const SalesGmailConnectorGrant: Story = {
  args: {
    resourceLabel: "sales@company.com (Gmail)",
    resourceKindLabel: "Connector grant",
    teams: storybookTeams,
    value: {
      ownerTeamId: "team-sales",
      sharedTeams: [],
    },
    onChange: () => {},
  },
  render: () => (
    <InteractivePicker
      resourceLabel="sales@company.com (Gmail)"
      resourceKindLabel="Connector grant"
      initialValue={{
        ownerTeamId: "team-sales",
        sharedTeams: [],
      }}
    />
  ),
};

export const RecordDatabaseAcl: Story = {
  args: {
    resourceLabel: "sales/deals",
    resourceKindLabel: "Record database",
    teams: storybookTeams,
    value: {
      ownerTeamId: "team-sales",
      sharedTeams: [
        { teamId: "team-product-eng", permission: "read" },
        { teamId: "team-project-apollo", permission: "write" },
      ],
    },
    onChange: () => {},
  },
  render: () => (
    <InteractivePicker
      resourceLabel="sales/deals"
      resourceKindLabel="Record database"
      initialValue={{
        ownerTeamId: "team-sales",
        sharedTeams: [
          { teamId: "team-product-eng", permission: "read" },
          { teamId: "team-project-apollo", permission: "write" },
        ],
      }}
    />
  ),
};

export const ReadOnlyDowngradedState: Story = {
  args: {
    resourceLabel: "people/compensation_bands",
    resourceKindLabel: "Record database",
    teams: storybookTeams,
    value: {
      ownerTeamId: "team-people-ops",
      sharedTeams: [{ teamId: "team-project-apollo", permission: "read" }],
    },
    planEnforcement: downgradedPlanEnforcement,
    onChange: () => {},
  },
  render: () => (
    <InteractivePicker
      resourceLabel="people/compensation_bands"
      resourceKindLabel="Record database"
      initialValue={{
        ownerTeamId: "team-people-ops",
        sharedTeams: [{ teamId: "team-project-apollo", permission: "read" }],
      }}
      downgraded
    />
  ),
};
