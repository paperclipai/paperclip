import type { IssuePriority, IssueStatus } from "@paperclipai/shared";

/**
 * Field mapping between Linear and Paperclip for the project bridge. Pure
 * functions only, so the mapping table is easy to test and to read.
 *
 * Linear workflow state type -> Paperclip status:
 *   triage     -> backlog
 *   backlog    -> backlog
 *   unstarted  -> todo
 *   started    -> in_progress   ("…review…" state name -> in_review, "…blocked…" -> blocked)
 *   completed  -> done
 *   canceled   -> cancelled     (Linear's "Duplicate" is a canceled-type state)
 *   archived issue (any state) -> cancelled
 * Paperclip requires an assignee for in_progress and the bridge never assigns
 * anyone, so an unassigned task gets todo where Linear says started.
 */

export type LinearStateType = "triage" | "backlog" | "unstarted" | "started" | "completed" | "canceled" | string;

export interface LinearWorkflowState {
  id: string;
  name: string;
  type: LinearStateType;
  position?: number;
}

const REVIEW = /review/i;
const BLOCKED = /block/i;
const DUPLICATE = /duplicate/i;

export function paperclipStatusForLinear(
  state: { name: string; type: LinearStateType } | null | undefined,
  options: { archived?: boolean; hasAssignee?: boolean } = {},
): IssueStatus {
  if (options.archived) return "cancelled";
  let status: IssueStatus;
  switch (state?.type) {
    case "triage":
    case "backlog":
      status = "backlog";
      break;
    case "unstarted":
      status = "todo";
      break;
    case "started":
      status = REVIEW.test(state.name) ? "in_review" : BLOCKED.test(state.name) ? "blocked" : "in_progress";
      break;
    case "completed":
      status = "done";
      break;
    case "canceled":
      status = "cancelled";
      break;
    default:
      status = "backlog";
  }
  if (status === "in_progress" && options.hasAssignee === false) return "todo";
  return status;
}

function byPosition(a: LinearWorkflowState, b: LinearWorkflowState) {
  return (a.position ?? 0) - (b.position ?? 0);
}

/**
 * The Linear workflow state a Paperclip status maps to in one team, or null
 * when the team has no fitting state (the bridge then leaves Linear's state
 * alone; today only "blocked" without a blocked-named state). Among several
 * candidates the lowest-position one wins.
 */
export function linearStateForPaperclip(status: IssueStatus, states: LinearWorkflowState[]): LinearWorkflowState | null {
  const ofType = (type: string) => states.filter((s) => s.type === type).sort(byPosition);
  const started = ofType("started");
  switch (status) {
    case "backlog":
      return ofType("backlog")[0] ?? ofType("triage")[0] ?? null;
    case "todo":
      return ofType("unstarted")[0] ?? null;
    case "in_progress":
      return started.find((s) => !REVIEW.test(s.name) && !BLOCKED.test(s.name)) ?? started[0] ?? null;
    case "in_review":
      // No review state in the team: In Progress is the nearest. The engine
      // compares Linear by state id, so this doesn't read back as a change.
      return started.find((s) => REVIEW.test(s.name))
        ?? started.find((s) => !BLOCKED.test(s.name))
        ?? null;
    case "blocked":
      return started.find((s) => BLOCKED.test(s.name)) ?? null;
    case "done":
      return ofType("completed")[0] ?? null;
    case "cancelled": {
      const canceled = ofType("canceled");
      return canceled.find((s) => !DUPLICATE.test(s.name)) ?? canceled[0] ?? null;
    }
    default:
      return null;
  }
}

/** Linear priority: 0 none, 1 urgent, 2 high, 3 medium ("normal"), 4 low. */
export function paperclipPriorityForLinear(priority: number | null | undefined): IssuePriority {
  switch (priority) {
    case 1:
      return "critical";
    case 2:
      return "high";
    case 4:
      return "low";
    default:
      return "medium";
  }
}

export function linearPriorityForPaperclip(priority: string | null | undefined): number {
  switch (priority) {
    case "critical":
      return 1;
    case "high":
      return 2;
    case "low":
      return 4;
    default:
      return 3;
  }
}

/**
 * Accepts a Linear project URL (https://linear.app/<ws>/project/<slug>-<shortId>/…),
 * a bare `<slug>-<shortId>`, or the project's UUID, and returns what Linear's
 * `project(id:)` query accepts (the UUID or the slug id).
 */
export function parseLinearProjectRef(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return value.toLowerCase();
  let segment = value;
  const fromUrl = value.match(/linear\.app\/[^/]+\/project\/([^/?#]+)/i);
  if (fromUrl) segment = fromUrl[1]!;
  else if (/[/:]/.test(value)) return null;
  const slugId = segment.match(/(?:^|-)([0-9a-f]{12})$/i);
  return slugId ? slugId[1]!.toLowerCase() : null;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when `text` names the Linear issue `identifier` (e.g. ORG-123) as a whole token or in a Linear issue URL. */
export function referencesLinearIdentifier(text: string | null | undefined, identifier: string): boolean {
  if (!text) return false;
  const pattern = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(identifier)}(?![0-9])`, "i");
  return pattern.test(text);
}
