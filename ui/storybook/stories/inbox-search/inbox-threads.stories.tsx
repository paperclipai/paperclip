import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AttentionFeed, AttentionItem, AttentionItemDetail, AttentionReceipt, AttentionSeverity, AttentionSourceKind } from "@paperclipai/shared";
import { InboxThreads } from "@/pages/InboxThreads";

// The thread Inbox (Wonder Tuolomne → Active → "Symphony dark prototype"):
// the list, an agent thread, an email thread, In progress and inbox zero.
// The fixtures follow the prototype's own rows so the two can be compared
// side by side. The page reads them through its real hooks: this file answers
// the attention feed, the "mine" tasks, live runs and task comments.

const companyId = "company-storybook";
const VIEWER = "user-board";
const MIN = 60_000;
const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * MIN).toISOString();

function card(
  id: string,
  sourceKind: AttentionSourceKind,
  title: string,
  whyNow: string,
  severity: AttentionSeverity,
  minutes: number,
  overrides: Partial<AttentionItem> = {},
): AttentionItem {
  return {
    id,
    companyId,
    sourceKind,
    subject: { kind: sourceKind === "external_item" ? "external" : sourceKind === "issue_thread_interaction" ? "interaction" : "issue", id: `${id}-subject`, companyId, title, identifier: null, status: "pending", href: "/PAP/issues/SYM-58", metadata: {} },
    whyNow,
    decisionVerbs: [],
    inlineResolvable: false,
    entryRule: "",
    exitRule: "",
    dedupKey: `${id}-dedup`,
    dismissalKey: `attention:${id}`,
    dismissal: null,
    severity,
    rank: 0,
    activityAt: ago(minutes),
    createdAt: ago(minutes),
    updatedAt: ago(minutes),
    relatedIssue: null,
    audience: { kind: "user", userId: VIEWER, reason: "addressee" },
    stale: null,
    required: false,
    changeFingerprint: `${id}.fp`,
    closeModes: ["archive", "snooze"],
    obligationKey: null,
    obligationLeadId: null,
    project: null,
    workspace: null,
    expiresAt: null,
    ruleKey: null,
    originAgentName: null,
    requester: { kind: "agent", id: "agent-titan", name: "Titan" },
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

const task = (id: string, identifier: string, title: string) => ({
  kind: "issue" as const, id, companyId, title, identifier, status: "in_progress", href: `/PAP/issues/${identifier}`, metadata: {},
});

function external(source: "gmail" | "slack" | "linear" | "calendar" | "sms", from: string, snippet: string, actions: ("reply" | "archive" | "mark_read" | "accept" | "decline" | "tentative" | "comment")[]): AttentionItemDetail {
  return { kind: "external", source, account: "seb@tryveto.com", from, snippet, url: `https://example.com/${source}`, actions, images: [] };
}

const NEEDS: AttentionItem[] = [
  card("o9", "issue_thread_interaction", "Wants to run a command outside the sandbox", "Allow gh pr create --draft once.", "critical", 1,
    { relatedIssue: task("issue-58", "SYM-58", "Ability to stop an individual run") }),
  card("o1", "issue_thread_interaction", "Ability to stop an individual run", "Merge SYM-58.", "critical", 2,
    { relatedIssue: task("issue-58", "SYM-58", "Ability to stop an individual run") }),
  card("o2", "decision", "11 branches are failing CI", "Delete 9 stale branches on rings.", "high", 12,
    { relatedIssue: task("issue-rings", "rings", "Branch cleanup") }),
  card("o3", "external_item", "Board agenda for Thursday", "Gmail item waiting on you.", "high", 24, {
    requester: null,
    detail: external("gmail", "Dana Whitfield <dana@whitfield.vc>", "Two things before Thursday. Can you take the Q4 numbers item, and does 2:30 still work for the budget discussion? I send the final agenda Wednesday at noon.", ["reply", "archive", "mark_read"]),
  }),
  card("o5", "failed_run", "Agent skills installation UX", "Retry SYM-61 with the line 88 fix first.", "high", 45, {
    inlineResolvable: true,
    relatedIssue: task("issue-61", "SYM-61", "Agent skills installation UX"),
    subject: { kind: "run", id: "run-61-3", companyId, title: "Agent skills installation UX", identifier: null, status: "failed", href: "/PAP/issues/SYM-61", metadata: { issueId: "issue-61", runId: "run-61-3" } },
  }),
  card("o4", "external_item", "Who is posting the launch thread on Thursday?", "Slack item waiting on you.", "medium", 31, {
    requester: null,
    detail: external("slack", "Omar Haddad", "Who is posting the launch thread on Thursday, you or me?", ["reply"]),
  }),
  card("o6", "external_item", "Webhook retries post the same comment twice", "Linear item waiting on you.", "medium", 60, {
    requester: null,
    detail: external("linear", "Priya Raman", "When Linear retries a webhook, the workpad comment is posted twice. Seen on SYM-70 and SYM-72.", ["comment"]),
  }),
  card("o7", "external_item", "Pricing review with omar-k", "Calendar item waiting on you.", "medium", 70, {
    requester: null,
    detail: external("calendar", "omar-k", "Thursday 3:00–3:30 PM · Confirm the Teams price before the merge.", ["accept", "tentative", "decline"]),
  }),
  card("o8", "external_item", "Your startup credits application", "Gmail item waiting on you.", "low", 120, {
    requester: null,
    detail: external("gmail", "Cloud credits team", "Thanks for applying. To finish your application, reply with your company's registered address.", ["reply", "archive"]),
  }),
];

function receipt(id: string, title: string, outcome: AttentionReceipt["outcome"], minutes: number): AttentionReceipt {
  return {
    id, dismissalKey: `receipt:${id}`, outcome, sourceKind: "issue_thread_interaction", sourceId: id, title, reason: null,
    actorUserId: VIEWER, transferredToUserId: null, issue: { id: `issue-${id}`, identifier: "SYM-60", title, href: "/PAP/issues/SYM-60" },
    href: "/PAP/issues/SYM-60", createdAt: ago(minutes), expiresAt: ago(-7 * 24 * 60),
  };
}

function feed(items: AttentionItem[], receipts: AttentionReceipt[] = []): AttentionFeed {
  return {
    companyId,
    generatedAt: new Date(now).toISOString(),
    totalCount: items.length,
    deskBadgeCount: items.length,
    viewCounts: { mine: items.length, unassigned: 0, company: 0, archived: 0, all: items.length },
    nextCursor: null,
    countsBySourceKind: {} as AttentionFeed["countsBySourceKind"],
    items,
    receipts,
  };
}

const RECEIPTS = [
  receipt("c1", "Kill zombie workers", "approved", 200),
  receipt("c2", "Pick the archive window", "decided", 65),
  receipt("c3", "Which screenshot goes in the release note?", "answered", 180),
  receipt("c4", "Raise the Codex weekly limit", "limit_raised", 66),
];
const LATER = [
  card("l1", "external_item", "4 security updates", "Gmail item waiting on you.", "medium", 1440, {
    requester: null, snoozedUntil: ago(-12 * 60), dismissal: { kind: "snooze", dismissedAt: ago(10), snoozedUntil: ago(-12 * 60), isActive: true },
    detail: external("gmail", "Dependabot", "4 security updates are ready for widgets.", ["archive"]),
  }),
  card("l2", "external_item", "Your November invoice", "Gmail item waiting on you.", "low", 2880, {
    requester: null, snoozedUntil: ago(-3 * 24 * 60), dismissal: { kind: "snooze", dismissedAt: ago(10), snoozedUntil: ago(-3 * 24 * 60), isActive: true },
    detail: external("gmail", "Stripe", "Your November invoice is ready.", ["archive"]),
  }),
];

const TASKS = [
  { id: "issue-66", identifier: "SYM-66", title: "Provider usage chart", status: "in_progress", priority: "medium", updatedAt: ago(1) },
  { id: "issue-67", identifier: "SYM-67", title: "Clean up stale worktrees on boot", status: "in_progress", priority: "high", updatedAt: ago(3) },
  { id: "issue-212", identifier: "SYM-212", title: "Replace real clocks in tests", status: "in_progress", priority: "high", updatedAt: ago(3) },
  { id: "issue-70", identifier: "SYM-70", title: "Linear webhook dedupe", status: "in_progress", priority: "medium", updatedAt: ago(9) },
  { id: "issue-207", identifier: "SYM-207", title: "Pricing page FAQ", status: "in_progress", priority: "medium", updatedAt: ago(9) },
];
const RUNS = [
  ["issue-66", "Titan", "Editing src/usage/chart.tsx", 1],
  ["issue-67", "Titan", "Running the cleanup tests", 3],
  ["issue-212", "Codex", "Running · 4 of 7 files", 3],
  ["issue-70", "Titan", "Writing the migration", 9],
  ["issue-207", "Claude Code", "Running · reading 30 emails", 9],
].map(([issueId, agentName, message, minutes], index) => ({
  id: `run-${index}`, issueId, agentId: `agent-${index}`, agentName, status: "running", invocationSource: "assignment", triggerDetail: null,
  adapterType: "claude_local", startedAt: ago(Number(minutes)), finishedAt: null, createdAt: ago(Number(minutes)), lastEventAt: ago(Number(minutes)),
  currentStatusMessage: message,
}));

const COMMENTS: Record<string, { body: string; agent: boolean; minutes: number }[]> = {
  "issue-61": [
    { body: "Please make the skills panel install flow show progress and errors inline.", agent: false, minutes: 300 },
    { body: "Run #2 failed: `SkillsPanel.tsx` line 88 passes a value that can be `undefined` to `installSkill`. Typecheck stops there.", agent: true, minutes: 120 },
    { body: "Run #3 failed on the same error. A plain retry hits it again. I can retry with line 88 as the first thing to fix.", agent: true, minutes: 45 },
  ],
};

function json(body: unknown) {
  return Promise.resolve(Response.json(body));
}

function installInboxApi(empty: boolean) {
  const win = window as typeof window & { __inboxThreadsFetch?: typeof fetch; __inboxThreadsEmpty?: boolean };
  win.__inboxThreadsEmpty = empty;
  if (win.__inboxThreadsFetch) return;
  const base = window.fetch.bind(window);
  win.__inboxThreadsFetch = base;
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.origin);
    const none = win.__inboxThreadsEmpty;
    if (url.pathname === `/api/companies/${companyId}/attention`) {
      const view = url.searchParams.get("view");
      if (view === "archived") return json(feed(LATER));
      return json(feed(none ? [] : NEEDS, RECEIPTS));
    }
    if (url.pathname === `/api/companies/${companyId}/inbox/mine`) {
      return json({ userId: VIEWER, issues: TASKS.slice(0, none ? 2 : TASKS.length), contextIssues: [], failureRuns: [], failureIssueIds: [] });
    }
    if (url.pathname === `/api/companies/${companyId}/live-runs`) return json(RUNS.slice(0, none ? 2 : RUNS.length));
    const comments = url.pathname.match(/^\/api\/issues\/([^/]+)\/comments$/);
    if (comments && (init?.method ?? "GET").toUpperCase() === "GET") {
      const issueId = comments[1]!;
      return json((COMMENTS[issueId] ?? []).map((entry, index) => ({
        id: `${issueId}-c${index}`, companyId, issueId, authorType: entry.agent ? "agent" : "user",
        authorAgentId: entry.agent ? "agent-titan" : null, authorUserId: entry.agent ? null : VIEWER,
        body: entry.body, presentation: null, metadata: null, createdAt: ago(entry.minutes), updatedAt: ago(entry.minutes),
      })).reverse());
    }
    return base(input, init);
  };
}

const meta = {
  id: "pages-thread-inbox",
  title: "Tasks and conversations/Inbox, decisions, and search/Pages/Thread inbox",
  component: InboxThreads,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/inbox/mine"],
    paperclip: {
      "capabilities": [
        "inbox-search/decisions"
      ],
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Mounts the shipped thread Inbox page (Wonder Titan app prototype) with fixture attention, tasks, live runs and comments answered from this file's fetch handler. Actions call the real endpoints, which Storybook does not serve."
    },
  },
  decorators: [
    (Story, context) => {
      installInboxApi(context.parameters.inboxEmpty === true);
      return <div className="min-h-screen bg-background text-foreground"><Story /></div>;
    },
  ],
} satisfies Meta<typeof InboxThreads>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NeedsYou: Story = {};
export const AgentThread: Story = { parameters: { initialEntries: ["/PAP/inbox/mine/a-o5"] } };
export const EmailThread: Story = { parameters: { initialEntries: ["/PAP/inbox/mine/a-o3"] } };
export const PermissionThread: Story = { parameters: { initialEntries: ["/PAP/inbox/mine/a-o9"] } };
export const InProgress: Story = { parameters: { initialEntries: ["/PAP/inbox/progress"] } };
export const Closed: Story = { parameters: { initialEntries: ["/PAP/inbox/closed"] } };
export const NothingNeedsYou: Story = { parameters: { inboxEmpty: true } };
