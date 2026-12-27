import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { AddTeamMemberDialog } from "@/components/teams/AddTeamMemberDialog";
import { CreateEditTeamDialog } from "@/components/teams/CreateEditTeamDialog";
import {
  TeamBreakGlassBanner,
  TeamBreakGlassDialog,
} from "@/components/teams/TeamBreakGlassDialog";
import { Button } from "@/components/ui/button";
import {
  addablePrincipalsFixture,
  peopleOpsBreakGlassFixture,
  salesTeamDetail,
} from "../../fixtures/teams";

function DialogStoryHost({ children }: { children: React.ReactNode }) {
  return <div className="min-h-80 p-4">{children}</div>;
}

const meta = {
  id: "teams-dialogs",
  title:
    "Agents and reusable capabilities/Team packages and installation/Teams Access Control/Team Dialogs & Break-Glass",
  component: DialogStoryHost,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["teams/configuration"],
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Devserver-only Teams dialogs: minimal Create/Edit Team (Name + Privacy), Add Member with low-trust single-team conflict warning, Audited Break-Glass Confirmation, and Active Break-Glass Banner.",
    },
  },
} satisfies Meta<typeof DialogStoryHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CreateTeam: Story = {
  args: { children: null },
  render: () => {
    const [open, setOpen] = useState(true);
    return (
      <DialogStoryHost>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          Open Create team
        </Button>
        <CreateEditTeamDialog
          open={open}
          onOpenChange={setOpen}
          mode="create"
          onSubmit={() => setOpen(false)}
        />
      </DialogStoryHost>
    );
  },
};

export const EditTeam: Story = {
  args: { children: null },
  render: () => {
    const [open, setOpen] = useState(true);
    return (
      <DialogStoryHost>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          Open Edit team
        </Button>
        <CreateEditTeamDialog
          open={open}
          onOpenChange={setOpen}
          mode="edit"
          initialTeam={salesTeamDetail}
          onSubmit={() => setOpen(false)}
        />
      </DialogStoryHost>
    );
  },
};

export const AddMemberWithLowTrustConflict: Story = {
  args: { children: null },
  render: () => {
    const [open, setOpen] = useState(true);
    return (
      <DialogStoryHost>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          Open Add member
        </Button>
        <AddTeamMemberDialog
          open={open}
          onOpenChange={setOpen}
          teamName="Sales"
          candidates={addablePrincipalsFixture}
          initialSelection="agent:agent-inbound-email"
          onAddMember={() => setOpen(false)}
        />
      </DialogStoryHost>
    );
  },
};

export const AuditedBreakGlassConfirmation: Story = {
  args: { children: null },
  render: () => {
    const [open, setOpen] = useState(true);
    return (
      <DialogStoryHost>
        <Button variant="destructive" size="sm" onClick={() => setOpen(true)}>
          Open Break-glass confirmation
        </Button>
        <TeamBreakGlassDialog
          open={open}
          onOpenChange={setOpen}
          context={{
            ...peopleOpsBreakGlassFixture,
            reason: "",
          }}
          onConfirm={() => setOpen(false)}
        />
      </DialogStoryHost>
    );
  },
};

export const ActiveBreakGlassBanner: Story = {
  args: { children: null },
  render: () => {
    const [active, setActive] = useState(true);
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        {active ? (
          <TeamBreakGlassBanner
            context={peopleOpsBreakGlassFixture}
            onExit={() => setActive(false)}
          />
        ) : (
          <div className="flex items-center justify-between rounded-md border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
            <span>Break-glass session ended.</span>
            <Button variant="outline" size="xs" onClick={() => setActive(true)}>
              Restore banner
            </Button>
          </div>
        )}
      </div>
    );
  },
};
