import type { TeamMembershipItem, TeamProfileTask } from "@/components/teams";
import type { TeamDetail } from "@/components/teams/types";
import {
  externalTriagePodDetail,
  peopleOpsDetail,
  salesTeamDetail,
} from "./teams";

export type TeamProfileProposalTeamId =
  | "team-sales"
  | "team-external-triage"
  | "team-people-ops";

export type TeamProfileProposalAgentId =
  | "agent-deal-desk"
  | "agent-pipeline-analyst"
  | "agent-inbound-email"
  | "agent-ticket-classifier"
  | "agent-webhook-intake"
  | "agent-onboarding-coord";

export type TeamProfileProposalHumanId =
  | "user-elena"
  | "user-diego"
  | "user-hannah"
  | "user-marcus"
  | "user-priya"
  | "user-claire"
  | "user-david";

export const TEAM_DESCRIPTIONS: Record<TeamProfileProposalTeamId, string> = {
  "team-sales":
    "Enterprise pipeline, renewals, and deal-desk automation across Gmail, HubSpot, and shared deal records.",
  "team-external-triage":
    "Isolated quarantine pod for inbound customer email and webhook triage with low-trust review enforcement.",
  "team-people-ops":
    "Confidential recruiting, onboarding, and employee operations with private team visibility.",
};

export const TEAM_TASKS: Record<TeamProfileProposalTeamId, TeamProfileTask[]> = {
  "team-sales": [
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
    {
      id: "task-sales-4",
      identifier: "PAP-391",
      title: "Prepare Monday pipeline digest slides",
      status: "todo",
      updatedLabel: "1d ago",
      assignee: { type: "user", id: "user-marcus", name: "Marcus Vance", avatarInitials: "MV" },
    },
  ],
  "team-external-triage": [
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
  ],
  "team-people-ops": [
    {
      id: "task-people-1",
      identifier: "PAP-284",
      title: "Finalize Q1 onboarding checklist for engineering hires",
      status: "in_progress",
      updatedLabel: "2h ago",
      assignee: { type: "user", id: "user-claire", name: "Claire Bennett", avatarInitials: "CB" },
    },
  ],
};

export const TEAMS_BY_ID: Record<TeamProfileProposalTeamId, TeamDetail> = {
  "team-sales": salesTeamDetail,
  "team-external-triage": externalTriagePodDetail,
  "team-people-ops": peopleOpsDetail,
};

export interface AgentProfileFixture {
  id: TeamProfileProposalAgentId;
  name: string;
  harness: string;
  title: string;
  createdBy: string;
  createdAt: string;
  reportsTo: { id: string; name: string };
  skills: string[];
  activityWeek: string;
  runsWeek: string;
  failedRuns: string;
  costsMtd: string;
  budgetUsed: string;
  budgetHint: string;
  isLowTrust: boolean;
  teams: TeamMembershipItem[];
}

export const AGENTS_BY_ID: Record<TeamProfileProposalAgentId, AgentProfileFixture> = {
  "agent-deal-desk": {
    id: "agent-deal-desk",
    name: "Deal Desk Copilot",
    harness: "Claude Code",
    title: "Revenue Operations Specialist",
    createdBy: "Elena Rostova",
    createdAt: "Sep 20, 2026",
    reportsTo: { id: "agent-revops-lead", name: "RevOps Director" },
    skills: ["crm-deal-review", "contract-redlines", "slack-digest"],
    activityWeek: "42",
    runsWeek: "19",
    failedRuns: "0 failed in the last 2 days",
    costsMtd: "$842",
    budgetUsed: "56%",
    budgetHint: "of $1,500 this month",
    isLowTrust: false,
    teams: [
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "member",
        defaultVisibility: "team_private",
      },
      {
        id: "team-people-ops",
        name: "People Ops",
        slug: "people-ops",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
  },
  "agent-pipeline-analyst": {
    id: "agent-pipeline-analyst",
    name: "Pipeline Analyst",
    harness: "Codex",
    title: "Forecast & Reporting Analyst",
    createdBy: "Elena Rostova",
    createdAt: "Oct 10, 2026",
    reportsTo: { id: "agent-revops-lead", name: "RevOps Director" },
    skills: ["hubspot-sync", "forecast-metrics"],
    activityWeek: "27",
    runsWeek: "14",
    failedRuns: "1 failed in the last 2 days",
    costsMtd: "$410",
    budgetUsed: "41%",
    budgetHint: "of $1,000 this month",
    isLowTrust: false,
    teams: [
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
  },
  "agent-inbound-email": {
    id: "agent-inbound-email",
    name: "Inbound Email Triage",
    harness: "Claude Code",
    title: "External Support Triage",
    createdBy: "Priya Nair",
    createdAt: "Oct 2, 2026",
    reportsTo: { id: "agent-support-lead", name: "Support Lead" },
    skills: ["gmail-classify", "ticket-routing"],
    activityWeek: "118",
    runsWeek: "64",
    failedRuns: "0 failed in the last 2 days",
    costsMtd: "$214",
    budgetUsed: "36%",
    budgetHint: "of $600 this month",
    isLowTrust: true,
    teams: [
      {
        id: "team-external-triage",
        name: "External Triage Pod",
        slug: "external-triage-pod",
        role: "member",
        defaultVisibility: "team_private",
        isLowTrustPod: true,
      },
    ],
  },
  "agent-ticket-classifier": {
    id: "agent-ticket-classifier",
    name: "Support Ticket Classifier",
    harness: "Claude Code",
    title: "Inbound Queue Triage",
    createdBy: "Priya Nair",
    createdAt: "Oct 4, 2026",
    reportsTo: { id: "agent-support-lead", name: "Support Lead" },
    skills: ["ticket-routing", "priority-scoring"],
    activityWeek: "94",
    runsWeek: "51",
    failedRuns: "0 failed in the last 2 days",
    costsMtd: "$168",
    budgetUsed: "28%",
    budgetHint: "of $600 this month",
    isLowTrust: true,
    teams: [
      {
        id: "team-external-triage",
        name: "External Triage Pod",
        slug: "external-triage-pod",
        role: "member",
        defaultVisibility: "team_private",
        isLowTrustPod: true,
      },
    ],
  },
  "agent-webhook-intake": {
    id: "agent-webhook-intake",
    name: "Webhook Intake Bot",
    harness: "Codex",
    title: "External Event Intake",
    createdBy: "Priya Nair",
    createdAt: "Oct 12, 2026",
    reportsTo: { id: "agent-support-lead", name: "Support Lead" },
    skills: ["webhook-verify", "ticket-routing"],
    activityWeek: "76",
    runsWeek: "39",
    failedRuns: "0 failed in the last 2 days",
    costsMtd: "$112",
    budgetUsed: "19%",
    budgetHint: "of $600 this month",
    isLowTrust: true,
    teams: [
      {
        id: "team-external-triage",
        name: "External Triage Pod",
        slug: "external-triage-pod",
        role: "member",
        defaultVisibility: "team_private",
        isLowTrustPod: true,
      },
    ],
  },
  "agent-onboarding-coord": {
    id: "agent-onboarding-coord",
    name: "Onboarding Coordinator",
    harness: "Claude Code",
    title: "People Operations Assistant",
    createdBy: "Claire Bennett",
    createdAt: "Aug 28, 2026",
    reportsTo: { id: "agent-people-director", name: "People Ops Lead" },
    skills: ["onboarding-checklists", "calendar-coordination"],
    activityWeek: "31",
    runsWeek: "12",
    failedRuns: "0 failed in the last 2 days",
    costsMtd: "$290",
    budgetUsed: "36%",
    budgetHint: "of $800 this month",
    isLowTrust: false,
    teams: [
      {
        id: "team-people-ops",
        name: "People Ops",
        slug: "people-ops",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
  },
};

export interface HumanProfileFixture {
  id: TeamProfileProposalHumanId;
  name: string;
  slug: string;
  email: string;
  initials: string;
  membershipRole: string;
  joinedLabel: string;
  isSelf: boolean;
  teams: TeamMembershipItem[];
  stats: {
    allTimeTokens: string;
    allTimeSpend: string;
    completed: string;
    completionRate: string;
    openAssigned: string;
    created: string;
    actions7d: string;
    comments7d: string;
  };
  recentTasks: { id: string; identifier: string; title: string; status: string; updated: string }[];
  recentActivity: { id: string; action: string; target: string; created: string }[];
}

export const HUMANS_BY_ID: Record<TeamProfileProposalHumanId, HumanProfileFixture> = {
  "user-elena": {
    id: "user-elena",
    name: "Elena Rostova",
    slug: "elena-rostova",
    email: "elena@acme.test",
    initials: "ER",
    membershipRole: "admin",
    joinedLabel: "joined Sep 12, 2026",
    isSelf: true,
    teams: [
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "lead",
        defaultVisibility: "team_private",
      },
      {
        id: "team-people-ops",
        name: "People Ops",
        slug: "people-ops",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "4.8M",
      allTimeSpend: "$1,940 spent",
      completed: "84",
      completionRate: "91% rate",
      openAssigned: "6",
      created: "112 created",
      actions7d: "39",
      comments7d: "18 comments",
    },
    recentTasks: [
      {
        id: "ht-1",
        identifier: "PAP-408",
        title: "Approve custom MSA redlines for Acme Health",
        status: "in_review",
        updated: "1h ago",
      },
      {
        id: "ht-2",
        identifier: "PAP-387",
        title: "Review Q4 enterprise renewal targets",
        status: "done",
        updated: "2d ago",
      },
      {
        id: "ht-3",
        identifier: "PAP-372",
        title: "Connect HubSpot CRM to Sales team workspace",
        status: "done",
        updated: "4d ago",
      },
    ],
    recentActivity: [
      { id: "ha-1", action: "approved task", target: "task · PAP-408", created: "1h ago" },
      { id: "ha-2", action: "added team member", target: "team · sales", created: "1d ago" },
      { id: "ha-3", action: "shared resource", target: "connector · hubspot", created: "3d ago" },
    ],
  },
  "user-priya": {
    id: "user-priya",
    name: "Priya Nair",
    slug: "priya-nair",
    email: "priya@acme.test",
    initials: "PN",
    membershipRole: "member",
    joinedLabel: "joined Oct 1, 2026",
    isSelf: false,
    teams: [
      {
        id: "team-external-triage",
        name: "External Triage Pod",
        slug: "external-triage-pod",
        role: "lead",
        defaultVisibility: "team_private",
        isLowTrustPod: true,
      },
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "2.1M",
      allTimeSpend: "$620 spent",
      completed: "61",
      completionRate: "88% rate",
      openAssigned: "3",
      created: "74 created",
      actions7d: "52",
      comments7d: "29 comments",
    },
    recentTasks: [
      {
        id: "ht-4",
        identifier: "PAP-514",
        title: "Review flagged refund escalation before external reply",
        status: "in_review",
        updated: "42m ago",
      },
      {
        id: "ht-5",
        identifier: "PAP-501",
        title: "Tune low-trust approval policy for Gmail intake",
        status: "done",
        updated: "3d ago",
      },
    ],
    recentActivity: [
      { id: "ha-4", action: "reviewed escalation", target: "task · PAP-514", created: "42m ago" },
      { id: "ha-5", action: "updated routine", target: "routine · hourly-mail", created: "2d ago" },
    ],
  },
  "user-claire": {
    id: "user-claire",
    name: "Claire Bennett",
    slug: "claire-bennett",
    email: "claire@acme.test",
    initials: "CB",
    membershipRole: "admin",
    joinedLabel: "joined Aug 20, 2026",
    isSelf: false,
    teams: [
      {
        id: "team-people-ops",
        name: "People Ops",
        slug: "people-ops",
        role: "lead",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "1.4M",
      allTimeSpend: "$380 spent",
      completed: "47",
      completionRate: "94% rate",
      openAssigned: "2",
      created: "53 created",
      actions7d: "16",
      comments7d: "9 comments",
    },
    recentTasks: [
      {
        id: "ht-6",
        identifier: "PAP-284",
        title: "Finalize Q1 onboarding checklist for engineering hires",
        status: "in_progress",
        updated: "2h ago",
      },
    ],
    recentActivity: [
      { id: "ha-6", action: "updated document", target: "task · PAP-284", created: "2h ago" },
    ],
  },
  "user-diego": {
    id: "user-diego",
    name: "Diego Morales",
    slug: "diego-morales",
    email: "diego@acme.test",
    initials: "DM",
    membershipRole: "member",
    joinedLabel: "joined Sep 14, 2026",
    isSelf: false,
    teams: [
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "1.9M",
      allTimeSpend: "$510 spent",
      completed: "38",
      completionRate: "86% rate",
      openAssigned: "4",
      created: "45 created",
      actions7d: "22",
      comments7d: "11 comments",
    },
    recentTasks: [
      {
        id: "ht-7",
        identifier: "PAP-410",
        title: "Prepare enterprise security questionnaire responses",
        status: "in_progress",
        updated: "3h ago",
      },
    ],
    recentActivity: [
      { id: "ha-7", action: "commented on task", target: "task · PAP-410", created: "3h ago" },
    ],
  },
  "user-hannah": {
    id: "user-hannah",
    name: "Hannah Cho",
    slug: "hannah-cho",
    email: "hannah@acme.test",
    initials: "HC",
    membershipRole: "member",
    joinedLabel: "joined Sep 18, 2026",
    isSelf: false,
    teams: [
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "1.6M",
      allTimeSpend: "$420 spent",
      completed: "44",
      completionRate: "90% rate",
      openAssigned: "3",
      created: "50 created",
      actions7d: "19",
      comments7d: "10 comments",
    },
    recentTasks: [
      {
        id: "ht-8",
        identifier: "PAP-403",
        title: "Audit Q4 expansion pipeline handoffs",
        status: "done",
        updated: "1d ago",
      },
    ],
    recentActivity: [
      { id: "ha-8", action: "completed task", target: "task · PAP-403", created: "1d ago" },
    ],
  },
  "user-marcus": {
    id: "user-marcus",
    name: "Marcus Vance",
    slug: "marcus-vance",
    email: "marcus@acme.test",
    initials: "MV",
    membershipRole: "member",
    joinedLabel: "joined Oct 5, 2026",
    isSelf: false,
    teams: [
      {
        id: "team-sales",
        name: "Sales",
        slug: "sales",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "1.2M",
      allTimeSpend: "$310 spent",
      completed: "29",
      completionRate: "85% rate",
      openAssigned: "2",
      created: "34 created",
      actions7d: "14",
      comments7d: "7 comments",
    },
    recentTasks: [
      {
        id: "ht-9",
        identifier: "PAP-391",
        title: "Prepare Monday pipeline digest slides",
        status: "todo",
        updated: "1d ago",
      },
    ],
    recentActivity: [
      { id: "ha-9", action: "updated task", target: "task · PAP-391", created: "1d ago" },
    ],
  },
  "user-david": {
    id: "user-david",
    name: "David Kim",
    slug: "david-kim",
    email: "david@acme.test",
    initials: "DK",
    membershipRole: "member",
    joinedLabel: "joined Aug 25, 2026",
    isSelf: false,
    teams: [
      {
        id: "team-people-ops",
        name: "People Ops",
        slug: "people-ops",
        role: "member",
        defaultVisibility: "team_private",
      },
    ],
    stats: {
      allTimeTokens: "980K",
      allTimeSpend: "$245 spent",
      completed: "33",
      completionRate: "92% rate",
      openAssigned: "1",
      created: "36 created",
      actions7d: "11",
      comments7d: "5 comments",
    },
    recentTasks: [
      {
        id: "ht-10",
        identifier: "PAP-279",
        title: "Coordinate equipment shipments for Q1 hires",
        status: "done",
        updated: "2d ago",
      },
    ],
    recentActivity: [
      { id: "ha-10", action: "completed task", target: "task · PAP-279", created: "2d ago" },
    ],
  },
};

export function resolveTeamId(id: string): TeamProfileProposalTeamId {
  if (id === "team-external-triage" || id === "team-people-ops") return id;
  return "team-sales";
}
