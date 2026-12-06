import type { Agent, AttentionItem, Issue } from "@paperclipai/shared";
import type { TaskChatMessageItem } from "@/components/task-chat/task-chat-model";
import { pendingAskUserQuestionsInteraction } from "@/fixtures/issueThreadInteractionFixtures";
import { formatAssigneeUserLabel } from "@/lib/assignees";
import { createIssue, storybookAgents, storybookAuthSession, storybookHiredAgent } from "../../fixtures/paperclipData";

const BASE_TIME = new Date("2026-10-27T15:30:00.000Z").getTime();
const minutesAgo = (minutes: number) => new Date(BASE_TIME - minutes * 60_000);
const isoMinutesAgo = (minutes: number) => minutesAgo(minutes).toISOString();

export const CHIEF_OF_STAFF_CONVERSATION_ID = "chief-of-staff-workspace-chat";
export const BLOCKED_SUBTASK_ID = "cos-task-507";
export const BLOCKED_DECISION_INTERACTION_ID = "cos-reconnect-policy-decision";

export const chiefOfStaffAgent: Agent = {
  ...storybookHiredAgent,
  id: "agent-chief-of-staff",
  name: "Chief of Staff",
  urlKey: "chief-of-staff",
  role: "ceo",
  title: "Chief of Staff",
  status: "active",
  capabilities: "Coordinates priorities across engineering, design, research, and QA, and escalates decisions that need human sign-off.",
  lastHeartbeatAt: minutesAgo(1),
  updatedAt: minutesAgo(1),
};

const engineerAgent: Agent = {
  ...storybookAgents[0]!,
  id: "agent-codex",
  name: "CodexCoder",
  role: "engineer",
  title: "Senior Product Engineer",
  status: "running",
};

const designerAgent: Agent = {
  ...storybookAgents[0]!,
  id: "agent-mina",
  name: "Mina Design",
  urlKey: "mina-design",
  role: "designer",
  title: "Staff Product Designer",
  icon: "sparkles",
  status: "active",
  capabilities: "Designs onboarding flows, interaction states, and copy systems.",
  lastHeartbeatAt: minutesAgo(8),
  updatedAt: minutesAgo(8),
};

const qaAgent: Agent = {
  ...storybookAgents[1]!,
  id: "agent-qa",
  name: "QAChecker",
  role: "qa",
  title: "QA Engineer",
  status: "idle",
};

const researcherAgent: Agent = {
  ...storybookAgents[2]!,
  id: "agent-atlas",
  name: "Atlas Research",
  urlKey: "atlas-research",
  role: "researcher",
  title: "Product Researcher",
  icon: "compass",
  status: "idle",
  capabilities: "Synthesizes cohort studies, onboarding friction logs, and rollout briefs.",
  lastHeartbeatAt: minutesAgo(18),
  updatedAt: minutesAgo(18),
};

export const workspaceAgents: Agent[] = [
  chiefOfStaffAgent,
  engineerAgent,
  designerAgent,
  qaAgent,
  researcherAgent,
];

export const workspaceAgentMap = new Map(workspaceAgents.map((agent) => [agent.id, agent]));

const WORKSPACE_USER_LABELS = new Map<string, string>([
  ["user-board", "Board Operator"],
  ["user-product", "Product Lead"],
]);

export interface DelegatedTaskAssigneeUser {
  id: string;
  name: string;
}

export interface DelegatedTaskRecord {
  issue: Issue;
  assignee: Agent | null;
  assigneeUser?: DelegatedTaskAssigneeUser | null;
  summary: string;
  latestUpdate: string;
  blockedReason?: string;
}

export function getTaskAssigneeLabel(record: DelegatedTaskRecord): string {
  if (record.assignee) return record.assignee.name;
  if (record.assigneeUser) return record.assigneeUser.name;
  return "Unassigned";
}

function makeDelegatedTask(input: {
  id: string;
  number: number;
  title: string;
  status: Issue["status"];
  parentId?: string | null;
  assignee?: Agent | null;
  assigneeUser?: DelegatedTaskAssigneeUser | null;
  updatedMinutesAgo: number;
  summary: string;
  latestUpdate: string;
  blockedReason?: string;
}): DelegatedTaskRecord {
  const updatedAt = minutesAgo(input.updatedMinutesAgo);
  const assignee = input.assignee ?? null;
  const assigneeUser = assignee ? null : (input.assigneeUser ?? null);
  const issue = createIssue({
    id: input.id,
    identifier: `PAP-${input.number}`,
    issueNumber: input.number,
    title: input.title,
    description: input.summary,
    status: input.status,
    parentId: input.parentId ?? null,
    assigneeAgentId: assignee?.id ?? null,
    assigneeUserId: assigneeUser?.id ?? null,
    createdByAgentId: chiefOfStaffAgent.id,
    createdByUserId: null,
    checkoutRunId: input.status === "in_progress" ? `run-${input.id}` : null,
    executionRunId: input.status === "in_progress" ? `run-${input.id}` : null,
    executionLockedAt: null,
    createdAt: minutesAgo(240 - (input.number - 500) * 10),
    updatedAt,
    lastActivityAt: updatedAt,
  });

  return {
    issue,
    assignee,
    assigneeUser,
    summary: input.summary,
    latestUpdate: input.latestUpdate,
    blockedReason: input.blockedReason,
  };
}

export function createDelegatedTaskRecord(input: {
  number: number;
  title: string;
  description?: string | null;
  status?: Issue["status"];
  priority?: Issue["priority"];
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  parentId?: string | null;
}): DelegatedTaskRecord {
  const assignee = input.assigneeAgentId ? (workspaceAgentMap.get(input.assigneeAgentId) ?? null) : null;
  const currentUserId = storybookAuthSession.user?.id ?? null;
  const assigneeUser =
    !assignee && input.assigneeUserId
      ? {
          id: input.assigneeUserId,
          name: formatAssigneeUserLabel(input.assigneeUserId, currentUserId, WORKSPACE_USER_LABELS) ?? "Board member",
        }
      : null;
  const status: Issue["status"] = input.status ?? "todo";
  const summary =
    input.description?.trim() ||
    "Created from the Chief of Staff workspace and queued for specialist execution.";
  const assigneeLabel = assignee?.name ?? assigneeUser?.name ?? null;
  const record = makeDelegatedTask({
    id: `cos-task-${input.number}`,
    number: input.number,
    title: input.title,
    status,
    parentId: input.parentId ?? null,
    assignee,
    assigneeUser,
    updatedMinutesAgo: 0,
    summary,
    latestUpdate: assigneeLabel ? `Assigned to ${assigneeLabel} via New task.` : "Created via New task (unassigned).",
  });

  if (input.priority) {
    record.issue = { ...record.issue, priority: input.priority };
  }
  return record;
}

export function createInitialDelegatedTasks(needsAttention: boolean): DelegatedTaskRecord[] {
  return [
    makeDelegatedTask({
      id: "cos-task-501",
      number: 501,
      title: "Ship guided workspace setup flow",
      status: "in_progress",
      assignee: engineerAgent,
      updatedMinutesAgo: 4,
      summary: "Deliver the three-step workspace setup wizard with inline validation, empty-state guidance, and smoke verification.",
      latestUpdate: "Validation branch is passing unit tests; waiting on design review for the empty-state step.",
    }),
    makeDelegatedTask({
      id: "cos-task-502",
      number: 502,
      title: "Build interactive step validation and error recovery",
      status: "in_progress",
      parentId: "cos-task-501",
      assignee: engineerAgent,
      updatedMinutesAgo: 4,
      summary: "Keep unsaved form entries intact when a background setup check fails and expose an inline retry path.",
      latestUpdate: "Wired optimistic draft preservation across steps 1 and 2; running regression specs now.",
    }),
    makeDelegatedTask({
      id: "cos-task-503",
      number: 503,
      title: "Design empty-state illustrations and microcopy",
      status: "in_review",
      parentId: "cos-task-501",
      assignee: designerAgent,
      updatedMinutesAgo: 12,
      summary: "Finalize calm empty-state copy and token-aligned artwork for first-run workspace setup.",
      latestUpdate: "Uploaded final copy pass and light/dark token previews for review.",
    }),
    makeDelegatedTask({
      id: "cos-task-504",
      number: 504,
      title: "Run cross-browser smoke pass on first-run flow",
      status: "todo",
      parentId: "cos-task-501",
      assignee: qaAgent,
      updatedMinutesAgo: 28,
      summary: "Verify keyboard navigation, focus restoration, and setup completion in Chromium and WebKit.",
      latestUpdate: "Queued to start once PAP-502 merges.",
    }),
    makeDelegatedTask({
      id: "cos-task-505",
      number: 505,
      title: "Tighten connector reconnect diagnostics",
      status: needsAttention ? "blocked" : "in_progress",
      assignee: engineerAgent,
      updatedMinutesAgo: 6,
      summary: "Surface clear expiration context and guided recovery when a workspace connector loses authorization mid-task.",
      latestUpdate: needsAttention
        ? "Waiting on your decision for expired-grant fallback scope before QA runs verification."
        : "Implemented scoped reconnect state machine; QA verification running.",
      blockedReason: needsAttention
        ? "Needs human sign-off on whether expired OAuth grants pause active subtasks automatically."
        : undefined,
    }),
    makeDelegatedTask({
      id: "cos-task-506",
      number: 506,
      title: "Audit expired credential error copy",
      status: "done",
      parentId: "cos-task-505",
      assignee: researcherAgent,
      updatedMinutesAgo: 42,
      summary: "Collect every connector expiration message across task threads and align terminology on actionable next steps.",
      latestUpdate: "Completed audit across 11 error surfaces and published findings in Connector Recovery Spec.",
    }),
    makeDelegatedTask({
      id: BLOCKED_SUBTASK_ID,
      number: 507,
      title: "Verify token refresh handoff under expired grant",
      status: needsAttention ? "blocked" : "in_progress",
      parentId: "cos-task-505",
      assignee: qaAgent,
      updatedMinutesAgo: 6,
      summary: "Run end-to-end verification of token refresh handoff and confirm active tasks resume cleanly after reconnect.",
      latestUpdate: needsAttention
        ? "Blocked pending decision on pause-vs-retry policy for expired connector grants."
        : "Running expired-grant integration scenarios against the staging fixture.",
      blockedReason: needsAttention
        ? "Awaiting policy confirmation in Chief of Staff chat."
        : undefined,
    }),
    makeDelegatedTask({
      id: "cos-task-508",
      number: 508,
      title: "Publish workspace launch checklist and cohort brief",
      status: "in_review",
      assignee: researcherAgent,
      updatedMinutesAgo: 19,
      summary: "Package beta cohort insights and rollout steps so operators and support teammates share one launch guide.",
      latestUpdate: "Cohort synthesis is complete; rollout checklist is ready for final sign-off.",
    }),
    makeDelegatedTask({
      id: "cos-task-509",
      number: 509,
      title: "Synthesize beta cohort friction notes",
      status: "done",
      parentId: "cos-task-508",
      assignee: researcherAgent,
      updatedMinutesAgo: 55,
      summary: "Group onboarding drop-off themes from the 14-team preview cohort and rank the highest-leverage fixes.",
      latestUpdate: "Saved synthesis to Beta Cohort Synthesis.md with top three friction patterns.",
    }),
    makeDelegatedTask({
      id: "cos-task-510",
      number: 510,
      title: "Draft rollout checklist for support team",
      status: "in_review",
      parentId: "cos-task-508",
      assignee: designerAgent,
      updatedMinutesAgo: 19,
      summary: "Write the concise launch-day checklist covering verification steps, known edge cases, and escalation contacts.",
      latestUpdate: "Draft ready in Launch Brief & Milestones.md.",
    }),
    makeDelegatedTask({
      id: "cos-task-511",
      number: 511,
      title: "Baseline connector latency telemetry",
      status: "done",
      assignee: engineerAgent,
      updatedMinutesAgo: 95,
      summary: "Capture p50 and p95 reconnect latency baselines before shipping the updated diagnostic flow.",
      latestUpdate: "Recorded baselines in QA Verification Matrix.md; zero regressions observed.",
    }),
  ];
}

export interface WorkspaceMessage {
  item: TaskChatMessageItem;
  referencedTaskIds?: string[];
}

export function createInitialMessages(needsAttention: boolean): WorkspaceMessage[] {
  const baseMessages: WorkspaceMessage[] = [
    {
      item: {
        id: "cos-msg-1",
        kind: "message",
        author: "human",
        authorName: "Riley Board",
        isCurrentUser: true,
        text: "Let's coordinate the Q3 onboarding and connector polish push from here. Break the work across engineering, design, research, and QA, and keep me out of the weeds unless a decision is blocking the team.",
        createdAtIso: isoMinutesAgo(52),
      },
    },
    {
      item: {
        id: "cos-msg-2",
        kind: "message",
        author: "agent",
        authorName: chiefOfStaffAgent.name,
        agent: chiefOfStaffAgent,
        text: "Understood. I split the rollout into three workstreams and delegated subtasks to **CodexCoder**, **Mina Design**, **Atlas Research**, and **QAChecker**.\n\n- **Guided setup (`PAP-501`)** — CodexCoder is finishing step validation (`PAP-502`), Mina Design has empty-state microcopy in review (`PAP-503`), and QAChecker is queued for the cross-browser smoke pass (`PAP-504`).\n- **Connector diagnostics (`PAP-505`)** — Atlas Research wrapped the error copy audit (`PAP-506`), and QAChecker is next on expired-grant handoff verification (`PAP-507`).\n- **Launch brief (`PAP-508`)** — Beta cohort synthesis is done (`PAP-509`), and Mina Design's support checklist (`PAP-510`) is ready for a quick pass.\n\nEverything is tracked in the **Tasks** panel on the right—click any task to inspect subtasks or reassign.",
        createdAtIso: isoMinutesAgo(49),
      },
      referencedTaskIds: ["cos-task-501", "cos-task-505", "cos-task-508"],
    },
    {
      item: {
        id: "cos-msg-3",
        kind: "message",
        author: "human",
        authorName: "Riley Board",
        isCurrentUser: true,
        text: "How is connector reconnect looking—can QA finish verification before we cut the release candidate?",
        createdAtIso: isoMinutesAgo(10),
      },
    },
    {
      item: {
        id: "cos-msg-4",
        kind: "message",
        author: "agent",
        authorName: chiefOfStaffAgent.name,
        agent: chiefOfStaffAgent,
        text: needsAttention
          ? "Engineering and research are green, and **Mina Design** has `PAP-503` ready for review. One policy question is holding up **QAChecker** on `PAP-507`:\n\nWhen a connector's OAuth grant expires mid-run, should active subtasks pause immediately until the operator reconnects, or retry once in the background first? Confirm your preference below and I will unblock QAChecker immediately."
          : "Connector reconnect is on track for tonight's candidate. **Atlas Research** closed the error-copy audit (`PAP-506`), **CodexCoder** finished the reconnect state machine, and **QAChecker** is actively running expired-grant verification (`PAP-507`).\n\nOnce `PAP-502` lands, QA will roll straight into the first-run smoke pass (`PAP-504`). I'll flag you here if anything needs sign-off.",
        createdAtIso: isoMinutesAgo(6),
      },
      referencedTaskIds: needsAttention ? [BLOCKED_SUBTASK_ID, "cos-task-503"] : ["cos-task-506", BLOCKED_SUBTASK_ID],
    },
  ];

  return baseMessages;
}

export const INITIAL_PROJECT_INSTRUCTIONS = `### Workspace mission

Coordinate the **Q3 Onboarding & Connector Polish** release with calm execution and minimal operator interruption.

### Delegation guidelines

- Keep implementation tasks with **CodexCoder**, UX/copy passes with **Mina Design**, cohort synthesis with **Atlas Research**, and cross-browser/recovery checks with **QAChecker**.
- Break multi-discipline work into explicit subtasks so every handoff has a single accountable owner.
- Use canonical **task** terminology in all user-facing copy and release notes.

### Escalation bar

- Resolve routine implementation trade-offs autonomously within the team.
- Escalate to the operator in this chat when a product policy, security boundary, or launch scope decision blocks a subtask.`;

export interface WorkspaceDocumentRecord {
  id: string;
  title: string;
  filename: string;
  category: "Brief" | "Spec" | "Research" | "Checklist";
  author: Agent;
  revision: number;
  sizeLabel: string;
  updatedAtIso: string;
  summary: string;
  body: string;
}

export const workspaceDocuments: WorkspaceDocumentRecord[] = [
  {
    id: "doc-launch-brief",
    title: "Launch Brief & Milestones",
    filename: "launch-brief-milestones.md",
    category: "Brief",
    author: chiefOfStaffAgent,
    revision: 4,
    sizeLabel: "3.4 KB",
    updatedAtIso: isoMinutesAgo(19),
    summary: "Release goals, task ownership across agents, and launch-day verification gates.",
    body: `# Launch Brief & Milestones

## Target outcome
Reduce first-run workspace setup drop-off by removing ambiguous connector errors and guiding new operators through their initial delegation in under five minutes.

## Workstreams
1. **Guided workspace setup (\`PAP-501\`)** — Preserve drafts on transient errors and clarify empty states.
2. **Connector reconnect diagnostics (\`PAP-505\`)** — Show the exact expired connector, who can reconnect it, and resume cleanly.
3. **Support & rollout checklist (\`PAP-508\`)** — Arm operators with clear triage steps before opening general availability.

## Go / No-go gates
- Zero console or accessibility errors across first-run setup flows.
- Expired-grant recovery verified end-to-end by **QAChecker**.
- Launch copy approved in both light and dark themes.`,
  },
  {
    id: "doc-connector-spec",
    title: "Connector Recovery Spec",
    filename: "connector-recovery-spec.md",
    category: "Spec",
    author: engineerAgent,
    revision: 3,
    sizeLabel: "4.8 KB",
    updatedAtIso: isoMinutesAgo(34),
    summary: "State transitions, copy rules, and retry boundaries for expired workspace credentials.",
    body: `# Connector Recovery Spec

## Failure states
- **Token expired**: Surface a calm inline status row naming the affected connector and required owner.
- **Permission revoked**: Pause dependent subtasks and route a single decision card to the workspace owner.
- **Transient network timeout**: Retry with bounded backoff without notifying the operator unless retries exhaust.

## Invariants
- Never print raw tokens or secret identifiers in task comments or error notices.
- Keep drafts and queued instructions mounted while credentials are refreshed.`,
  },
  {
    id: "doc-cohort-synthesis",
    title: "Beta Cohort Synthesis",
    filename: "beta-cohort-synthesis.md",
    category: "Research",
    author: researcherAgent,
    revision: 2,
    sizeLabel: "2.9 KB",
    updatedAtIso: isoMinutesAgo(55),
    summary: "Top onboarding friction patterns from 14 preview teams and prioritized remedies.",
    body: `# Beta Cohort Synthesis

## Key findings (14 preview teams)
1. **Visibility into delegated work (11/14 teams)**: Operators want to stay in their Chief of Staff conversation while checking subtask progress across specialist agents.
2. **Silent reconnect holds (8/14 teams)**: Teams did not realize an expired connector was blocking a downstream QA subtask until they opened the task list.
3. **Shared project instructions (7/14 teams)**: Leaders repeatedly pasted standing guardrails into each new chat instead of keeping one editable project context pane.

## Recommendation
Pair the primary Chief of Staff thread with a collapsible right-hand workspace exposing **Tasks**, **Context**, and **Files** tabs.`,
  },
  {
    id: "doc-qa-matrix",
    title: "QA Verification Matrix",
    filename: "qa-verification-matrix.md",
    category: "Checklist",
    author: qaAgent,
    revision: 5,
    sizeLabel: "2.1 KB",
    updatedAtIso: isoMinutesAgo(41),
    summary: "Browser coverage, latency baselines, and recovery test cases for release sign-off.",
    body: `# QA Verification Matrix

| Area | Owner | Status | Notes |
| --- | --- | --- | --- |
| Step validation draft retention | CodexCoder | Passing | Unit + component specs green |
| Empty-state light/dark contrast | Mina Design | In review | Token audit complete |
| Expired-grant refresh handoff | QAChecker | Pending sign-off | Waiting on pause-vs-retry policy |
| Reconnect latency baseline | CodexCoder | Done | p50 180ms, p95 410ms |`,
  },
];

export const workspacePendingDecisionInteraction = {
  ...pendingAskUserQuestionsInteraction,
  id: BLOCKED_DECISION_INTERACTION_ID,
  issueId: BLOCKED_SUBTASK_ID,
  title: "How should expired connector grants handle active subtasks?",
  summary: "QAChecker needs this policy confirmed before finishing expired-grant handoff verification on PAP-507.",
  payload: {
    version: 1 as const,
    title: "How should expired connector grants handle active subtasks?",
    submitLabel: "Confirm policy",
    questions: [
      {
        id: "reconnect-policy",
        prompt: "When a connector's OAuth grant expires during an active run, what should Paperclip do?",
        selectionMode: "single" as const,
        required: true,
        options: [
          {
            id: "pause-immediately",
            label: "Pause affected subtasks immediately and prompt the owner",
            description: "Avoids blind retries and surfaces one clear reconnect action in Chief of Staff chat.",
          },
          {
            id: "retry-once",
            label: "Attempt one silent token refresh, then pause on failure",
            description: "Absorbs brief rotation windows while still halting safely if user consent is required.",
          },
        ],
      },
    ],
  },
};

export const workspacePendingDecisionAttention: AttentionItem = {
  id: `issue_thread_interaction:${BLOCKED_DECISION_INTERACTION_ID}`,
  companyId: workspacePendingDecisionInteraction.companyId,
  sourceKind: "issue_thread_interaction",
  subject: {
    kind: "interaction",
    id: BLOCKED_DECISION_INTERACTION_ID,
    companyId: workspacePendingDecisionInteraction.companyId,
    title: workspacePendingDecisionInteraction.title,
    identifier: null,
    status: "pending",
    href: `/issues/PAP-507#interaction-${BLOCKED_DECISION_INTERACTION_ID}`,
  },
  relatedIssue: {
    kind: "issue",
    id: BLOCKED_SUBTASK_ID,
    companyId: workspacePendingDecisionInteraction.companyId,
    title: "Verify token refresh handoff under expired grant",
    identifier: "PAP-507",
    status: "blocked",
    href: "/issues/PAP-507",
  },
  audience: { kind: "pool", userId: null, reason: "none" },
  stale: null,
  required: true,
  changeFingerprint: "fixture.chief-of-staff.decision",
  closeModes: ["withdraw", "archive", "snooze"],
  obligationKey: null,
  obligationLeadId: null,
  whyNow: "PAP-507 is blocked until reconnect policy is confirmed.",
  decisionVerbs: [],
  inlineResolvable: true,
  entryRule: "pending",
  exitRule: "answered",
  dedupKey: BLOCKED_DECISION_INTERACTION_ID,
  dismissalKey: BLOCKED_DECISION_INTERACTION_ID,
  dismissal: null,
  severity: "medium",
  rank: 1,
  activityAt: isoMinutesAgo(6),
  createdAt: isoMinutesAgo(6),
  updatedAt: isoMinutesAgo(6),
  project: null,
  workspace: null,
  expiresAt: null,
  ruleKey: null,
  originAgentName: "QAChecker",
  queues: [],
  shelf: false,
  retentionDays: 0,
  keep: false,
  archivedAt: null,
  retentionVersion: 1,
  decideBy: null,
  decideByAttribution: null,
  snoozedUntil: null,
  detail: {
    kind: "questions",
    questionCount: 1,
    firstQuestionText: "When a connector's OAuth grant expires during an active run, what should Paperclip do?",
    images: [],
  },
  trainingExampleId: null,
};
