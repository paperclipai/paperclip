import type {
  RecommendRoutineTemplateInteraction,
  RoutineTemplateDetail,
} from "@paperclipai/shared";
import type {
  InstalledCompanyRoutine,
  RoutineTemplateAgentOption,
  RoutineTemplateProjectOption,
} from "./types";

const DEFAULT_POLICIES = {
  priority: "medium",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  activityGatePolicy: "always",
} as const;

const RESOLVER_POLICY_FIELDS = {
  resolverPolicy: "human_only",
  requestedResolverPolicy: "human_only",
  effectiveResolverPolicy: "human_only",
  resolverPolicyProvenance: "inherited",
  effectiveResolverPolicySource: "requested",
  legacyResolverPolicyAliases: {
    requested: "board_only",
    effective: "board_only",
  },
} as const;

export const TEMPLATE_AGENTS: RoutineTemplateAgentOption[] = [
  { id: "00000000-0000-4000-8000-000000000001", name: "Codie", role: "engineer", title: "Senior Product Engineer" },
  { id: "00000000-0000-4000-8000-000000000002", name: "Mayer", role: "general", title: "Chief of Staff" },
  { id: "00000000-0000-4000-8000-000000000003", name: "Bug Bot", role: "qa", title: "Reliability Engineer" },
  { id: "00000000-0000-4000-8000-000000000004", name: "Lori", role: "support", title: "Customer Success" },
  { id: "00000000-0000-4000-8000-000000000005", name: "Community Manager", role: "community", title: "Community & Advocacy" },
];

export const TEMPLATE_PROJECTS: RoutineTemplateProjectOption[] = [
  { id: "10000000-0000-4000-8000-000000000001", name: "Paperclip Core" },
  { id: "10000000-0000-4000-8000-000000000002", name: "This Paperclip Instance" },
  { id: "10000000-0000-4000-8000-000000000003", name: "Paperclip Cloud" },
];

export function getAgentById(id: string): RoutineTemplateAgentOption {
  return TEMPLATE_AGENTS.find((a) => a.id === id) ?? TEMPLATE_AGENTS[0]!;
}

const OPEN_LOOPS_INSTRUCTIONS = `Scan my work across Paperclip each morning, surface only the open loops that actually matter in strict priority order, and send a terse briefing with clickable links and 2–4 concrete recommendations.

## 1. Gather & filter (read-only)
1. **My inbox:** Pull active tasks I participated in and have not archived.
2. **Pending approvals:** Keep only \`pending\` or \`revision_requested\`.
3. **Active tasks needing me:** Blocked tasks waiting on a human, deliverables ready for sign-off, or failed runs where automatic recovery stopped.
4. **Active routines:** Keep only routines whose latest run failed and needs attention.

## 2. Aggressive noise filtering
Drop all of the following without mentioning them:
- Test/soak traffic and archived projects.
- Healthy routines and agents already making progress without me.
- Low-priority backlog or already-resolved threads.

## 3. Output format (under 45 seconds to read)
- **Prioritized list (max 8 items):** One clickable line per item stating what is waiting and what it needs in ≤ 12 words.
- **Recommendations (2–4 bullets):** What to hit first, what to defer, and 1–2 items you can execute immediately if I reply "go".
- Never mutate tasks, approve cards, or send external messages during this routine.`;

const PR_FOLLOWUP_INSTRUCTIONS = `Each hour, move open pull requests authored on GitHub by \`{{github_author}}\` forward across accessible company repositories.

## Scope & safety rules
- Verify GitHub pull request metadata confirms the author login is exactly \`{{github_author}}\`.
- Skip any PR with a different or unverified author — never comment, push, rerun checks, or merge skipped PRs.
- Preserve repository branch protection and connection policies.

## Hourly pass
1. List open PRs by \`{{github_author}}\` across linked repositories.
2. For PRs with **failing CI or merge conflicts**: diagnose the failure, push a minimal fix with a regression check, and re-verify.
3. For PRs with **actionable review comments**: address concrete findings and reply concisely with the commit SHA.
4. For PRs that are **green and approved**: execute merge policy (\`{{merge_mode}}\`) and close out the linked Paperclip task.
5. Report only meaningful state changes in chat — stay silent when nothing needed attention.`;

const STAGING_QA_INSTRUCTIONS = `Each morning before the team comes online, verify core user journeys on \`{{staging_url}}\`.

## Pass checklist
1. Inspect the latest staging deploy SHA and smoke test run.
2. If all checks pass, record a quiet confirmation and finish without pinging chat.
3. If any journey fails, isolate the root cause, write a red-green regression test locally, open a targeted fix PR, and notify me in chat with the link.`;

const SENTRY_INSTRUCTIONS = `Every 6 hours, inspect new or regressing unresolved Sentry issues in \`{{sentry_project}}\`.

## Triage rules
1. Ignore transient network blips with fewer than 5 events or a single affected user unless fatal.
2. For real regressions, trace the stack frame against the deployed commit in GitHub.
3. Open a linked Paperclip task with a minimal reproduction test and root-cause summary; for clear, low-risk bugs, open a draft fix PR.`;

const SUPPORT_INSTRUCTIONS = `Each weekday morning, review open Plain support threads awaiting triage or human sign-off.

## Rules
- Surface only high-priority, design-partner, billing/privacy, or security-sensitive threads.
- Draft a concise internal note for each surviving thread; never auto-send external customer replies.
- Send a single grouped summary to chat with direct links.`;

const DISCORD_INSTRUCTIONS = `Each morning, read the last 24 hours of activity across monitored Discord channels.

## Highlight only
- Confirmed bug reports or regressions with reproduction details.
- Repeated feature requests or onboarding friction points.
- Unanswered technical questions from active community members.

Deliver a tight bulleted briefing with message permalinks.`;

const DOCS_DRIFT_INSTRUCTIONS = `Every Monday morning, compare README and product docs against PRs merged in the past 7 days.

## Rules
- Only flag concrete command, behavior, or configuration drift — never rewrite prose for style.
- If drift is found, open a small, clean PR with the exact corrections and reference the merged PRs.`;

export const ROUTINE_TEMPLATES: RoutineTemplateDetail[] = [
  {
    key: "paperclipai/routines/morning-open-loops",
    slug: "morning-open-loops",
    name: "Morning open-loops briefing",
    tagline:
      "Scans your inbox, pending approvals, blocked work, and failed routines into a 45-second morning briefing.",
    category: "management",
    featured: true,
    icon: "sunrise",
    tags: ["briefing", "inbox", "chief-of-staff"],
    recommendedRole: "general",
    defaultSchedule: { frequency: "weekdays", hour: 7, minute: 30 },
    defaultCadenceLabel: "Weekdays at 7:30 AM",
    estimatedReadMinutes: 1,
    requiredConnections: [],
    optionalConnections: ["slack"],
    recommendedSkills: [],
    setupFieldsCount: 0,
    alreadyInstalled: true,
    installedRoutines: [
      {
        id: "routine-open-loops",
        title: "Daily morning open-loops briefing",
        status: "active",
      },
    ],
    connections: [],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[1]!.id,
      name: TEMPLATE_AGENTS[1]!.name,
      title: TEMPLATE_AGENTS[1]!.title,
      reason: "Matches Chief of Staff role",
    },
    hasSampleOutput: true,
    contentHash: "fixture-morning-open-loops",
    instructions: OPEN_LOOPS_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/morning-open-loops\nname: Morning open-loops briefing\ncategory: chief-of-staff\n---\n\n${OPEN_LOOPS_INSTRUCTIONS}`,
    sampleOutput: `**Morning open loops (07:30 CT)** · [Open Mine inbox](#)

1. **[ACME-42 — Stripe webhook idempotency fix](#)** — Ready to merge; all CI checks green, awaiting your sign-off.
2. **[Approval — Slack channel invite for #design-review](#)** — Pending your approval since yesterday evening.
3. **[Routine: Daily Discord briefing](#)** — Latest run failed on expired token; needs reconnect.
4. **[ACME-39 — Pricing copy review](#)** — Waiting on your call between Option A and Option B.

**Recommendations**
- Merge **ACME-42** and pick Option A on **ACME-39** first (~2 min).
- Reply **"go"** and I will draft the follow-up changelog note once ACME-42 lands.`,
    setupFields: [],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
  {
    key: "paperclipai/routines/hourly-pr-followup",
    slug: "hourly-pr-followup",
    name: "Hourly PR follow-up",
    tagline:
      "Keeps your open GitHub PRs moving — fixes failing CI, addresses review feedback, and merges when green.",
    category: "coding",
    featured: true,
    icon: "git-pull-request",
    tags: ["github", "pr", "ci"],
    recommendedRole: "engineer",
    defaultSchedule: { frequency: "hourly", minute: 0 },
    defaultCadenceLabel: "Every hour",
    estimatedReadMinutes: 1,
    requiredConnections: ["github"],
    optionalConnections: ["slack"],
    recommendedSkills: ["paperclipai/paperclip/pr-gardening"],
    setupFieldsCount: 2,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "github",
        required: true,
        status: "connected",
        accountLabel: "cryppadotta",
        connectionId: "conn-github-1",
      },
    ],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[0]!.id,
      name: TEMPLATE_AGENTS[0]!.name,
      title: TEMPLATE_AGENTS[0]!.title,
      reason: "Matches engineering role",
    },
    hasSampleOutput: true,
    contentHash: "fixture-hourly-pr-followup",
    instructions: PR_FOLLOWUP_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/hourly-pr-followup\nname: Hourly PR follow-up\ncategory: engineering\n---\n\n${PR_FOLLOWUP_INSTRUCTIONS}`,
    sampleOutput: `**PR follow-up · 2:00 PM CT**
- **#4182 (Routine template cards):** Fixed flaky Vitest timing assertion, CI turned green, merged to \`master\`.
- **#4185 (Sidebar pin reorder):** Addressed 2 review comments; CI running (~4 min left).
- **2 other PRs** are already green and waiting on external review — no action needed.`,
    setupFields: [
      {
        key: "github_author",
        label: "GitHub username",
        type: "text",
        placeholder: "e.g. cryppadotta",
        hint: "Only pull requests authored by this GitHub handle will be touched.",
        default: "cryppadotta",
        autoFillValue: "cryppadotta",
        required: true,
      },
      {
        key: "merge_mode",
        label: "When checks & review pass",
        type: "select",
        default: "auto_merge",
        options: [
          { value: "auto_merge", label: "Merge automatically when green" },
          { value: "ask_first", label: "Notify me in chat before merging" },
        ],
      },
    ],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
  {
    key: "paperclipai/routines/daily-staging-qa-smoke",
    slug: "daily-staging-qa-smoke",
    name: "Daily staging QA smoke",
    tagline:
      "Checks staging health each morning, traces failing journeys, and opens a targeted fix PR.",
    category: "engineering",
    icon: "flask-conical",
    tags: ["qa", "staging", "smoke"],
    recommendedRole: "engineer",
    defaultSchedule: { frequency: "daily", hour: 6, minute: 30 },
    defaultCadenceLabel: "Every day at 6:30 AM",
    estimatedReadMinutes: 1,
    requiredConnections: ["github"],
    optionalConnections: [],
    recommendedSkills: ["paperclipai/paperclip/verify-paperclip"],
    setupFieldsCount: 1,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "github",
        required: true,
        status: "connected",
        accountLabel: "cryppadotta",
        connectionId: "conn-github-1",
      },
    ],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[0]!.id,
      name: TEMPLATE_AGENTS[0]!.name,
      title: TEMPLATE_AGENTS[0]!.title,
      reason: "Matches engineering role",
    },
    hasSampleOutput: false,
    contentHash: "fixture-daily-staging-qa-smoke",
    instructions: STAGING_QA_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/daily-staging-qa-smoke\nname: Daily staging QA smoke\ncategory: engineering\n---\n\n${STAGING_QA_INSTRUCTIONS}`,
    sampleOutput: null,
    setupFields: [
      {
        key: "staging_url",
        label: "Staging URL",
        type: "text",
        placeholder: "https://staging.example.com",
        default: "https://staging.paperclip.app",
        required: true,
      },
    ],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
  {
    key: "paperclipai/routines/sentry-triage-repair",
    slug: "sentry-triage-repair",
    name: "Sentry triage and repair",
    tagline:
      "Groups new Sentry error spikes, filters noise, traces root causes in code, and drafts fixes.",
    category: "quality-ops",
    icon: "bug",
    tags: ["sentry", "errors", "ops"],
    recommendedRole: "qa",
    defaultSchedule: { frequency: "hourly", intervalHours: 6, minute: 0 },
    defaultCadenceLabel: "Every 6 hours",
    estimatedReadMinutes: 1,
    requiredConnections: ["sentry", "github"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 1,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "sentry",
        required: true,
        status: "missing",
        accountLabel: null,
        connectionId: null,
      },
      {
        service: "github",
        required: true,
        status: "connected",
        accountLabel: "cryppadotta",
        connectionId: "conn-github-1",
      },
    ],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[2]!.id,
      name: TEMPLATE_AGENTS[2]!.name,
      title: TEMPLATE_AGENTS[2]!.title,
      reason: "Matches QA role",
    },
    hasSampleOutput: false,
    contentHash: "fixture-sentry-triage-repair",
    instructions: SENTRY_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/sentry-triage-repair\nname: Sentry triage and repair\ncategory: quality-ops\n---\n\n${SENTRY_INSTRUCTIONS}`,
    sampleOutput: null,
    setupFields: [
      {
        key: "sentry_project",
        label: "Sentry project slug",
        type: "text",
        placeholder: "e.g. paperclip-server",
        hint: "Limits triage to errors from this Sentry project.",
        required: true,
      },
    ],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
  {
    key: "paperclipai/routines/support-queue-rollup",
    slug: "support-queue-rollup",
    name: "Support queue priority rollup",
    tagline:
      "Surfaces urgent customer requests, security holds, and design-partner threads waiting on review.",
    category: "support",
    icon: "life-buoy",
    tags: ["support", "plain"],
    recommendedRole: "support",
    defaultSchedule: { frequency: "weekdays", hour: 9, minute: 0 },
    defaultCadenceLabel: "Weekdays at 9:00 AM",
    estimatedReadMinutes: 1,
    requiredConnections: ["plain"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 0,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "plain",
        required: true,
        status: "connected",
        accountLabel: "Paperclip Support",
        connectionId: "conn-plain-1",
      },
    ],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[3]!.id,
      name: TEMPLATE_AGENTS[3]!.name,
      title: TEMPLATE_AGENTS[3]!.title,
      reason: "Matches support role",
    },
    hasSampleOutput: false,
    contentHash: "fixture-support-queue-rollup",
    instructions: SUPPORT_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/support-queue-rollup\nname: Support queue priority rollup\ncategory: support\n---\n\n${SUPPORT_INSTRUCTIONS}`,
    sampleOutput: null,
    setupFields: [],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
  {
    key: "paperclipai/routines/daily-discord-briefing",
    slug: "daily-discord-briefing",
    name: "Daily Discord briefing",
    tagline:
      "Distills the past 24 hours of Discord discussions into key bug reports, feature asks, and unanswered questions.",
    category: "community",
    icon: "message-square",
    tags: ["discord", "community"],
    recommendedRole: "community",
    defaultSchedule: { frequency: "daily", hour: 6, minute: 0 },
    defaultCadenceLabel: "Every day at 6:00 AM",
    estimatedReadMinutes: 1,
    requiredConnections: ["discord"],
    optionalConnections: [],
    recommendedSkills: [],
    setupFieldsCount: 0,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "discord",
        required: true,
        status: "missing",
        accountLabel: null,
        connectionId: null,
      },
    ],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[4]!.id,
      name: TEMPLATE_AGENTS[4]!.name,
      title: TEMPLATE_AGENTS[4]!.title,
      reason: "Matches community role",
    },
    hasSampleOutput: false,
    contentHash: "fixture-daily-discord-briefing",
    instructions: DISCORD_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/daily-discord-briefing\nname: Daily Discord briefing\ncategory: community\n---\n\n${DISCORD_INSTRUCTIONS}`,
    sampleOutput: null,
    setupFields: [],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
  {
    key: "paperclipai/routines/weekly-docs-drift-audit",
    slug: "weekly-docs-drift-audit",
    name: "Weekly docs drift audit",
    tagline:
      "Audits README and product docs against the week's merged PRs and opens a minimal cleanup PR.",
    category: "engineering",
    icon: "file-text",
    tags: ["docs", "github"],
    recommendedRole: "engineer",
    defaultSchedule: { frequency: "weekly", dayOfWeek: "monday", hour: 9, minute: 0 },
    defaultCadenceLabel: "Every Monday at 9:00 AM",
    estimatedReadMinutes: 1,
    requiredConnections: ["github"],
    optionalConnections: [],
    recommendedSkills: ["paperclipai/paperclip/doc-maintenance"],
    setupFieldsCount: 0,
    alreadyInstalled: false,
    installedRoutines: [],
    connections: [
      {
        service: "github",
        required: true,
        status: "connected",
        accountLabel: "cryppadotta",
        connectionId: "conn-github-1",
      },
    ],
    suggestedAgent: {
      id: TEMPLATE_AGENTS[0]!.id,
      name: TEMPLATE_AGENTS[0]!.name,
      title: TEMPLATE_AGENTS[0]!.title,
      reason: "Matches engineering role",
    },
    hasSampleOutput: false,
    contentHash: "fixture-weekly-docs-drift-audit",
    instructions: DOCS_DRIFT_INSTRUCTIONS,
    rawMarkdown: `---\nkey: paperclipai/routines/weekly-docs-drift-audit\nname: Weekly docs drift audit\ncategory: engineering\n---\n\n${DOCS_DRIFT_INSTRUCTIONS}`,
    sampleOutput: null,
    setupFields: [],
    defaultPolicies: { ...DEFAULT_POLICIES },
  },
];

export const INITIAL_INSTALLED_ROUTINES: InstalledCompanyRoutine[] = [
  {
    id: "routine-open-loops",
    title: "Daily morning open-loops briefing",
    cadenceLabel: "Weekdays at 7:30 AM",
    agentId: TEMPLATE_AGENTS[1]!.id,
    projectName: TEMPLATE_PROJECTS[1]!.name,
    status: "active",
    lastRunLabel: "Today · 7:30 AM",
    templateKey: "paperclipai/routines/morning-open-loops",
  },
  {
    id: "routine-release-notes",
    title: "Weekly release changelog draft",
    cadenceLabel: "Fridays at 4:00 PM",
    agentId: TEMPLATE_AGENTS[0]!.id,
    projectName: TEMPLATE_PROJECTS[0]!.name,
    status: "active",
    lastRunLabel: "Fri · 4:00 PM",
    templateKey: null,
  },
];

export function getTemplateBySlug(slug: string): RoutineTemplateDetail {
  return ROUTINE_TEMPLATES.find((t) => t.slug === slug) ?? ROUTINE_TEMPLATES[0]!;
}

function buildOfferInteraction(args: {
  id: string;
  template: RoutineTemplateDetail;
  recommendingAgent: RoutineTemplateAgentOption;
  reason: string;
  projectId?: string | null;
  setupValues?: Record<string, string>;
  status?: RecommendRoutineTemplateInteraction["status"];
  result?: RecommendRoutineTemplateInteraction["result"];
}): RecommendRoutineTemplateInteraction {
  const project = args.projectId
    ? TEMPLATE_PROJECTS.find((p) => p.id === args.projectId) ?? null
    : null;
  return {
    id: args.id,
    companyId: "company-demo",
    issueId: "issue-demo",
    kind: "recommend_routine_template",
    status: args.status ?? "pending",
    continuationPolicy: "none",
    ...RESOLVER_POLICY_FIELDS,
    createdByAgentId: args.recommendingAgent.id,
    createdAt: "2026-04-20T14:00:00.000Z",
    updatedAt: "2026-04-20T14:00:00.000Z",
    payload: {
      version: 1,
      templateKey: args.template.key,
      templateSlug: args.template.slug,
      templateName: args.template.name,
      templateTagline: args.template.tagline,
      category: args.template.category,
      icon: args.template.icon,
      reason: args.reason,
      recommendedTitle: args.template.name,
      instructions: args.template.instructions,
      sampleOutput: args.template.sampleOutput,
      schedule: args.template.defaultSchedule,
      cadenceLabel: args.template.defaultCadenceLabel,
      timezone: "America/Chicago",
      assigneeAgentId: args.recommendingAgent.id,
      assigneeAgentName: args.recommendingAgent.name,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      requiredConnections: args.template.requiredConnections,
      optionalConnections: args.template.optionalConnections,
      recommendedSkills: args.template.recommendedSkills,
      setupFields: args.template.setupFields,
      setupValues: args.setupValues ?? {},
    },
    result: args.result ?? null,
  };
}

export const CODIE_PR_INTERACTION = buildOfferInteraction({
  id: "offer-codie-pr",
  template: getTemplateBySlug("hourly-pr-followup"),
  recommendingAgent: TEMPLATE_AGENTS[0]!,
  reason:
    "I found Paperclip's Hourly PR follow-up template and pre-filled it for your GitHub account (cryppadotta). Installing creates your own editable routine.",
  projectId: TEMPLATE_PROJECTS[0]!.id,
  setupValues: {
    github_author: "cryppadotta",
    merge_mode: "auto_merge",
  },
});

export const MAYER_OPEN_LOOPS_INTERACTION = buildOfferInteraction({
  id: "offer-mayer-open-loops",
  template: getTemplateBySlug("morning-open-loops"),
  recommendingAgent: TEMPLATE_AGENTS[1]!,
  reason:
    "You check your inbox, approvals, and blocked threads every morning. This template gives you a single 45-second prioritized briefing in chat — no external apps required.",
  projectId: TEMPLATE_PROJECTS[1]!.id,
});

export const SENTRY_MISSING_CONN_INTERACTION = buildOfferInteraction({
  id: "offer-bugbot-sentry",
  template: getTemplateBySlug("sentry-triage-repair"),
  recommendingAgent: TEMPLATE_AGENTS[2]!,
  reason:
    "This template triages new Sentry spikes every 6 hours and opens targeted fix PRs. Connect Sentry to run it live, or install it paused now and edit the prompt first.",
  projectId: TEMPLATE_PROJECTS[0]!.id,
  setupValues: {
    sentry_project: "paperclip-server",
  },
});

export const ALREADY_INSTALLED_INTERACTION = buildOfferInteraction({
  id: "offer-already-installed",
  template: getTemplateBySlug("morning-open-loops"),
  recommendingAgent: TEMPLATE_AGENTS[1]!,
  reason:
    "This is Paperclip's morning open-loops briefing template. You already have one active copy, or you can install a second copy for a different project or schedule.",
  projectId: TEMPLATE_PROJECTS[1]!.id,
});
