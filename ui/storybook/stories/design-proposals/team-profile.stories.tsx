import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { TeamProfileProposal } from "../../support/design-proposals/TeamProfileProposal";

const meta = {
  id: "design-team-profile",
  title: "Design proposals/Patterns/Team profile & memberships",
  component: TeamProfileProposal,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/teams/sales"],
    docs: {
      description: {
        component:
          "Interactive proposal for the operational Team Profile page (distinct from /company/settings/teams/:teamId), plus Team Membership chips on Agent Configuration (Overview Profile panel + Permissions / Trust tab) and Human Profiles (/u/:userSlug). Click any person or agent in the team roster to visit their profile, click any team chip to jump back to that team profile, or click Team settings to compare the admin settings view.",
      },
    },
    paperclip: {
      capabilities: ["teams/configuration"],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested design for an operational Team Profile page and team membership displays on Agent Configuration and Human Profile pages before production wiring.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, TeamProfileView, TeamMembershipList, TeamDetailPanel, AgentAvatar, Avatar, IssueStatusBadge, and shared UI primitives. Navigation between Team Profile, Team Settings, Agent Configuration, and Human Profile is local fixture state; no backend API or permission checks execute.",
    },
  },
} satisfies Meta<typeof TeamProfileProposal>;

export default meta;
type Story = StoryObj<typeof meta>;

export const TeamProfile: Story = {
  args: {
    initialSurface: "team-profile",
    initialTeamId: "team-sales",
  },
};

export const LowTrustPodProfile: Story = {
  args: {
    initialSurface: "team-profile",
    initialTeamId: "team-external-triage",
  },
};

export const AgentConfigurationWithTeams: Story = {
  args: {
    initialSurface: "agent-config",
    initialAgentId: "agent-deal-desk",
    initialAgentTab: "overview",
  },
};

export const AgentPermissionsWithTeams: Story = {
  args: {
    initialSurface: "agent-config",
    initialAgentId: "agent-deal-desk",
    initialAgentTab: "permissions",
  },
};

export const LowTrustAgentConfiguration: Story = {
  args: {
    initialSurface: "agent-config",
    initialAgentId: "agent-inbound-email",
    initialAgentTab: "overview",
  },
};

export const HumanProfileWithTeams: Story = {
  args: {
    initialSurface: "human-profile",
    initialHumanId: "user-elena",
  },
};

export const LightMode: Story = {
  args: {
    initialSurface: "team-profile",
    initialTeamId: "team-sales",
  },
  globals: { theme: "light" },
};

export const MobileTeamProfile: Story = {
  args: {
    initialSurface: "team-profile",
    initialTeamId: "team-sales",
    mobile: true,
  },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const MobileAgentConfiguration: Story = {
  args: {
    initialSurface: "agent-config",
    initialAgentId: "agent-deal-desk",
    initialAgentTab: "overview",
    mobile: true,
  },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const MobileHumanProfile: Story = {
  args: {
    initialSurface: "human-profile",
    initialHumanId: "user-elena",
    mobile: true,
  },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const CrossSurfaceJourney: Story = {
  args: {
    initialSurface: "team-profile",
    initialTeamId: "team-sales",
  },
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Inspect operational Team Profile (not settings)", async () => {
      await expect(await canvas.findByRole("heading", { name: "Sales" })).toBeVisible();
      await expect(canvas.getByRole("region", { name: "Active tasks" })).toBeVisible();
      await expect(canvas.getByRole("region", { name: "Shared resources" })).toBeVisible();
    });

    await step("Navigate from Team roster to Agent Configuration and see Teams", async () => {
      await userEvent.click(canvas.getByRole("link", { name: /Deal Desk Copilot/i }));
      await expect(
        await canvas.findByRole("heading", { name: "Deal Desk Copilot" }),
      ).toBeVisible();
      const agentTeams = canvas.getByTestId("agent-profile-teams");
      await expect(within(agentTeams).getByRole("link", { name: /Sales/i })).toBeVisible();
      await expect(within(agentTeams).getByRole("link", { name: /People Ops/i })).toBeVisible();
    });

    await step("Jump back to Team Profile via team chip, then open Human Profile", async () => {
      const agentTeams = canvas.getByTestId("agent-profile-teams");
      await userEvent.click(within(agentTeams).getByRole("link", { name: /Sales/i }));
      await expect(await canvas.findByRole("heading", { name: "Sales" })).toBeVisible();

      await userEvent.click(canvas.getByRole("link", { name: /Elena Rostova/i }));
      await expect(await canvas.findByRole("heading", { name: "Elena Rostova" })).toBeVisible();
      const humanTeams = canvas.getByTestId("human-profile-teams");
      await expect(within(humanTeams).getByRole("link", { name: /Sales/i })).toBeVisible();
    });

    await step("Return to Team Profile and open Team Settings", async () => {
      const humanTeams = canvas.getByTestId("human-profile-teams");
      await userEvent.click(within(humanTeams).getByRole("link", { name: /Sales/i }));
      await expect(await canvas.findByRole("heading", { name: "Sales" })).toBeVisible();

      await userEvent.click(canvas.getByRole("link", { name: "Team settings" }));
      await expect(
        await canvas.findByRole("button", { name: /Back to Sales profile/i }),
      ).toBeVisible();
    });
  },
};
