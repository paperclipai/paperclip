import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  ResourceShareDialog,
  type ResourceShareDialogProps,
} from "@/components/teams/ResourceAccessAudiencePicker";
import type { ResourceAccessValue } from "@/components/teams/types";
import { Button } from "@/components/ui/button";
import {
  downgradedPlanEnforcement,
  resourceAccessCandidatesFixture,
  supportKbEntitiesFixture,
} from "../../fixtures/teams";

const meta = {
  id: "teams-resource-access-picker",
  title:
    "Agents and reusable capabilities/Team packages and installation/Teams Access Control/Share Dialog (Person, Agent, or Team)",
  component: ResourceShareDialog,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["teams/configuration"],
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Unified Person, Agent, and Team share dialog matching DatabaseShareDialog. All three entity types are added via the same SearchableSelect and configured identically in one row list.",
    },
  },
} satisfies Meta<typeof ResourceShareDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

function InteractiveShareDialog({
  resourceName,
  initialValue,
  showAccessLevels = true,
  hideVisibilityToggle = false,
  downgraded = false,
}: {
  resourceName: string;
  initialValue: ResourceAccessValue;
  showAccessLevels?: boolean;
  hideVisibilityToggle?: boolean;
  downgraded?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [value, setValue] = useState<ResourceAccessValue>(initialValue);

  return (
    <div className="min-h-80 p-4">
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Share {resourceName}
      </Button>
      <ResourceShareDialog
        open={open}
        onOpenChange={setOpen}
        resourceName={resourceName}
        candidates={resourceAccessCandidatesFixture}
        value={value}
        onChange={setValue}
        showAccessLevels={showAccessLevels}
        hideVisibilityToggle={hideVisibilityToggle}
        planEnforcement={downgraded ? downgradedPlanEnforcement : { status: "active" }}
      />
    </div>
  );
}

const baseArgs: ResourceShareDialogProps = {
  open: true,
  onOpenChange: () => {},
  resourceName: "Support KB articles",
  candidates: resourceAccessCandidatesFixture,
  value: {
    visibility: "private",
    entities: supportKbEntitiesFixture,
  },
  onChange: () => {},
};

export const RecordDatabaseAcl: Story = {
  args: baseArgs,
  render: () => (
    <InteractiveShareDialog
      resourceName="Support KB articles"
      initialValue={{
        visibility: "private",
        entities: supportKbEntitiesFixture,
      }}
    />
  ),
};

export const ProjectSharing: Story = {
  args: {
    ...baseArgs,
    resourceName: "Project Apollo",
    showAccessLevels: false,
  },
  render: () => (
    <InteractiveShareDialog
      resourceName="Project Apollo"
      showAccessLevels={false}
      initialValue={{
        visibility: "private",
        entities: [
          {
            id: "user:user-michael",
            entityType: "user",
            entityId: "user-michael",
            displayName: "Michael Nguyen",
            isOwner: true,
            accessLevel: "manage",
          },
          {
            id: "team:team-project-apollo",
            entityType: "team",
            entityId: "team-project-apollo",
            displayName: "Project Apollo",
            memberCount: 4,
            accessLevel: "edit",
          },
          {
            id: "agent:agent-fde-bot",
            entityType: "agent",
            entityId: "agent-fde-bot",
            displayName: "FDE-Bot",
            accessLevel: "edit",
          },
        ],
      }}
    />
  ),
};

export const SalesGmailConnectorGrant: Story = {
  args: {
    ...baseArgs,
    resourceName: "sales@company.com",
    hideVisibilityToggle: true,
  },
  render: () => (
    <InteractiveShareDialog
      resourceName="sales@company.com"
      hideVisibilityToggle
      initialValue={{
        visibility: "private",
        entities: [
          {
            id: "user:user-elena",
            entityType: "user",
            entityId: "user-elena",
            displayName: "Elena Rostova",
            isOwner: true,
            accessLevel: "manage",
          },
          {
            id: "team:team-sales",
            entityType: "team",
            entityId: "team-sales",
            displayName: "Sales",
            memberCount: 6,
            accessLevel: "edit",
          },
          {
            id: "agent:agent-deal-desk",
            entityType: "agent",
            entityId: "agent-deal-desk",
            displayName: "Deal Desk Copilot",
            accessLevel: "edit",
          },
        ],
      }}
    />
  ),
};

export const ReadOnlyDowngradedState: Story = {
  args: {
    ...baseArgs,
    resourceName: "Compensation bands",
    planEnforcement: downgradedPlanEnforcement,
  },
  render: () => (
    <InteractiveShareDialog
      resourceName="Compensation bands"
      downgraded
      initialValue={{
        visibility: "private",
        entities: [
          {
            id: "user:user-claire",
            entityType: "user",
            entityId: "user-claire",
            displayName: "Claire Bennett",
            isOwner: true,
            accessLevel: "manage",
          },
          {
            id: "team:team-people-ops",
            entityType: "team",
            entityId: "team-people-ops",
            displayName: "People Ops",
            memberCount: 3,
            accessLevel: "manage",
          },
          {
            id: "user:user-jordan",
            entityType: "user",
            entityId: "user-jordan",
            displayName: "Jordan Lee",
            accessLevel: "view",
          },
        ],
      }}
    />
  ),
};

export const SecretAccessPermissions: Story = {
  args: {
    ...baseArgs,
    resourceName: "X_API_TOKEN",
    accessLevelOptions: [
      { value: "use", label: "Can use" },
      { value: "manage", label: "Can manage" },
    ],
    defaultInviteLevel: "use",
    lockAgentAccessLevel: "use",
  },
  render: () => {
    function SecretShareDemo() {
      const [open, setOpen] = useState(true);
      const [value, setValue] = useState<ResourceAccessValue>({
        visibility: "private",
        entities: [
          {
            id: "user:user-dotta",
            entityType: "user",
            entityId: "user-dotta",
            displayName: "Dotta (you)",
            isOwner: true,
            ownerLabel: "Owner · Can manage",
            accessLevel: "manage",
          },
          {
            id: "team:team-sales",
            entityType: "team",
            entityId: "team-sales",
            displayName: "Growth",
            memberCount: 5,
            accessLevel: "use",
          },
          {
            id: "agent:agent-mayer",
            entityType: "agent",
            entityId: "agent-mayer",
            displayName: "Mayer",
            isSharedAgent: true,
            accessLevel: "use",
          },
        ],
      });
      return (
        <div className="min-h-80 p-4">
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            Share X_API_TOKEN
          </Button>
          <ResourceShareDialog
            open={open}
            onOpenChange={setOpen}
            resourceName="X_API_TOKEN"
            candidates={resourceAccessCandidatesFixture}
            value={value}
            onChange={setValue}
            accessLevelOptions={[
              { value: "use", label: "Can use" },
              { value: "manage", label: "Can manage" },
            ]}
            defaultInviteLevel="use"
            lockAgentAccessLevel="use"
            sharedAgentWarning="This shared agent won't receive this secret when working for unauthorized people, but files or notes it writes in a shared workspace could persist across runs."
          />
        </div>
      );
    }
    return <SecretShareDemo />;
  },
};
