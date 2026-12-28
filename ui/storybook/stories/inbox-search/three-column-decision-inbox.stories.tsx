import { useLayoutEffect, useMemo, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type {
  Agent,
  AskUserQuestionsInteraction,
  AttentionFeed,
  AttentionItem,
  AttentionSeverity,
  AttentionSourceKind,
  DecisionHistoryItem,
  RequestConfirmationInteraction,
} from "@paperclipai/shared";
import { Routes, Route } from "@/lib/router";
import { Layout } from "@/components/Layout";
import { CoordinatorNeedsYou } from "@/components/coordinator/CoordinatorNeedsYou";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { queryKeys } from "@/lib/queryKeys";
import { coordinatorAttentionQueryKey } from "@/lib/coordinator-attention";
import { storybookAuthSession } from "../../fixtures/paperclipData";
import { installFixtureApi } from "../../support/capability-gaps/api";

const STORYBOOK_USER_ID = storybookAuthSession.user!.id;
const companyId = "company-storybook";
const NOW = Date.parse("2026-12-28T19:00:00Z");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

const AGENTS: Agent[] = [
  { id: "agent-plain", name: "Plain Support", status: "idle", icon: "message-square" },
  { id: "agent-antigravity", name: "Antigravity", status: "working", icon: "sparkles" },
  { id: "agent-mayer", name: "Mayer", status: "idle", icon: "palette" },
  { id: "agent-codie", name: "Codie", status: "working", icon: "code" },
  { id: "agent-gardener", name: "Test Gardener (GLM)", status: "idle", icon: "shield" },
  { id: "agent-cloudops", name: "CloudOps", status: "idle", icon: "server" },
  { id: "agent-cos", name: "Chief of Staff", status: "idle", icon: "crown" },
  { id: "agent-claude", name: "ClaudeCoder", status: "working", icon: "terminal" },
] as unknown as Agent[];

function baseInteraction(
  id: string,
  issueId: string,
  agentId: string,
  title: string,
  createdAt: string,
) {
  return {
    id,
    companyId,
    issueId,
    createdByType: "agent" as const,
    createdByAgentId: agentId,
    createdByUserId: null,
    addresseeAgentId: null,
    addresseeUserId: STORYBOOK_USER_ID,
    title,
    summary: null,
    status: "pending" as const,
    continuationPolicy: "wake_assignee" as const,
    resolverPolicy: "human_only" as const,
    requestedResolverPolicy: "human_only" as const,
    effectiveResolverPolicy: "human_only" as const,
    resolverPolicyProvenance: "explicit" as const,
    effectiveResolverPolicySource: "requested" as const,
    legacyResolverPolicyAliases: { requested: null, effective: null },
    createdAt,
    updatedAt: createdAt,
    resolvedAt: null,
  };
}

function makeConfirmationInteraction(args: {
  id: string;
  issueId: string;
  agentId: string;
  title: string;
  prompt: string;
  detailsMarkdown: string;
  acceptLabel?: string;
  rejectLabel?: string;
  createdAt: string;
  target?: RequestConfirmationInteraction["payload"]["target"];
}): RequestConfirmationInteraction {
  return {
    ...baseInteraction(args.id, args.issueId, args.agentId, args.title, args.createdAt),
    kind: "request_confirmation",
    payload: {
      version: 1,
      prompt: args.prompt,
      detailsMarkdown: args.detailsMarkdown,
      acceptLabel: args.acceptLabel ?? "Confirm",
      rejectLabel: args.rejectLabel ?? "Request changes",
      rejectRequiresReason: false,
      allowDeclineReason: true,
      target: args.target ?? null,
    },
    result: null,
  };
}

function makeQuestionsInteraction(args: {
  id: string;
  issueId: string;
  agentId: string;
  title: string;
  submitLabel?: string;
  createdAt: string;
  questions: AskUserQuestionsInteraction["payload"]["questions"];
  questionSet?: AskUserQuestionsInteraction["payload"]["questionSet"];
}): AskUserQuestionsInteraction {
  return {
    ...baseInteraction(args.id, args.issueId, args.agentId, args.title, args.createdAt),
    kind: "ask_user_questions",
    payload: {
      version: 1,
      title: args.title,
      submitLabel: args.submitLabel ?? "Submit answers",
      questions: args.questions,
      questionSet: args.questionSet,
    },
    result: null,
  };
}

function makeItem(
  id: string,
  sourceKind: AttentionSourceKind,
  severity: AttentionSeverity,
  title: string,
  whyNow: string,
  overrides: Partial<AttentionItem> = {},
): AttentionItem {
  const at = overrides.activityAt ?? iso(NOW - 45 * MINUTE);
  return {
    id,
    companyId,
    sourceKind,
    subject: {
      kind: sourceKind === "approval" ? "approval" : sourceKind === "failed_run" ? "run" : "issue",
      id: `${id}-subject`,
      companyId,
      title,
      identifier: null,
      status: "pending",
      href: "/PAP/issues/PAP-2401",
      metadata: {},
    },
    whyNow,
    decisionVerbs: [
      { id: "approve", label: "Confirm", description: null },
      { id: "reject", label: "Request changes", description: null },
    ],
    inlineResolvable: true,
    entryRule: "needs_board_decision",
    exitRule: "decision_recorded",
    dedupKey: `dedup:${id}`,
    dismissalKey: `attention:dedup:${id}`,
    dismissal: null,
    severity,
    rank: 0,
    activityAt: at,
    createdAt: at,
    updatedAt: at,
    relatedIssue: {
      kind: "issue",
      id: `issue-${id}`,
      companyId,
      title,
      identifier: "PAP-2401",
      status: "in_review",
      href: "/PAP/issues/PAP-2401",
      metadata: {},
    },
    audience: { kind: "user", userId: STORYBOOK_USER_ID, reason: "addressee" },
    stale: null,
    required: false,
    changeFingerprint: `fp:${id}`,
    closeModes: ["archive", "snooze"],
    obligationKey: null,
    obligationLeadId: null,
    project: { id: "proj-inbox", name: "Decisions", urlKey: "decisions", color: "#7c3aed", icon: "layers" },
    workspace: null,
    expiresAt: null,
    ruleKey: null,
    originAgentName: "Chief of Staff",
    queues: [],
    shelf: false,
    retentionDays: 30,
    keep: false,
    archivedAt: null,
    retentionVersion: 1,
    decideBy: null,
    decideByAttribution: null,
    snoozedUntil: null,
    detail: null,
    trainingExampleId: null,
    ...overrides,
  };
}

const PR_MERGE_INTERACTION = makeConfirmationInteraction({
  id: "intx-pr-26155",
  issueId: "issue-26155",
  agentId: "agent-plain",
  title: "Review and merge PR #26155",
  prompt: "Review and merge PR #26155",
  detailsMarkdown: [
    "**Information for your decision:**",
    "- Fixes duplicate Plain webhook retries creating double triage threads when Slack delivery lags.",
    "- All 14 CI checks green on `fix/plain-webhook-idempotency`; branch is conflict-free with `master`.",
    "- Greptile scored **5/5** with no unresolved comments.",
    "",
    "**What happens for each choice:**",
    "- **Confirm**: Squash-merges PR #26155 into `master` and closes the follow-up ticket.",
    "- **Request changes**: Leaves the PR open and wakes Plain Support with your feedback.",
  ].join("\n"),
  acceptLabel: "Confirm",
  rejectLabel: "Request changes",
  createdAt: iso(NOW - 8 * MINUTE),
  target: {
    type: "custom",
    key: "pr-26155",
    label: "paperclipai/paperclip#26155",
    href: "https://github.com/paperclipai/paperclip/pull/26155",
  },
});

const ELEVENLABS_QUESTIONS_INTERACTION = makeQuestionsInteraction({
  id: "intx-elevenlabs",
  issueId: "issue-26204",
  agentId: "agent-antigravity",
  title: "Unblock interactive ElevenLabs live test",
  submitLabel: "Send choice",
  createdAt: iso(NOW - 24 * MINUTE),
  questions: [
    {
      id: "q-voice-fixture",
      prompt: "How should the staging E2E suite run the interactive ElevenLabs voice test?",
      helpText: "The staging workspace does not have an ElevenLabs API key provisioned yet.",
      selectionMode: "single",
      required: true,
      allowOther: true,
      options: [
        {
          id: "opt-staging-secret",
          label: "Provision a scoped staging ElevenLabs key",
          description: "Runs the real live synthesis round-trip in CI with a $5/mo cap.",
        },
        {
          id: "opt-recorded-fixture",
          label: "Use recorded audio fixture on staging, live key on nightly",
          description: "Keeps PR CI deterministic and avoids quota flakiness during peak hours.",
        },
        {
          id: "opt-skip-staging",
          label: "Skip voice synthesis on staging and verify locally only",
          description: "Fastest unblock today, but staging will not catch webhook regressions.",
        },
      ],
    },
  ],
  questionSet: {
    schema: "paperclip.question_set.v1",
    title: "Unblock interactive ElevenLabs live test",
    submitLabel: "Send choice",
    questions: [
      {
        id: "q-voice-fixture",
        header: "Question context",
        prompt: "How should the staging E2E suite run the interactive ElevenLabs voice test?",
        helpText: "The staging workspace does not have an ElevenLabs API key provisioned yet.",
        required: true,
        answerMode: "single_select",
        options: [
          {
            id: "opt-staging-secret",
            label: "Provision a scoped staging ElevenLabs key",
            description: "Runs the real live synthesis round-trip in CI with a $5/mo cap.",
            recommended: true,
          },
          {
            id: "opt-recorded-fixture",
            label: "Use recorded audio fixture on staging, live key on nightly",
            description: "Keeps PR CI deterministic and avoids quota flakiness during peak hours.",
          },
          {
            id: "opt-skip-staging",
            label: "Skip voice synthesis on staging and verify locally only",
            description: "Fastest unblock today, but staging will not catch webhook regressions.",
          },
        ],
        customAnswer: {
          enabled: true,
          label: "Other",
          placeholder: "Describe another way to unblock the live test…",
        },
      },
    ],
  },
});

const PROTOTYPE_CONFIRM_INTERACTION = makeConfirmationInteraction({
  id: "intx-pinned-grid",
  issueId: "issue-26188",
  agentId: "agent-mayer",
  title: "Approve experimental Pinned agent grid prototype for merge",
  prompt: "Approve experimental Pinned agent grid prototype for merge",
  detailsMarkdown: [
    "Ready to merge behind the `enablePinnedAgentGrid` experimental toggle.",
    "",
    "- Reuses `AgentAvatar` and existing status pills with zero custom hex colors.",
    "- Keyboard focus order and mobile collapse verified in Storybook.",
    "- Does not touch the right-hand task rail.",
  ].join("\n"),
  acceptLabel: "Confirm",
  rejectLabel: "Request changes",
  createdAt: iso(NOW - 52 * MINUTE),
  target: {
    type: "issue_document",
    issueId: "issue-26188",
    key: "prototype-notes",
    revisionId: "rev-1",
    label: "Pinned agent grid notes",
  },
});

const QA_LOG_FREEFORM_INTERACTION = makeQuestionsInteraction({
  id: "intx-qa-log",
  issueId: "issue-26219",
  agentId: "agent-codie",
  title: "Find the QA task submission log",
  submitLabel: "Submit answers",
  createdAt: iso(NOW - 2 * HOUR),
  questions: [
    {
      id: "q-log-location",
      prompt: "Which staging run or Slack thread had the failing QA submission log you mentioned?",
      helpText: "Paste a link, run ID, or rough timestamp so I can pull the exact trace from Honeycomb.",
      selectionMode: "single",
      required: true,
      allowOther: true,
      options: [
        {
          id: "opt-free-context",
          label: "Add context for the agent…",
          freeText: true,
        },
      ],
    },
  ],
  questionSet: {
    schema: "paperclip.question_set.v1",
    title: "Find the QA task submission log",
    submitLabel: "Submit answers",
    questions: [
      {
        id: "q-log-location",
        header: "Context needed",
        prompt: "Which staging run or Slack thread had the failing QA submission log you mentioned?",
        helpText: "Paste a link, run ID, or rough timestamp so I can pull the exact trace from Honeycomb.",
        required: true,
        answerMode: "text",
      },
    ],
  },
});

const GITHUB_ACCESS_INTERACTION = makeConfirmationInteraction({
  id: "intx-github-access",
  issueId: "issue-26230",
  agentId: "agent-gardener",
  title: "Approve GitHub tool access for nightly PR gardening",
  prompt: "Grant Test Gardener (GLM) GitHub access for paperclipai/paperclip?",
  detailsMarkdown: [
    "**Read tools** — Allowed automatically:",
    "- `get_pull_request`, `list_check_runs`, `get_review_comments`",
    "",
    "**Write tools** — Ask first every time:",
    "- `create_issue_comment`, `update_pull_request_branch`",
  ].join("\n"),
  acceptLabel: "Grant access",
  rejectLabel: "Deny",
  createdAt: iso(NOW - 3 * HOUR),
});

const CACHE_PR_INTERACTION = makeConfirmationInteraction({
  id: "intx-pr-27514",
  issueId: "issue-27514",
  agentId: "agent-claude",
  title: "Merge PR #27514: reduce persisted query cache hydration overhead",
  prompt: "Merge PR #27514: reduce persisted query cache hydration overhead",
  detailsMarkdown: [
    "- Cold open on `/PAP/decisions` improved by **140ms** on staging.",
    "- Vitest unit suite + Playwright smoke checks green.",
    "- Greptile **5/5**, zero unresolved comments.",
  ].join("\n"),
  acceptLabel: "Confirm",
  rejectLabel: "Request changes",
  createdAt: iso(NOW - 12 * HOUR),
  target: {
    type: "custom",
    key: "pr-27514",
    label: "paperclipai/paperclip#27514",
    href: "https://github.com/paperclipai/paperclip/pull/27514",
  },
});

const RICH_ITEMS: AttentionItem[] = [
  makeItem(
    "dec-1",
    "issue_thread_interaction",
    "high",
    "Review and merge PR #26155",
    "Confirm or request changes before Plain Support merges the webhook idempotency fix.",
    {
      originAgentName: "Plain Support",
      activityAt: iso(NOW - 8 * MINUTE),
      project: { id: "proj-support", name: "Support", urlKey: "support", color: "#0ea5e9", icon: "message-square" },
      relatedIssue: {
        kind: "issue",
        id: "issue-26155",
        companyId,
        title: "Deduplicate Plain webhook retries",
        identifier: "PAP-26155",
        status: "in_review",
        href: "/PAP/issues/PAP-26155",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: PR_MERGE_INTERACTION.id,
        companyId,
        title: "Review and merge PR #26155",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-26155#intx-pr-26155",
        metadata: { kind: "request_confirmation", issueId: "issue-26155" },
      },
      interaction: PR_MERGE_INTERACTION,
    },
  ),
  makeItem(
    "dec-2",
    "issue_thread_interaction",
    "high",
    "Unblock interactive ElevenLabs live test",
    "Choose how staging should execute the ElevenLabs voice test.",
    {
      originAgentName: "Antigravity",
      activityAt: iso(NOW - 24 * MINUTE),
      project: { id: "proj-evals", name: "Evals", urlKey: "evals", color: "#7c3aed", icon: "sparkles" },
      relatedIssue: {
        kind: "issue",
        id: "issue-26204",
        companyId,
        title: "Unblock interactive ElevenLabs live test",
        identifier: "PAP-26204",
        status: "in_progress",
        href: "/PAP/issues/PAP-26204",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: ELEVENLABS_QUESTIONS_INTERACTION.id,
        companyId,
        title: "Unblock interactive ElevenLabs live test",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-26204#intx-elevenlabs",
        metadata: { kind: "ask_user_questions", issueId: "issue-26204" },
      },
      decisionVerbs: [{ id: "respond", label: "Send choice", description: null }],
      interaction: ELEVENLABS_QUESTIONS_INTERACTION,
    },
  ),
  makeItem(
    "dec-3",
    "issue_thread_interaction",
    "medium",
    "Approve experimental Pinned agent grid prototype for merge",
    "Prototype is ready behind the experimental flag.",
    {
      originAgentName: "Mayer",
      activityAt: iso(NOW - 52 * MINUTE),
      project: { id: "proj-design", name: "Design", urlKey: "design", color: "#ec4899", icon: "palette" },
      relatedIssue: {
        kind: "issue",
        id: "issue-26188",
        companyId,
        title: "Pinned agent grid prototype",
        identifier: "PAP-26188",
        status: "in_review",
        href: "/PAP/issues/PAP-26188",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: PROTOTYPE_CONFIRM_INTERACTION.id,
        companyId,
        title: "Approve experimental Pinned agent grid prototype for merge",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-26188#intx-pinned-grid",
        metadata: { kind: "request_confirmation", issueId: "issue-26188" },
      },
      interaction: PROTOTYPE_CONFIRM_INTERACTION,
    },
  ),
  makeItem(
    "dec-4",
    "issue_thread_interaction",
    "medium",
    "Find the QA task submission log",
    "Codie needs the run ID or link for the failing QA submission log.",
    {
      originAgentName: "Codie",
      activityAt: iso(NOW - 2 * HOUR),
      project: { id: "proj-evals", name: "Evals", urlKey: "evals", color: "#7c3aed", icon: "sparkles" },
      relatedIssue: {
        kind: "issue",
        id: "issue-26219",
        companyId,
        title: "Find the QA task submission log",
        identifier: "PAP-26219",
        status: "in_progress",
        href: "/PAP/issues/PAP-26219",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: QA_LOG_FREEFORM_INTERACTION.id,
        companyId,
        title: "Find the QA task submission log",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-26219#intx-qa-log",
        metadata: { kind: "ask_user_questions", issueId: "issue-26219" },
      },
      decisionVerbs: [{ id: "respond", label: "Submit answers", description: null }],
      interaction: QA_LOG_FREEFORM_INTERACTION,
    },
  ),
  makeItem(
    "dec-5",
    "review",
    "medium",
    "Polish 3-column decision inbox layout",
    "Review stalled with no active reviewer or continuation.",
    {
      originAgentName: "Mayer",
      activityAt: iso(NOW - 3 * HOUR),
      project: { id: "proj-design", name: "Design", urlKey: "design", color: "#ec4899", icon: "palette" },
      subject: {
        kind: "issue",
        id: "issue-26225",
        companyId,
        title: "Polish 3-column decision inbox layout",
        identifier: "PAP-26225",
        status: "in_review",
        href: "/PAP/issues/PAP-26225",
        metadata: { reviewAttentionState: "stalled" },
      },
      relatedIssue: {
        kind: "issue",
        id: "issue-26225",
        companyId,
        title: "Polish 3-column decision inbox layout",
        identifier: "PAP-26225",
        status: "in_review",
        href: "/PAP/issues/PAP-26225",
        metadata: {},
      },
    },
  ),
  makeItem(
    "dec-6",
    "issue_thread_interaction",
    "medium",
    "Approve GitHub tool access for nightly PR gardening",
    "Read tools allowed automatically; write tools ask first.",
    {
      originAgentName: "Test Gardener (GLM)",
      activityAt: iso(NOW - 4 * HOUR),
      project: { id: "proj-infra", name: "CloudOps", urlKey: "cloudops", color: "#0f766e", icon: "server" },
      relatedIssue: {
        kind: "issue",
        id: "issue-26230",
        companyId,
        title: "Nightly PR gardening tool permissions",
        identifier: "PAP-26230",
        status: "in_review",
        href: "/PAP/issues/PAP-26230",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: GITHUB_ACCESS_INTERACTION.id,
        companyId,
        title: "Approve GitHub tool access for nightly PR gardening",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-26230#intx-github-access",
        metadata: { kind: "request_confirmation", issueId: "issue-26230" },
      },
      interaction: GITHUB_ACCESS_INTERACTION,
    },
  ),
  makeItem(
    "dec-7",
    "failed_run",
    "critical",
    "Neon migration dry-run timed out on lock acquisition",
    "Blocked behind long-running analytics query on staging clone.",
    {
      originAgentName: "CloudOps",
      activityAt: iso(NOW - 6 * HOUR),
      project: { id: "proj-infra", name: "CloudOps", urlKey: "cloudops", color: "#0f766e", icon: "server" },
      decisionVerbs: [
        { id: "retry", label: "Retry", description: null },
        { id: "inspect", label: "Open run", description: null },
      ],
      detail: {
        kind: "failed_run",
        agentName: "CloudOps",
        failureReasonExcerpt: "PostgreSQL lock_timeout (55P03) waiting on attention_dismissals",
        images: [],
      },
      relatedIssue: {
        kind: "issue",
        id: "issue-26235",
        companyId,
        title: "Index attention feed dismissal lookups",
        identifier: "PAP-26235",
        status: "blocked",
        href: "/PAP/issues/PAP-26235",
        metadata: {},
      },
    },
  ),
  makeItem(
    "dec-8",
    "blocker_attention",
    "high",
    "Staging E2E suite blocked on auth fixture reset",
    "Waiting for staging seed credentials to rotate before rerunning.",
    {
      originAgentName: "Codie",
      activityAt: iso(NOW - 8 * HOUR),
      inlineResolvable: false,
      project: { id: "proj-evals", name: "Evals", urlKey: "evals", color: "#7c3aed", icon: "sparkles" },
      subject: {
        kind: "issue",
        id: "issue-26240",
        companyId,
        title: "Staging E2E suite blocked on auth fixture reset",
        identifier: "PAP-26240",
        status: "blocked",
        href: "/PAP/issues/PAP-26240",
        metadata: {},
      },
      relatedIssue: {
        kind: "issue",
        id: "issue-26240",
        companyId,
        title: "Staging E2E suite blocked on auth fixture reset",
        identifier: "PAP-26240",
        status: "blocked",
        href: "/PAP/issues/PAP-26240",
        metadata: {},
      },
    },
  ),
  makeItem(
    "dec-9",
    "budget_alert",
    "high",
    "Research team reached 92% of monthly token budget",
    "Projected to hit hard stop in 18 hours if overnight eval runs continue.",
    {
      originAgentName: "Chief of Staff",
      activityAt: iso(NOW - 10 * HOUR),
      relatedIssue: null,
      project: { id: "proj-research", name: "Research", urlKey: "research", color: "#f59e0b", icon: "flask" },
      detail: {
        kind: "budget",
        observedPercent: 92,
        amountObserved: 460,
        amountLimit: 500,
        images: [],
      },
      subject: {
        kind: "budget_incident",
        id: "budget-26245",
        companyId,
        title: "Research team reached 92% of monthly token budget",
        identifier: null,
        status: "open",
        href: "/PAP/costs",
        metadata: { thresholdType: "soft", amountObserved: 46_000, amountLimit: 50_000 },
      },
    },
  ),
  makeItem(
    "dec-10",
    "issue_thread_interaction",
    "medium",
    "Merge PR #27514: reduce persisted query cache hydration overhead",
    "Cold open improved by 140ms on staging; Greptile 5/5.",
    {
      originAgentName: "ClaudeCoder",
      activityAt: iso(NOW - 12 * HOUR),
      project: { id: "proj-inbox", name: "Decisions", urlKey: "decisions", color: "#7c3aed", icon: "layers" },
      relatedIssue: {
        kind: "issue",
        id: "issue-27514",
        companyId,
        title: "Speed up Decisions cold open",
        identifier: "PAP-27514",
        status: "in_review",
        href: "/PAP/issues/PAP-27514",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: CACHE_PR_INTERACTION.id,
        companyId,
        title: "Merge PR #27514: reduce persisted query cache hydration overhead",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-27514#intx-pr-27514",
        metadata: { kind: "request_confirmation", issueId: "issue-27514" },
      },
      interaction: CACHE_PR_INTERACTION,
    },
  ),
  // Stale item included in the feed to verify the bottom STALE row is omitted in 3-column mode.
  makeItem(
    "stale-1",
    "review",
    "low",
    "Legacy onboarding copy review from 45 days ago",
    "No activity for 45 days.",
    {
      stale: { reason: "aged" },
      activityAt: iso(NOW - 45 * DAY),
      createdAt: iso(NOW - 45 * DAY),
    },
  ),
];

const WAITING_ITEMS: AttentionItem[] = [
  makeItem(
    "wait-1",
    "issue_thread_interaction",
    "medium",
    "Approve GitHub tool access for nightly PR gardening",
    "Snoozed until tomorrow morning.",
    {
      originAgentName: "Test Gardener (GLM)",
      activityAt: iso(NOW - 4 * HOUR),
      dismissal: {
        kind: "snooze",
        dismissedAt: iso(NOW - 1 * HOUR),
        snoozedUntil: iso(NOW + 14 * HOUR),
        isActive: true,
      },
      snoozedUntil: iso(NOW + 14 * HOUR),
      subject: {
        kind: "interaction",
        id: GITHUB_ACCESS_INTERACTION.id,
        companyId,
        title: "Approve GitHub tool access for nightly PR gardening",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-26230#intx-github-access",
        metadata: { kind: "request_confirmation", issueId: "issue-26230" },
      },
      interaction: GITHUB_ACCESS_INTERACTION,
    },
  ),
];

const ARCHIVED_ITEMS: AttentionItem[] = [
  makeItem(
    "arch-1",
    "issue_thread_interaction",
    "medium",
    "Merge PR #27480: 3-column decision inbox pilot",
    "Archived after staging rollout completed.",
    {
      originAgentName: "ClaudeCoder",
      activityAt: iso(NOW - 2 * DAY),
      dismissal: {
        kind: "dismiss",
        dismissedAt: iso(NOW - 1 * DAY),
        snoozedUntil: null,
        isActive: true,
      },
      archivedAt: iso(NOW - 1 * DAY),
      relatedIssue: {
        kind: "issue",
        id: "issue-27480",
        companyId,
        title: "3-column decision inbox pilot",
        identifier: "PAP-27480",
        status: "done",
        href: "/PAP/issues/PAP-27480",
        metadata: {},
      },
      subject: {
        kind: "interaction",
        id: CACHE_PR_INTERACTION.id,
        companyId,
        title: "Merge PR #27480: 3-column decision inbox pilot",
        identifier: null,
        status: "pending",
        href: "/PAP/issues/PAP-27480",
        metadata: { kind: "request_confirmation", issueId: "issue-27480" },
      },
      interaction: CACHE_PR_INTERACTION,
    },
  ),
  makeItem(
    "arch-2",
    "review",
    "low",
    "Verify Slack connector onboarding fallback copy",
    "Archived after copy sign-off.",
    {
      originAgentName: "Mayer",
      activityAt: iso(NOW - 3 * DAY),
      dismissal: {
        kind: "dismiss",
        dismissedAt: iso(NOW - 2 * DAY),
        snoozedUntil: null,
        isActive: true,
      },
      archivedAt: iso(NOW - 2 * DAY),
      relatedIssue: {
        kind: "issue",
        id: "issue-2434",
        companyId,
        title: "Slack setup non-admin fallback",
        identifier: "PAP-2434",
        status: "done",
        href: "/PAP/issues/PAP-2434",
        metadata: {},
      },
    },
  ),
];

const HISTORY_ITEMS: DecisionHistoryItem[] = [
  {
    id: "issue_thread_interaction:hist-1",
    sourceKind: "issue_thread_interaction",
    sourceId: "hist-1",
    issueId: "issue-27480",
    issueIdentifier: "PAP-27480",
    issueTitle: "Enable 3-column decision inbox on staging",
    agentId: "agent-cloudops",
    agentName: "CloudOps",
    projectId: "proj-infra",
    projectName: "CloudOps",
    title: "Approve env_config update for paperclip.staging.paperclip.app",
    outcome: "accepted",
    label: "Approved",
    resolvedAt: iso(NOW - 2 * HOUR),
    resolvedByUserId: STORYBOOK_USER_ID,
    resolvedByAgentId: null,
    href: "/PAP/issues/PAP-27480",
    target: null,
  },
  {
    id: "issue_thread_interaction:hist-2",
    sourceKind: "issue_thread_interaction",
    sourceId: "hist-2",
    issueId: "issue-26142",
    issueIdentifier: "PAP-26142",
    issueTitle: "Fix Plain webhook retry deduplication",
    agentId: "agent-plain",
    agentName: "Plain Support",
    projectId: "proj-support",
    projectName: "Support",
    title: "Choose idempotency key strategy for Plain webhooks",
    outcome: "answered",
    label: "Answered",
    resolvedAt: iso(NOW - 6 * HOUR),
    resolvedByUserId: STORYBOOK_USER_ID,
    resolvedByAgentId: null,
    href: "/PAP/issues/PAP-26142",
    target: null,
  },
  {
    id: "approval:hist-3",
    sourceKind: "approval",
    sourceId: "hist-3",
    issueId: "issue-26110",
    issueIdentifier: "PAP-26110",
    issueTitle: "Pinned agent grid visual direction",
    agentId: "agent-mayer",
    agentName: "Mayer",
    projectId: "proj-design",
    projectName: "Design",
    title: "Request changes on prototype spacing before merge",
    outcome: "rejected",
    label: "Changes requested",
    resolvedAt: iso(NOW - 1 * DAY),
    resolvedByUserId: STORYBOOK_USER_ID,
    resolvedByAgentId: null,
    href: "/PAP/issues/PAP-26110",
    target: null,
  },
];

function buildFeed(items: AttentionItem[], waitingCount = WAITING_ITEMS.length): AttentionFeed {
  return {
    items,
    receipts: [],
    counts: { total: items.length, critical: 1, high: 4, medium: 5, low: 1 },
    viewCounts: {
      mine: items.length,
      unassigned: 0,
      company: 0,
      archived: ARCHIVED_ITEMS.length,
      all: items.length,
    },
    waitingCount,
    hasMore: false,
    nextCursor: null,
  } as unknown as AttentionFeed;
}

function buildFixtureRoutes(items: AttentionItem[]) {
  const data = buildFeed(items);
  const waitingData = buildFeed(WAITING_ITEMS);
  const archivedData = buildFeed(ARCHIVED_ITEMS);
  return [
    {
      path: "/api/workspace-preferences/me",
      read: () => ({
        userId: STORYBOOK_USER_ID,
        coordinatorWorkspaceEnabled: true,
        updatedAt: null,
      }),
    },
    {
      path: `/api/companies/${companyId}/sidebar-preferences/me/pins`,
      read: () => ({ items: [] }),
    },
    {
      path: "/api/instance/settings/experimental",
      read: () => ({
        enableThreeColumnDecisionInbox: true,
        canUseThreeColumnDecisionInbox: true,
        enableDottasRightTask: true,
      }),
    },
    {
      path: `/api/companies/${companyId}/access/user-directory`,
      read: () => ({
        users: [
          {
            principalId: STORYBOOK_USER_ID,
            status: "active",
            user: { name: "Dotta" },
          },
        ],
      }),
    },
    {
      path: `/api/companies/${companyId}/attention/history`,
      read: () => ({ items: HISTORY_ITEMS, nextCursor: null }),
    },
    {
      path: `/api/companies/${companyId}/attention/run-history`,
      read: () => [],
    },
    {
      path: `/api/companies/${companyId}/attention`,
      read: ({ url }: { url: URL }) => {
        const viewParam = url.searchParams.get("view");
        if (viewParam === "waiting") return waitingData;
        if (viewParam === "archived" || url.searchParams.get("archived") === "true") return archivedData;
        return data;
      },
    },
  ];
}

function PrimeInboxFixtures({
  items,
  children,
}: {
  items: AttentionItem[];
  children: ReactNode;
}) {
  const qc = useQueryClient();
  useLayoutEffect(() => {
    const handle = installFixtureApi(buildFixtureRoutes(items));
    return () => handle.cleanup();
  }, [items]);
  useMemo(() => {
    const data = buildFeed(items);
    const waitingData = buildFeed(WAITING_ITEMS);
    const archivedData = buildFeed(ARCHIVED_ITEMS);
    qc.setQueryData(queryKeys.agents.list(companyId), AGENTS);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "mine"), data);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "all"), data);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "waiting"), waitingData);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "archived"), archivedData);
    qc.setQueryData([...queryKeys.attention(companyId), STORYBOOK_USER_ID, "run-history"], {
      pages: [[]],
      pageParams: [undefined],
    });
    qc.setQueryData(queryKeys.attention(companyId), data);
    qc.setQueryData(queryKeys.instance.experimentalSettings, {
      enableThreeColumnDecisionInbox: true,
      canUseThreeColumnDecisionInbox: true,
      enableDottasRightTask: true,
    });
  }, [qc, items]);
  return <>{children}</>;
}

function makeBeforeEach(items: AttentionItem[]) {
  return () => installFixtureApi(buildFixtureRoutes(items)).cleanup;
}

function ThreeColumnInboxShell({ items }: { items: AttentionItem[] }) {
  return (
    <PrimeInboxFixtures items={items}>
      <PluginLauncherProvider>
        <Routes>
          <Route path="/:companyPrefix" element={<Layout />}>
            <Route path="decisions" element={<CoordinatorNeedsYou threeColumn />} />
          </Route>
        </Routes>
      </PluginLauncherProvider>
    </PrimeInboxFixtures>
  );
}

const meta: Meta<typeof ThreeColumnInboxShell> = {
  id: "pages-three-column-decision-inbox",
  title: "Tasks and conversations/Inbox, decisions, and search/Pages/Three-column decision inbox",
  component: ThreeColumnInboxShell,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/decisions"],
    paperclip: {
      capabilities: ["inbox-search/decisions"],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Full-shell 3-column decision inbox (Gmail-style vertical split): folder dropdown, single-row toolbar with paginator, draggable list column width, foldable Gmail-style grouping, and realistic staging decision types.",
    },
  },
};
export default meta;

type Story = StoryObj<typeof ThreeColumnInboxShell>;

/** Full desktop 3-column inbox with realistic staging decision types (PR merge confirm, multi-choice question, prototype confirm, freeform question, stalled review, tool access, failed run, blocked task, budget alert). */
export const Default: Story = {
  args: { items: RICH_ITEMS },
  beforeEach: makeBeforeEach(RICH_ITEMS),
};

/** Short list (2 items) verifying both left and right columns still stretch all the way to the bottom. */
export const FewItems: Story = {
  args: { items: RICH_ITEMS.slice(0, 2) },
  beforeEach: makeBeforeEach(RICH_ITEMS.slice(0, 2)),
};

/** Grouped by agent with Gmail-style collapsible group headers. */
export const GroupedByAgent: Story = {
  args: { items: RICH_ITEMS },
  beforeEach: () => {
    window.localStorage.setItem("paperclip:decision-inbox:group-by:v1", "agent");
    const cleanup = makeBeforeEach(RICH_ITEMS)();
    return () => {
      window.localStorage.removeItem("paperclip:decision-inbox:group-by:v1");
      cleanup();
    };
  },
};

/** Mobile viewport: list-to-detail navigation with back button. */
export const Mobile: Story = {
  args: { items: RICH_ITEMS },
  globals: { viewport: { value: "mobile", isRotated: false } },
  parameters: { waitForViewport: true },
  beforeEach: makeBeforeEach(RICH_ITEMS),
};
