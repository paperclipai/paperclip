import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  TeamMembershipList,
  TeamProfileView,
  type TeamMembershipItem,
  type TeamProfileTask,
} from "@/components/teams";
import type { TeamDetail } from "@/components/teams/types";
import {
  externalTriagePodDetail,
  peopleOpsBreakGlassFixture,
  peopleOpsDetail,
  salesTeamDetail,
} from "../../fixtures/teams";

const salesTasks: TeamProfileTask[] = [
  {
    id: "task-sales-1",
    identifier: "PAP-412",
    title: "Draft Q4 renewal pricing addendum for Northwind",
    status: "in_progress",
    updatedLabel: "14m ago",
    assignee: { type: "agent", id: "agent-deal-desk", name: "Deal Desk Copilot" },
  },
  {
    id: "task-sales-2",
    identifier: "PAP-408",
    title: "Approve custom MSA redlines for Acme Health",
    status: "in_review",
    updatedLabel: "1h ago",
    assignee: { type: "user", id: "user-elena", name: "Elena Rostova", avatarInitials: "ER" },
  },
  {
    id: "task-sales-3",
    identifier: "PAP-399",
    title: "Reconcile HubSpot stage changes with weekly forecast",
    status: "blocked",
    updatedLabel: "3h ago",
    assignee: { type: "agent", id: "agent-pipeline-analyst", name: "Pipeline Analyst" },
  },
];

const triageTasks: TeamProfileTask[] = [
  {
    id: "task-triage-1",
    identifier: "PAP-519",
    title: "Classify 18 inbound support emails from billing queue",
    status: "in_progress",
    updatedLabel: "6m ago",
    assignee: { type: "agent", id: "agent-inbound-email", name: "Inbound Email Triage" },
  },
  {
    id: "task-triage-2",
    identifier: "PAP-514",
    title: "Review flagged refund escalation before external reply",
    status: "in_review",
    updatedLabel: "42m ago",
    assignee: { type: "user", id: "user-priya", name: "Priya Nair", avatarInitials: "PN" },
  },
];

const emptyTeamDetail: TeamDetail = {
  id: "team-new-growth",
  companyId: "company-storybook",
  name: "Growth Experiments",
  slug: "growth-experiments",
  defaultVisibility: "company_open",
  isLowTrustPod: false,
  humanCount: 1,
  agentCount: 0,
  lowTrustAgentCount: 0,
  monthlyBudgetCents: null,
  spentMonthlyCents: 0,
  archivedAt: null,
  createdAt: "2026-12-24T18:00:00.000Z",
  updatedAt: "2026-12-24T18:00:00.000Z",
  members: [
    {
      id: "tm-growth-1",
      teamId: "team-new-growth",
      principalType: "user",
      principalId: "user-elena",
      displayName: "Elena Rostova",
      email: "elena@acme.test",
      avatarInitials: "ER",
      role: "lead",
      trustLevel: "standard",
      singleTeamOnly: false,
      joinedAt: "2026-12-24T18:00:00.000Z",
    },
  ],
  sharedResources: [],
};

const sampleMemberships: TeamMembershipItem[] = [
  {
    id: "team-sales",
    name: "Sales",
    slug: "sales",
    role: "lead",
    defaultVisibility: "team_private",
  },
  {
    id: "team-product-eng",
    name: "Product Engineering",
    slug: "product-engineering",
    role: "member",
    defaultVisibility: "company_open",
  },
  {
    id: "team-people-ops",
    name: "People Ops",
    slug: "people-ops",
    role: "member",
    defaultVisibility: "team_private",
  },
];

const meta = {
  id: "teams-profile-view",
  title:
    "Agents and reusable capabilities/Team packages and installation/Teams Access Control/Team Profile",
  component: TeamProfileView,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["teams/configuration"],
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Operational TeamProfileView (distinct from TeamDetailPanel settings) and shared TeamMembershipList chips for agent configuration and human profiles. Uses synthetic fixture data; no live team API calls.",
    },
  },
} satisfies Meta<typeof TeamProfileView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SalesTeam: Story = {
  args: {
    team: salesTeamDetail,
    description:
      "Enterprise pipeline, renewals, and deal-desk automation across Gmail, HubSpot, and shared deal records.",
    tasks: salesTasks,
    canManageSettings: true,
    onNewTask: () => {},
  },
};

export const ExternalTriagePod: Story = {
  args: {
    team: externalTriagePodDetail,
    description:
      "Isolated quarantine pod for inbound customer email and webhook triage with low-trust review enforcement.",
    tasks: triageTasks,
    canManageSettings: true,
    onNewTask: () => {},
  },
};

export const ConfidentialBreakGlass: Story = {
  args: {
    team: peopleOpsDetail,
    description:
      "Confidential recruiting, onboarding, and employee operations with private team visibility.",
    tasks: [],
    canManageSettings: true,
    breakGlassContext: peopleOpsBreakGlassFixture,
    onExitBreakGlass: () => {},
  },
};

export const EmptyNewTeam: Story = {
  args: {
    team: emptyTeamDetail,
    description: "New cross-functional experiments team.",
    tasks: [],
    canManageSettings: true,
    onNewTask: () => {},
  },
};

export const ReadOnlyMember: Story = {
  args: {
    team: salesTeamDetail,
    description:
      "Enterprise pipeline, renewals, and deal-desk automation across Gmail, HubSpot, and shared deal records.",
    tasks: salesTasks,
    canManageSettings: false,
  },
};

export const MembershipChipsVariants: Story = {
  args: {
    team: salesTeamDetail,
  },
  render: () => (
    <div className="mx-auto max-w-xl space-y-6">
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          Multiple teams (with Lead indicator)
        </div>
        <TeamMembershipList teams={sampleMemberships} />
      </div>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          Low-trust agent (single-team containment)
        </div>
        <TeamMembershipList
          teams={[
            {
              id: "team-external-triage",
              name: "External Triage Pod",
              slug: "external-triage-pod",
              role: "member",
              defaultVisibility: "team_private",
              isLowTrustPod: true,
            },
          ]}
          singleTeamOnly
        />
      </div>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">
          Overflow collapse (maxVisible = 2)
        </div>
        <TeamMembershipList
          maxVisible={2}
          teams={[
            ...sampleMemberships,
            {
              id: "team-security",
              name: "Security",
              slug: "security",
              role: "member",
              defaultVisibility: "team_private",
            },
            {
              id: "team-support",
              name: "Customer Support",
              slug: "customer-support",
              role: "lead",
              defaultVisibility: "company_open",
            },
          ]}
        />
      </div>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">No teams</div>
        <TeamMembershipList teams={[]} manageHref="/company/settings/teams" />
      </div>
    </div>
  ),
};
