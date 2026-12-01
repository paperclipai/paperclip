import type {
  AttentionFeed,
  AttentionItem,
  AttentionReceipt,
  AttentionSeverity,
  ExternalInboxSource,
} from "@paperclipai/shared";
import { attentionDetailLine } from "@/lib/attention";
import { coordinatorCardDetail, coordinatorCardTitle } from "@/lib/coordinator-attention";
import { foldAttentionObligations } from "@/lib/attention-obligations";
import { externalSenderName as senderName } from "./InboxExternalItems";

/**
 * One Inbox thread, whatever it came from: an agent's ask, an approval, a
 * failed run, a Gmail message, a running task. The Inbox lists these and
 * opens one in place (Wonder "Titan app" prototype, OmniInbox + OmniThread;
 * the same list-or-thread model as Agentbox's List/Focus pane).
 */
export type InboxThreadTab = "needs" | "progress" | "later" | "closed" | "hidden";
export type InboxThreadSource = "agent" | ExternalInboxSource;
export type InboxThreadTone = "you" | "bad" | null;

export interface InboxThread {
  /** Stable, URL-safe key: the thread's address under /inbox/:tab/:id. */
  id: string;
  tab: InboxThreadTab;
  source: InboxThreadSource;
  /** Who sent it: the asking agent, the sender, the running agent. */
  who: string;
  /** Short mono context: a task identifier, never a sentence. */
  ctx: string | null;
  title: string;
  /** The one line that says what this needs, next to the title. */
  preview: string | null;
  /** The pill in the thread header ("Asks you", "Failed"...). */
  tag: string | null;
  tone: InboxThreadTone;
  /** 0 Low · 1 Medium · 2 High · 3 Urgent, like the prototype's bars. */
  priority: 0 | 1 | 2 | 3;
  at: string;
  /** Agent threads are private to this company, like the prototype's lock. */
  private: boolean;
  item?: AttentionItem;
  receipt?: AttentionReceipt;
  /** The task this thread is about, for its comments and its "Open task" link. */
  issueId: string | null;
  issueHref: string | null;
  /** Where "Open in …" goes. Only that action leaves the Inbox. */
  openHref: string | null;
  openLabel: string | null;
  /** Running threads show their live line in mono amber. */
  live?: boolean;
}

export const INBOX_THREAD_TABS: readonly { value: Exclude<InboxThreadTab, "later">; label: string; path: string }[] = [
  { value: "needs", label: "Needs you", path: "mine" },
  { value: "progress", label: "In progress", path: "progress" },
  { value: "closed", label: "Closed", path: "closed" },
  { value: "hidden", label: "Hidden", path: "hidden" },
];

export function inboxTabFromPath(segment: string | undefined): Exclude<InboxThreadTab, "later"> {
  return INBOX_THREAD_TABS.find((tab) => tab.path === segment)?.value ?? "needs";
}

export function inboxTabPath(tab: InboxThreadTab): string {
  if (tab === "later") return "progress";
  return INBOX_THREAD_TABS.find((entry) => entry.value === tab)?.path ?? "mine";
}

export const PRIORITY_NAMES = ["Low", "Medium", "High", "Urgent"] as const;

const SEVERITY_PRIORITY: Record<AttentionSeverity, 0 | 1 | 2 | 3> = { low: 0, medium: 1, high: 2, critical: 3 };
const ISSUE_PRIORITY: Record<string, 0 | 1 | 2 | 3> = { low: 0, medium: 1, high: 2, critical: 3, urgent: 3 };

export const SOURCE_WHERE: Record<InboxThreadSource, string> = {
  agent: "Paperclip",
  gmail: "Gmail",
  calendar: "Calendar",
  linear: "Linear",
  slack: "Slack",
  agentmail: "AgentMail",
  sms: "Texts",
};


/** URL-safe thread key. Attention ids carry colons; keep them readable. */
export function threadKey(prefix: string, id: string): string {
  return `${prefix}-${id}`.replace(/[^A-Za-z0-9_.-]+/g, "_");
}

function tagFor(item: AttentionItem): { tag: string | null; tone: InboxThreadTone } {
  if (item.detail?.kind === "external") {
    const source = item.detail.source;
    if (source === "calendar") return { tag: "Invite", tone: "you" };
    if (source === "linear") return { tag: "Assigned to you", tone: "you" };
    return { tag: "Asks you", tone: "you" };
  }
  switch (item.sourceKind) {
    case "issue_thread_interaction":
      return { tag: item.detail?.kind === "confirmation" && /tool|command/i.test(item.whyNow) ? "Permission" : "Asks you", tone: "you" };
    case "approval":
      return { tag: "Approval", tone: "you" };
    case "decision":
      return { tag: "Decision", tone: "you" };
    case "join_request":
      return { tag: "Join request", tone: "you" };
    case "review":
      return { tag: "Review", tone: "you" };
    case "failed_run":
      return { tag: "Failed", tone: "bad" };
    case "agent_error_alert":
      return { tag: "Agent error", tone: "bad" };
    case "budget_alert":
      return { tag: "Budget", tone: "bad" };
    case "recovery_action":
      return { tag: "Needs recovery", tone: "bad" };
    case "blocker_attention":
      return { tag: "Blocked", tone: "bad" };
    default:
      return { tag: null, tone: null };
  }
}

function whoFor(item: AttentionItem): string {
  if (item.detail?.kind === "external") return senderName(item.detail.from) ?? item.detail.account;
  if (item.requester?.name) return item.requester.name;
  if (item.originAgentName) return item.originAgentName;
  if ((item.detail?.kind === "failed_run" || item.detail?.kind === "agent_error") && item.detail.agentName) return item.detail.agentName;
  return "Paperclip";
}

export function attentionThread(item: AttentionItem, tab: InboxThreadTab): InboxThread {
  const external = item.detail?.kind === "external" ? item.detail : null;
  const { tag, tone } = tagFor(item);
  const task = item.relatedIssue ?? (item.subject.kind === "issue" ? item.subject : null);
  const title = external ? item.subject.title?.trim() || "(no subject)" : coordinatorCardTitle(item);
  const detail = external ? external.snippet : coordinatorCardDetail(item, attentionDetailLine(item));
  const preview = detail && detail.trim() !== title.trim() ? detail : null;
  return {
    id: threadKey("a", item.id),
    tab,
    source: external ? external.source : "agent",
    who: whoFor(item),
    ctx: external ? null : task?.identifier ?? null,
    title,
    preview,
    tag,
    tone,
    priority: SEVERITY_PRIORITY[item.severity] ?? 1,
    at: item.activityAt,
    private: !external,
    item,
    issueId: task?.id ?? null,
    issueHref: task?.href ?? null,
    openHref: external ? external.url : item.subject.href ?? task?.href ?? null,
    openLabel: external ? `Open in ${SOURCE_WHERE[external.source]}` : task?.href ? "Open task" : item.subject.href ? "Open" : null,
  };
}

const RECEIPT_VERB: Record<string, string> = {
  answered: "Answered",
  approved: "Approved",
  rejected: "Rejected",
  changes_requested: "Changes requested",
  revision_requested: "Revision requested",
  decided: "Decided",
  withdrawn: "Withdrawn",
  skipped: "Skipped",
  transferred: "Transferred",
  kept_paused: "Kept paused",
  limit_raised: "Limit raised",
};

export function receiptThread(receipt: AttentionReceipt, actorLabel: string | null): InboxThread {
  const verb = RECEIPT_VERB[receipt.outcome] ?? "Closed";
  return {
    id: threadKey("r", receipt.id),
    tab: "closed",
    source: receipt.sourceKind === "external_item" ? "gmail" : "agent",
    who: actorLabel ?? "You",
    ctx: receipt.issue?.identifier ?? null,
    title: receipt.title?.trim() || receipt.issue?.title || verb,
    preview: receipt.reason ? `${verb}: ${receipt.reason}` : verb,
    tag: verb,
    tone: null,
    priority: 0,
    at: receipt.createdAt,
    private: true,
    receipt,
    issueId: receipt.issue?.id ?? null,
    issueHref: receipt.issue?.href ?? null,
    openHref: receipt.href ?? receipt.issue?.href ?? null,
    openLabel: receipt.issue?.href ? "Open task" : receipt.href ? "Open" : null,
  };
}

/** The slice of a task the In progress tab needs. */
export interface InboxRunningTask {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string | null;
  updatedAt: string | Date;
  href: string;
}

/** The slice of a live run the In progress tab needs. */
export interface InboxLiveRun {
  issueId?: string | null;
  agentName: string;
  status: string;
  startedAt: string | null;
  createdAt: string;
  currentStatusMessage?: string | null;
  currentToolName?: string | null;
  lastEventAt?: string | null;
}

function runLine(run: InboxLiveRun | undefined, status: string): string {
  if (!run) return status === "in_review" ? "In review" : "In progress";
  const message = run.currentStatusMessage?.trim();
  if (message) return message;
  if (run.currentToolName) return `Running ${run.currentToolName}`;
  return run.status === "queued" ? "Queued" : "Running";
}

export function runningThreads(tasks: readonly InboxRunningTask[], runs: readonly InboxLiveRun[]): InboxThread[] {
  const runByIssue = new Map<string, InboxLiveRun>();
  for (const run of runs) if (run.issueId && !runByIssue.has(run.issueId)) runByIssue.set(run.issueId, run);
  const seen = new Set<string>();
  const threads: InboxThread[] = [];
  for (const task of tasks) {
    const run = runByIssue.get(task.id);
    if (seen.has(task.id) || (!run && task.status !== "in_progress")) continue;
    seen.add(task.id);
    const at = run?.lastEventAt ?? run?.startedAt ?? run?.createdAt ?? new Date(task.updatedAt).toISOString();
    threads.push({
      id: threadKey("t", task.id),
      tab: "progress",
      source: "agent",
      who: run?.agentName ?? "Agent",
      ctx: task.identifier,
      title: task.title,
      preview: runLine(run, task.status),
      tag: run ? "Running" : "In progress",
      tone: null,
      priority: ISSUE_PRIORITY[task.priority ?? "medium"] ?? 1,
      at,
      private: true,
      issueId: task.id,
      issueHref: task.href,
      openHref: task.href,
      openLabel: "Open task",
      live: !!run,
    });
  }
  return threads;
}

export interface InboxThreadSources {
  mine?: AttentionFeed | null;
  archived?: AttentionFeed | null;
  running?: readonly InboxThread[];
  receiptActor?: (userId: string) => string | null;
}

function byPriorityThenNewest(a: InboxThread, b: InboxThread) {
  return b.priority - a.priority || Date.parse(b.at) - Date.parse(a.at);
}
function newestFirst(a: InboxThread, b: InboxThread) {
  return Date.parse(b.at) - Date.parse(a.at);
}

/**
 * Every Inbox thread in one list. Needs you is the "mine" attention feed with
 * each obligation's evidence folded into its lead; Closed is what was answered
 * in the last week. The archived feed holds what you put off (Later) and what
 * you archived (Hidden).
 */
export function buildInboxThreads(sources: InboxThreadSources): InboxThread[] {
  const out: InboxThread[] = [];
  const seen = new Set<string>();
  const push = (thread: InboxThread) => {
    if (seen.has(thread.id)) return;
    seen.add(thread.id);
    out.push(thread);
  };
  const mineCards = foldAttentionObligations((sources.mine?.items ?? []).filter((item) => !item.dismissal?.isActive)).cards;
  for (const item of mineCards) push(attentionThread(item, "needs"));
  for (const thread of sources.running ?? []) push(thread);
  for (const receipt of sources.mine?.receipts ?? []) push(receiptThread(receipt, sources.receiptActor?.(receipt.actorUserId) ?? null));
  for (const item of sources.archived?.items ?? []) {
    if (item.snoozedUntil || item.dismissal?.kind === "snooze") push(attentionThread(item, "later"));
    else push(attentionThread(item, "hidden"));
  }
  return out;
}

export function threadsInTab(threads: readonly InboxThread[], tab: InboxThreadTab): InboxThread[] {
  const list = threads.filter((thread) => thread.tab === tab);
  return list.sort(tab === "needs" ? byPriorityThenNewest : newestFirst);
}

export function countThreads(threads: readonly InboxThread[]): Record<InboxThreadTab, number> {
  const counts: Record<InboxThreadTab, number> = { needs: 0, progress: 0, later: 0, closed: 0, hidden: 0 };
  for (const thread of threads) counts[thread.tab] += 1;
  return counts;
}

/** "2m", "3h", "4d": the prototype's compact age column. */
export function shortAge(at: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d`;
  return `${Math.floor(seconds / (7 * 86_400))}w`;
}

/** The prototype's Later picker, resolved against `now`. */
export function laterOptions(now = new Date()): { label: string; until: string; said: string }[] {
  const inHour = new Date(now.getTime() + 60 * 60 * 1000);
  const evening = new Date(now);
  evening.setHours(18, 0, 0, 0);
  if (evening <= now) evening.setDate(evening.getDate() + 1);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const monday = new Date(now);
  monday.setDate(monday.getDate() + (((8 - monday.getDay()) % 7) || 7));
  monday.setHours(9, 0, 0, 0);
  return [
    { label: "In 1 hour", until: inHour.toISOString(), said: "in 1 hour" },
    { label: evening.getDate() === now.getDate() ? "This evening at 6" : "Tomorrow evening at 6", until: evening.toISOString(), said: "this evening at 6" },
    { label: "Tomorrow at 9:00 AM", until: tomorrow.toISOString(), said: "tomorrow at 9:00 AM" },
    { label: "Next Monday at 9:00 AM", until: monday.toISOString(), said: "next Monday at 9:00 AM" },
  ];
}

/** The prototype's "View and filters" popover, minus Board view. */
export type InboxThreadFrom = "agent" | "email" | "calendar" | "linear" | "slack" | "texts";
export interface InboxThreadFilter {
  sort: "Priority" | "Sent";
  priority: number[];
  from: InboxThreadFrom[];
  sent: "Today" | "This week" | "Any time";
}
export const DEFAULT_INBOX_FILTER: InboxThreadFilter = { sort: "Priority", priority: [], from: [], sent: "Any time" };
export const INBOX_FROM_LABELS: Record<InboxThreadFrom, string> = {
  agent: "Agents",
  email: "Email",
  calendar: "Calendar",
  linear: "Linear",
  slack: "Slack",
  texts: "Texts",
};

export function threadFrom(source: InboxThreadSource): InboxThreadFrom {
  if (source === "gmail" || source === "agentmail") return "email";
  if (source === "sms") return "texts";
  return source;
}

export function inboxFilterActive(filter: InboxThreadFilter): boolean {
  return filter.priority.length + filter.from.length > 0 || filter.sent !== "Any time";
}

export function applyInboxFilter(threads: readonly InboxThread[], filter: InboxThreadFilter, now = Date.now()): InboxThread[] {
  const maxAge = filter.sent === "Today" ? 86_400_000 : filter.sent === "This week" ? 7 * 86_400_000 : Infinity;
  const kept = threads.filter((thread) =>
    (!filter.priority.length || filter.priority.includes(thread.priority))
    && (!filter.from.length || filter.from.includes(threadFrom(thread.source)))
    && now - Date.parse(thread.at) <= maxAge);
  return filter.sort === "Sent" ? [...kept].sort(newestFirst) : kept;
}
