import { LINEAR_BRIDGE_ORIGIN_KIND, type IssueStatus, type LinearBridgeSyncSummary } from "@paperclipai/shared";
import type { LinearBridgeClient, LinearBridgeIssue, LinearIssueWriteResult } from "./linear-client.js";
import {
  linearPriorityForPaperclip,
  linearStateForPaperclip,
  paperclipPriorityForLinear,
  paperclipStatusForLinear,
  referencesLinearIdentifier,
  type LinearWorkflowState,
} from "./mapping.js";

/**
 * One sync pass for one linked project. Linear is the record:
 *  - each Linear issue in the project is one task here (matched by Linear id,
 *    or on first sight by a task that already names its ORG id);
 *  - per field, the bridge compares both sides against the values they last
 *    agreed on (`base`). Only Linear changed -> apply here. Only Paperclip
 *    changed -> push title, description or status to Linear. Both changed ->
 *    Linear wins and Paperclip's version is kept as a comment;
 *  - comments are copied once each way and remembered by id.
 *
 * Loop guard: after every write the base records exactly what each side now
 * holds (for Linear, the value its mutation returned), so the bridge's own
 * writes never look like new changes. Comments it copied are mapped by id in
 * both directions, and Linear comments starting "From Paperclip:" are never
 * copied back. Tasks the bridge created from Linear are never pushed as new
 * Linear issues.
 *
 * The engine never deletes, never moves a Linear issue to another project,
 * and never assigns anyone: the client it gets can't do any of those.
 */

export const FROM_PAPERCLIP_PREFIX = "From Paperclip: ";

export interface BridgeLink {
  companyId: string;
  projectId: string;
  linearProjectId: string;
  linearTeamId: string;
  linearTeamKey: string;
  linkedAt: Date;
}

export interface BridgeTask {
  id: string;
  identifier: string | null;
  title: string;
  description: string | null;
  status: IssueStatus;
  priority: string;
  parentId: string | null;
  originKind: string;
  hasAssignee: boolean;
  createdAt: Date;
  /** Extra text to look for ORG ids in, such as the task's link URLs. */
  refsText: string;
}

export interface BridgeTaskComment {
  id: string;
  body: string;
  authorType: "user" | "agent" | "system" | null;
  authorName: string | null;
  createdAt: Date;
}

export interface SyncBase {
  title: { local: string; remote: string };
  description: { local: string; remote: string };
  status: { local: string; remoteStateId: string | null; remoteArchived: boolean };
  priority: { remote: number | null };
  labels: { remote: string[] };
}

export interface IssueSyncState {
  issueId: string;
  linearIssueId: string;
  linearIdentifier: string;
  linearUrl: string;
  base: SyncBase;
  commentBaselineAt: Date;
}

export interface BridgeTaskPatch {
  title?: string;
  description?: string | null;
  status?: IssueStatus;
  priority?: string;
}

/** Everything the engine reads and writes on the Paperclip side, for one linked project. */
export interface BridgeStore {
  listProjectTasks(): Promise<BridgeTask[]>;
  getTask(issueId: string): Promise<BridgeTask | null>;
  listIssueSyncs(): Promise<IssueSyncState[]>;
  saveIssueSync(state: IssueSyncState): Promise<void>;
  createTask(input: {
    title: string;
    description: string | null;
    status: IssueStatus;
    priority: string;
    linearIssueId: string;
  }): Promise<BridgeTask>;
  updateTask(issueId: string, patch: BridgeTaskPatch): Promise<void>;
  /** Adds the company labels with these names (case-insensitive) that exist; never creates or removes labels. */
  addLabelsByName(issueId: string, names: string[]): Promise<void>;
  addSystemComment(issueId: string, body: string): Promise<{ id: string }>;
  listTaskComments(issueId: string): Promise<BridgeTaskComment[]>;
  listCommentSyncs(issueId: string): Promise<Array<{ linearCommentId: string; paperclipCommentId: string }>>;
  saveCommentSync(row: {
    issueId: string;
    linearIssueId: string;
    linearCommentId: string;
    paperclipCommentId: string;
    direction: "from_linear" | "to_linear";
  }): Promise<void>;
}

const SAMPLE_LIMIT = 20;

function text(value: string | null | undefined) {
  return value ?? "";
}

function emptySummary(dryRun: boolean): LinearBridgeSyncSummary {
  return {
    dryRun,
    create: 0,
    match: 0,
    update: 0,
    createInLinear: 0,
    conflicts: 0,
    commentsFromLinear: 0,
    commentsToLinear: 0,
    skipped: 0,
    unchanged: 0,
    errors: [],
    samples: { create: [], match: [], update: [], createInLinear: [] },
  };
}

function sample(list: string[], value: string) {
  if (list.length < SAMPLE_LIMIT) list.push(value);
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

function isClosedInLinear(issue: LinearBridgeIssue) {
  return Boolean(issue.archivedAt) || issue.state?.type === "canceled";
}

function linearCommentBody(authorName: string | null, body: string) {
  return `**${authorName?.trim() || "Someone"} in Linear:**\n\n${body}`;
}

export function fromPaperclipCommentBody(authorName: string | null, body: string) {
  return `${FROM_PAPERCLIP_PREFIX}${authorName?.trim() || "Paperclip"}\n\n${body}`;
}

function blockQuote(value: string) {
  return value.split("\n").map((line) => `> ${line}`).join("\n");
}

function keptVersionComment(heading: string, kept: Array<{ field: string; value: string }>) {
  const parts = [heading, ""];
  for (const { field, value } of kept) {
    parts.push(`**${field}:**`, "", value.trim() ? blockQuote(value) : "> (empty)", "");
  }
  return parts.join("\n").trimEnd();
}

function baseFor(task: { title: string; description: string | null; status: string }, remote: {
  title: string;
  description: string | null;
  stateId: string | null;
  archived: boolean;
  priority: number | null;
  labels: string[];
}): SyncBase {
  return {
    title: { local: task.title, remote: remote.title },
    description: { local: text(task.description), remote: text(remote.description) },
    status: { local: task.status, remoteStateId: remote.stateId, remoteArchived: remote.archived },
    priority: { remote: remote.priority },
    labels: { remote: [...remote.labels] },
  };
}

export async function runLinearBridgeSync(input: {
  link: BridgeLink;
  store: BridgeStore;
  client: LinearBridgeClient;
  dryRun?: boolean;
  now?: () => Date;
}): Promise<LinearBridgeSyncSummary> {
  const { link, store, client } = input;
  const dryRun = input.dryRun ?? false;
  const now = input.now ?? (() => new Date());
  const summary = emptySummary(dryRun);

  const linearIssues = [...(await client.listProjectIssues(link.linearProjectId))]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const syncs = await store.listIssueSyncs();
  const syncByLinearId = new Map(syncs.map((s) => [s.linearIssueId, s]));
  const syncedIssueIds = new Set(syncs.map((s) => s.issueId));
  const tasks = (await store.listProjectTasks()).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const claimed = new Set<string>();

  let states: LinearWorkflowState[] | null = null;
  const teamStates = async () => (states ??= await client.listTeamStates(link.linearTeamId));

  async function copyLinearComments(issue: LinearBridgeIssue, issueId: string, mapped: Set<string>) {
    let copied = 0;
    for (const comment of [...issue.comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (mapped.has(comment.id)) continue;
      // Loop guard: a Linear comment the bridge wrote from Paperclip is never copied back.
      if (comment.body.startsWith(FROM_PAPERCLIP_PREFIX)) continue;
      copied += 1;
      if (dryRun) continue;
      const created = await store.addSystemComment(issueId, linearCommentBody(comment.authorName, comment.body));
      await store.saveCommentSync({
        issueId,
        linearIssueId: issue.id,
        linearCommentId: comment.id,
        paperclipCommentId: created.id,
        direction: "from_linear",
      });
    }
    summary.commentsFromLinear += copied;
    return copied;
  }

  async function pushPaperclipComments(issueId: string, linearIssueId: string, baselineAt: Date, mappedPaperclip: Set<string>) {
    const comments = (await store.listTaskComments(issueId))
      .filter((c) => c.createdAt.getTime() >= baselineAt.getTime())
      .filter((c) => !mappedPaperclip.has(c.id))
      // System notices (including the bridge's own copies and conflict notes) stay in Paperclip.
      .filter((c) => c.authorType !== "system")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const comment of comments) {
      if (dryRun) continue;
      const created = await client.createComment(linearIssueId, fromPaperclipCommentBody(comment.authorName, comment.body));
      await store.saveCommentSync({
        issueId,
        linearIssueId,
        linearCommentId: created.id,
        paperclipCommentId: comment.id,
        direction: "to_linear",
      });
    }
    summary.commentsToLinear += comments.length;
    return comments.length;
  }

  /** First sight of a Linear issue that an existing task already names: Linear's values win. */
  async function matchTask(issue: LinearBridgeIssue, task: BridgeTask) {
    const status = paperclipStatusForLinear(issue.state, { archived: Boolean(issue.archivedAt), hasAssignee: task.hasAssignee });
    const priority = paperclipPriorityForLinear(issue.priority);
    const patch: BridgeTaskPatch = {};
    const kept: Array<{ field: string; value: string }> = [];
    if (issue.title !== task.title) {
      patch.title = issue.title;
      kept.push({ field: "Title", value: task.title });
    }
    if (text(issue.description) !== text(task.description)) {
      patch.description = issue.description;
      if (text(task.description).trim()) kept.push({ field: "Description", value: text(task.description) });
    }
    if (status !== task.status) patch.status = status;
    if (priority !== task.priority) patch.priority = priority;
    if (Object.keys(patch).length) await store.updateTask(task.id, patch);
    if (kept.length) {
      await store.addSystemComment(task.id, keptVersionComment(
        `Linked to ${issue.identifier} in Linear. Linear is the record, so this task now uses Linear's version. Paperclip's earlier version:`,
        kept,
      ));
    }
    if (issue.labels.length) await store.addLabelsByName(task.id, issue.labels);
    const final = { title: patch.title ?? task.title, description: patch.description !== undefined ? patch.description : task.description, status: patch.status ?? task.status };
    await store.saveIssueSync({
      issueId: task.id,
      linearIssueId: issue.id,
      linearIdentifier: issue.identifier,
      linearUrl: issue.url,
      base: baseFor(final, {
        title: issue.title, description: issue.description, stateId: issue.state?.id ?? null,
        archived: Boolean(issue.archivedAt), priority: issue.priority, labels: issue.labels,
      }),
      // Comments written in Paperclip before the link stay in Paperclip.
      commentBaselineAt: now(),
    });
    await copyLinearComments(issue, task.id, new Set());
  }

  async function createFromLinear(issue: LinearBridgeIssue) {
    const status = paperclipStatusForLinear(issue.state, { archived: Boolean(issue.archivedAt), hasAssignee: false });
    const task = await store.createTask({
      title: issue.title,
      description: issue.description,
      status,
      priority: paperclipPriorityForLinear(issue.priority),
      linearIssueId: issue.id,
    });
    if (issue.labels.length) await store.addLabelsByName(task.id, issue.labels);
    await store.saveIssueSync({
      issueId: task.id,
      linearIssueId: issue.id,
      linearIdentifier: issue.identifier,
      linearUrl: issue.url,
      base: baseFor({ title: task.title, description: task.description, status: task.status }, {
        title: issue.title, description: issue.description, stateId: issue.state?.id ?? null,
        archived: Boolean(issue.archivedAt), priority: issue.priority, labels: issue.labels,
      }),
      commentBaselineAt: now(),
    });
    await copyLinearComments(issue, task.id, new Set());
  }

  /** A task already linked to this Linear issue: three-way merge per field. Returns true if anything moved. */
  async function reconcile(issue: LinearBridgeIssue, task: BridgeTask, state: IssueSyncState): Promise<boolean> {
    const base = state.base;
    const patch: BridgeTaskPatch = {};
    const push: { title?: string; description?: string; stateId?: string } = {};
    const conflicts: Array<{ field: string; value: string }> = [];

    // Title
    {
      const remote = issue.title;
      const local = task.title;
      const remoteChanged = remote !== base.title.remote;
      const localChanged = local !== base.title.local;
      if (remoteChanged && localChanged && remote !== local) {
        patch.title = remote;
        conflicts.push({ field: "Title", value: local });
      } else if (remoteChanged) {
        if (remote !== local) patch.title = remote;
      } else if (localChanged) {
        push.title = local;
      }
    }

    // Description
    {
      const remote = text(issue.description);
      const local = text(task.description);
      const remoteChanged = remote !== base.description.remote;
      const localChanged = local !== base.description.local;
      if (remoteChanged && localChanged && remote !== local) {
        patch.description = issue.description;
        conflicts.push({ field: "Description", value: local });
      } else if (remoteChanged) {
        if (remote !== local) patch.description = issue.description;
      } else if (localChanged) {
        push.description = local;
      }
    }

    // Status. Linear's side is compared by workflow state id, not by the
    // mapped status, so a push that lands on a coarser Linear state (say
    // in_review on a team without a review state) is not read back as a change.
    {
      const archived = Boolean(issue.archivedAt);
      const remoteStatus = paperclipStatusForLinear(issue.state, { archived, hasAssignee: task.hasAssignee });
      const remoteChanged = (issue.state?.id ?? null) !== base.status.remoteStateId || archived !== base.status.remoteArchived;
      const localChanged = task.status !== base.status.local;
      if (remoteChanged && localChanged && remoteStatus !== task.status) {
        patch.status = remoteStatus;
        conflicts.push({ field: "Status", value: task.status });
      } else if (remoteChanged) {
        if (remoteStatus !== task.status) patch.status = remoteStatus;
      } else if (localChanged && !archived) {
        const target = linearStateForPaperclip(task.status, await teamStates());
        if (target && target.id !== issue.state?.id) push.stateId = target.id;
      }
    }

    // Priority and labels come from Linear only.
    if ((issue.priority ?? null) !== base.priority.remote) {
      const mapped = paperclipPriorityForLinear(issue.priority);
      if (mapped !== task.priority) patch.priority = mapped;
    }
    const newLabels = issue.labels.filter((l) => !base.labels.remote.some((b) => b.toLowerCase() === l.toLowerCase()));

    const commentSyncs = await store.listCommentSyncs(task.id);
    const mappedLinear = new Set(commentSyncs.map((c) => c.linearCommentId));
    const mappedPaperclip = new Set(commentSyncs.map((c) => c.paperclipCommentId));

    const fieldsMoved = Object.keys(patch).length > 0 || Object.keys(push).length > 0 || newLabels.length > 0;
    if (conflicts.length) summary.conflicts += conflicts.length;

    if (!dryRun) {
      if (Object.keys(patch).length) await store.updateTask(task.id, patch);
      if (conflicts.length) {
        await store.addSystemComment(task.id, keptVersionComment(
          `Linear and Paperclip both changed this task since the last sync. Linear is the record, so Linear's version stays. Paperclip's version was:`,
          conflicts,
        ));
      }
      if (newLabels.length) await store.addLabelsByName(task.id, newLabels);
    }

    let written: LinearIssueWriteResult | null = null;
    if (!dryRun && Object.keys(push).length) written = await client.updateIssue(issue.id, push);

    const commentsIn = await copyLinearComments(issue, task.id, mappedLinear);
    const commentsOut = await pushPaperclipComments(task.id, issue.id, state.commentBaselineAt, mappedPaperclip);

    if (!dryRun) {
      const finalTask = {
        title: patch.title ?? task.title,
        description: patch.description !== undefined ? patch.description : task.description,
        status: patch.status ?? task.status,
      };
      await store.saveIssueSync({
        ...state,
        linearIdentifier: issue.identifier,
        linearUrl: issue.url,
        base: baseFor(finalTask, {
          title: written?.title ?? issue.title,
          description: written ? written.description : issue.description,
          stateId: written?.state?.id ?? issue.state?.id ?? null,
          archived: Boolean(issue.archivedAt),
          priority: issue.priority,
          labels: issue.labels,
        }),
      });
    }
    return fieldsMoved || commentsIn > 0 || commentsOut > 0;
  }

  // 1. Linear -> Paperclip, one Linear issue at a time.
  for (const issue of linearIssues) {
    try {
      const state = syncByLinearId.get(issue.id);
      if (!state) {
        const candidate = tasks.find((t) =>
          !syncedIssueIds.has(t.id)
          && !claimed.has(t.id)
          && (referencesLinearIdentifier(t.title, issue.identifier)
            || referencesLinearIdentifier(t.description, issue.identifier)
            || referencesLinearIdentifier(t.refsText, issue.identifier)));
        if (candidate) {
          claimed.add(candidate.id);
          summary.match += 1;
          sample(summary.samples.match, `${issue.identifier} = ${candidate.identifier ?? candidate.id}`);
          if (!dryRun) await matchTask(issue, candidate);
        } else if (isClosedInLinear(issue)) {
          summary.skipped += 1;
        } else {
          summary.create += 1;
          sample(summary.samples.create, issue.identifier);
          if (!dryRun) await createFromLinear(issue);
        }
        continue;
      }
      claimed.add(state.issueId);
      const task = taskById.get(state.issueId) ?? (await store.getTask(state.issueId));
      if (!task) {
        summary.errors.push(`${issue.identifier}: its Paperclip task no longer exists`);
        continue;
      }
      if (await reconcile(issue, task, state)) {
        summary.update += 1;
        sample(summary.samples.update, issue.identifier);
      } else {
        summary.unchanged += 1;
      }
    } catch (err) {
      summary.errors.push(`${issue.identifier}: ${errorMessage(err)}`);
    }
  }

  // 2. Paperclip -> Linear: top-level tasks created here after the link.
  for (const task of tasks) {
    if (syncedIssueIds.has(task.id) || claimed.has(task.id)) continue;
    if (task.originKind === LINEAR_BRIDGE_ORIGIN_KIND) continue;
    if (task.parentId) continue;
    if (task.createdAt.getTime() < link.linkedAt.getTime()) continue;
    if (task.status === "cancelled") continue;
    summary.createInLinear += 1;
    sample(summary.samples.createInLinear, task.identifier ?? task.title);
    if (dryRun) continue;
    try {
      const target = linearStateForPaperclip(task.status, await teamStates());
      const created = await client.createIssue({
        teamId: link.linearTeamId,
        projectId: link.linearProjectId,
        title: task.title,
        description: task.description,
        priority: linearPriorityForPaperclip(task.priority),
        stateId: target?.id ?? null,
      });
      const state: IssueSyncState = {
        issueId: task.id,
        linearIssueId: created.id,
        linearIdentifier: created.identifier,
        linearUrl: created.url,
        base: baseFor(task, {
          title: created.title, description: created.description, stateId: created.state?.id ?? null,
          archived: false, priority: created.priority ?? linearPriorityForPaperclip(task.priority), labels: [],
        }),
        // Comments already on the new task go to Linear too.
        commentBaselineAt: task.createdAt,
      };
      await store.saveIssueSync(state);
      await pushPaperclipComments(task.id, created.id, task.createdAt, new Set());
    } catch (err) {
      summary.errors.push(`${task.identifier ?? task.title}: ${errorMessage(err)}`);
    }
  }

  return summary;
}
