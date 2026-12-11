import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ActivityEvent, IssueComment } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { activityApi } from "@/api/activity";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { getNextIssueCommentPageParam } from "@/lib/optimistic-issue-comments";
import type { InputHistoryDirection } from "../markdown-input-history";
import { stripHistoryAttachments } from "./task-chat-attachments";

export interface TaskChatHistoryScope {
  companyId: string;
  issueId: string;
  userId: string;
}

export interface TaskChatHistorySource {
  scope: TaskChatHistoryScope;
  queuedIds: ReadonlySet<string>;
  comments: readonly IssueComment[];
  activity: readonly ActivityEvent[];
  liveBoundary?: IssueComment | null;
}

interface HistoryEntry {
  id: string;
  body: string;
}

const PAGE_SIZE = 50;

function scopeKey(scope: TaskChatHistoryScope) {
  return JSON.stringify([scope.companyId, scope.issueId, scope.userId]);
}

function isDirectComment(comment: IssueComment, scope: TaskChatHistoryScope) {
  return comment.companyId === scope.companyId && comment.issueId === scope.issueId &&
    comment.authorUserId === scope.userId && comment.authorType === "user" &&
    !comment.authorAgentId && !comment.derivedAuthorAgentId && !comment.createdByRunId &&
    !comment.derivedCreatedByRunId && !comment.onBehalfOfUserId && comment.conversationSessionGeneration == null &&
    !comment.deletedAt && comment.origin === "comment" && !comment.fastResponseRequestId &&
    comment.presentation?.kind !== "system_notice" && !comment.sourceTrust &&
    !comment.metadata?.sourceChannel && !comment.metadata?.chatMessage && !comment.metadata?.sourceRunId;
}

export function sentTaskCommentIds(events: readonly ActivityEvent[], scope: TaskChatHistoryScope): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const event of events) {
    const id = event.details?.commentId;
    if (event.companyId === scope.companyId && event.entityType === "issue" && event.entityId === scope.issueId &&
      event.action === "issue.comment_added" && event.actorType === "user" && event.actorId === scope.userId &&
      !event.agentId && !event.runId && typeof id === "string") ids.add(id);
  }
  return ids;
}

export function recallableInput(comment: IssueComment, scope: TaskChatHistoryScope, sentByAccount = false): HistoryEntry | null {
  if (!isDirectComment(comment, scope) || (!comment.clientRequestId && !sentByAccount)) return null;
  const body = stripHistoryAttachments(comment.body);
  return body.trim() ? { id: comment.id, body } : null;
}

const PREFETCH_DISTANCE = 6;
const PREFETCH_DELAY_MS = 80;
const COMPACT_WINDOW_SIZE = 4;
const EMPTY_COMMENTS: readonly IssueComment[] = [];
const EMPTY_ACTIVITY: readonly ActivityEvent[] = [];

type Position = { key: string; id: string | null; waiting: boolean };
type PageCache = {
  key: string;
  rows: ReadonlyMap<string, IssueComment>;
  sentIds: ReadonlySet<string>;
  after: string | null;
  boundary?: IssueComment;
};

type TimedRow = { row: IssueComment; time: number };

function timed(row: IssueComment): TimedRow {
  return { row, time: new Date(row.createdAt).getTime() };
}

function newestFirst(a: TimedRow, b: TimedRow) {
  return b.time - a.time || (a.row.id === b.row.id ? 0 : a.row.id > b.row.id ? -1 : 1);
}

export function useTaskChatInputHistory(
  scope: TaskChatHistoryScope | undefined,
  enabled: boolean,
  queuedIds?: ReadonlySet<string>,
  comments: readonly IssueComment[] = EMPTY_COMMENTS,
  liveBoundary?: IssueComment | null,
  activity: readonly ActivityEvent[] = EMPTY_ACTIVITY,
  listEnabled = false,
) {
  const key = scope ? scopeKey(scope) : null;
  const issueId = scope?.issueId;
  const [cache, setCache] = useState<PageCache | null>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const currentPosition = useRef<Position | null>(null);
  const [requestedPage, setRequestedPage] = useState<{ key: string; after: string | undefined } | null>(null);
  const [prefetchKey, setPrefetchKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const liveRows = useRef(comments);
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set());
  const request = useRef<AbortController | null>(null);
  const after = cache?.key === key ? cache?.after : liveBoundary === undefined ? null : undefined;
  const cursor = position?.key === key ? position : null;

  const entries = useMemo(() => {
    if (!key || !scope) return [];
    const pages = cache?.key === key ? cache : undefined;
    const rows = new Map<string, TimedRow>();
    for (const row of pages?.rows.values() ?? []) rows.set(row.id, timed(row));
    let visible = comments.map(timed);
    if (liveBoundary !== undefined && pages?.after !== null) {
      const cached = pages?.boundary ? timed(pages.boundary) : null;
      const live = liveBoundary ? timed(liveBoundary) : null;
      const boundary = cached && (!live || newestFirst(cached, live) > 0) ? cached : live;
      visible = boundary
        ? visible.filter(item => newestFirst(item, boundary) <= 0)
        : visible.sort(newestFirst).slice(0, COMPACT_WINDOW_SIZE);
    }
    for (const item of visible) rows.set(item.row.id, item);
    const liveSentIds = sentTaskCommentIds(activity, scope);
    return Array.from(rows.values()).sort(newestFirst).flatMap(({ row }) => {
      if (removedIds.has(row.id) || queuedIds?.has(row.id) || ("clientStatus" in row && row.clientStatus)) return [];
      const entry = recallableInput(row, scope, liveSentIds.has(row.id) || pages?.sentIds.has(row.id));
      return entry ? [entry] : [];
    });
  }, [activity, cache, comments, key, liveBoundary, queuedIds, removedIds, scope?.companyId, scope?.issueId, scope?.userId]);

  const activeIndex = cursor?.id ? entries.findIndex(entry => entry.id === cursor.id) : -1;
  const active = enabled ? entries[activeIndex] : undefined;

  function updatePosition(next: Position | null) {
    currentPosition.current = next;
    setPosition(next);
  }

  function cancel() {
    updatePosition(null);
    setFailure(null);
  }

  function prefetch() {
    if (enabled && key) setPrefetchKey(key);
  }

  useLayoutEffect(() => {
    cancel();
    setCache(null);
    setPrefetchKey(null);
    setRequestedPage(null);
    setRemovedIds(new Set());
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [key]);

  useLayoutEffect(() => {
    if (!enabled) cancel();
  }, [enabled]);

  useLayoutEffect(() => {
    liveRows.current = comments;
    setCache(existing => {
      if (!existing || existing.key !== key) return existing;
      let rows: Map<string, IssueComment> | undefined;
      for (const row of comments) {
        if (!existing.rows.has(row.id) || existing.rows.get(row.id) === row ||
          ("clientStatus" in row && row.clientStatus)) continue;
        rows ??= new Map(existing.rows);
        rows.set(row.id, row);
      }
      return rows ? { ...existing, rows } : existing;
    });
  }, [comments, key]);

  useLayoutEffect(() => {
    if (!enabled || !cursor || currentPosition.current !== cursor) return;
    if (cursor.id && activeIndex < 0) {
      cancel();
      return;
    }
    if (!cursor.waiting) return;
    const next = entries[activeIndex + 1];
    if (next) updatePosition({ ...cursor, id: next.id, waiting: false });
    else if (after === null) updatePosition(cursor.id ? { ...cursor, waiting: false } : null);
  }, [activeIndex, after, cursor, enabled, entries]);

  useCompanyLiveEvent(event => {
    if (!scope || event.companyId !== scope.companyId || event.type !== "activity.logged" ||
      event.payload.entityId !== scope.issueId) return;
    const { action, details } = event.payload;
    if (action !== "issue.comment_deleted" && action !== "issue.comment_cancelled" &&
      action !== "issue.queued_comment_discarded") return;
    const id = details && typeof details === "object" && "commentId" in details ? details.commentId : undefined;
    if (typeof id === "string") setRemovedIds(current => new Set([...current, id]));
  });

  const failureForTask = failure?.key === key ? failure?.error : undefined;
  const requestedForList = listEnabled && (after === undefined || (requestedPage?.key === key && requestedPage.after === after));
  const shouldPrefetch = requestedForList || cursor?.waiting || (prefetchKey === key && after === undefined) ||
    (activeIndex >= 0 && entries.length - activeIndex <= PREFETCH_DISTANCE);

  useEffect(() => {
    if ((!enabled && !listEnabled) || !key || !scope || !issueId || !shouldPrefetch || after === null || failureForTask || request.current) return;
    const timer = setTimeout(() => {
      const controller = new AbortController();
      request.current = controller;
      void issuesApi.listComments(issueId, { order: "desc", limit: PAGE_SIZE, ...(after ? { after } : {}) },
        { signal: controller.signal }).then(async rows => {
        if (request.current !== controller || controller.signal.aborted) return;
        const legacyIds = rows.filter(row => !row.clientRequestId && isDirectComment(row, scope)).map(row => row.id);
        const activity = legacyIds.length ? await activityApi.inputFactsForIssue(issueId, legacyIds, { signal: controller.signal }) : [];
        if (request.current !== controller || controller.signal.aborted) return;
        const sentIds = sentTaskCommentIds(activity, scope);
        const next = getNextIssueCommentPageParam(rows, PAGE_SIZE);
        const nextAfter = next && next !== after ? next : null;
        const live = new Map(liveRows.current.map(row => [row.id, row]));
        setCache(existing => {
          const merged = new Map(existing?.key === key ? existing.rows : undefined);
          for (const row of rows) {
            const current = live.get(row.id);
            merged.set(row.id, current && !("clientStatus" in current && current.clientStatus) ? current : row);
          }
          return { key, after: nextAfter, rows: merged, sentIds: new Set([...(existing?.sentIds ?? []), ...sentIds]), boundary: rows.at(-1) };
        });
      }).catch(error => {
        if (request.current === controller && !controller.signal.aborted) setFailure({ key, error });
      }).finally(() => {
        if (request.current === controller) request.current = null;
      });
    }, PREFETCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [after, enabled, failureForTask, issueId, key, listEnabled, shouldPrefetch]);

  function move(direction: InputHistoryDirection, atEdge: () => boolean): boolean {
    if (!scope || !key || !enabled) return false;
    const browsing = currentPosition.current?.key === key ? currentPosition.current : null;
    if (direction === "compose") {
      if (browsing?.waiting) updatePosition(browsing.id ? { ...browsing, waiting: false } : null);
      return false;
    }
    if (direction === "cancel") {
      if (!browsing && !failureForTask) return false;
      cancel();
      return true;
    }
    if (browsing?.id && !atEdge()) return false;
    const index = browsing?.id ? entries.findIndex(entry => entry.id === browsing.id) : -1;
    if (direction === "newer") {
      if (!browsing) return false;
      const next = entries[index - 1];
      updatePosition(next ? { key, id: next.id, waiting: false } : null);
      return true;
    }

    prefetch();
    if (failureForTask) setFailure(null);
    const next = entries[index + 1];
    if (next) {
      updatePosition({ key, id: next.id, waiting: false });
      return true;
    }
    if (after === null) return Boolean(browsing?.id);
    if (!browsing?.waiting) updatePosition({ key, id: browsing?.id ?? null, waiting: true });
    return true;
  }

  function loadListPage() {
    if (!listEnabled || !key || after === null) return;
    setFailure(null);
    setRequestedPage({ key, after });
  }

  return {
    active, cancel, move, prefetch, error: enabled ? failureForTask : undefined,
    list: listEnabled ? entries : [],
    listError: listEnabled ? failureForTask : undefined,
    listLoading: requestedForList && !failureForTask,
    listStarted: after !== undefined,
    hasOlder: typeof after === "string",
    loadListPage,
  };
}
