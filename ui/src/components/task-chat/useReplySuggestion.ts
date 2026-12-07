import type { AuthSession, InstanceExperimentalSettings, Issue, IssueComment, IssueQueuedCommentQueue, IssueRecentComments } from "@paperclipai/shared";
import { hashKey, QueryClientContext, QueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useRef, useState, useSyncExternalStore } from "react";
import { useResolvedViewerId } from "@/hooks/useResolvedViewerId";
import { bindAccount } from "@/lib/account-scope";
import type { RecentIssueRunWindow } from "@/lib/issue-chat-history-queries";
import { queryKeys } from "@/lib/queryKeys";
import {
  findInputSuggestion,
  hasConfirmedClearInputSuggestionInteractions,
  inputSuggestionGeneration,
  readConfirmedSuggestionData,
  type InputSuggestionReads,
} from "./input-suggestion-source";
import { dismissTouchSuggestion, isTouchSuggestionDismissed, touchSuggestionDismissalKey } from "./touch-suggestion-dismissal";

const noop = () => {};
const getUnavailable = () => null;
const touchDismissed = new WeakMap<QueryClient, Map<string, ReturnType<typeof bindAccount>>>();
let detachedClient: QueryClient | undefined;

export function useReplySuggestion(
  reads: InputSuggestionReads | undefined,
  enabled: boolean,
  draftOwner: string | undefined,
  hasDraft: () => boolean,
  fill: (text: string) => void,
  touch = false,
) {
  const client = useContext(QueryClientContext);
  if (!client) detachedClient ??= new QueryClient();
  const editorRef = useRef<HTMLElement | null>(null);
  const composing = useRef(false);
  const [focused, setFocused] = useState(false);
  const [, setDraftRevision] = useState(0);
  const refreshDraft = useCallback(() => setDraftRevision(revision => revision + 1), []);
  const [composition, setComposition] = useState(false);
  const [ignored, setIgnored] = useState<{ sourceId: string; account: ReturnType<typeof bindAccount> } | null>(null);
  const account = client && reads ? bindAccount(client) : null;
  const viewer = useResolvedViewerId({ client: client ?? detachedClient, enabled: false });
  const acknowledgedKeys = reads ? [...new Set([reads.issueId, reads.interactionIssueRef])]
    .map(queryKeys.issues.acknowledgedComments) : [];
  const queueKey = reads ? queryKeys.issues.queuedComments(reads.issueId) : undefined;
  const settingsKey = queryKeys.instance.experimentalSettings;
  const watched = reads && enabled ? [
    settingsKey, queryKeys.auth.session, queryKeys.health, reads.commentKey, reads.detailKey, reads.runsKey,
    reads.liveKey, reads.activeKey, queueKey, queryKeys.issues.interactions(reads.interactionIssueRef),
    ...acknowledgedKeys,
  ].flatMap(key => key ? [hashKey(key)] : []).join("\n") : undefined;
  const subscribe = useCallback((notify: () => void) => {
    if (!client || !watched) return noop;
    const keys = new Set(watched.split("\n"));
    return client.getQueryCache().subscribe(({ query, type }) => {
      if ((type === "updated" || type === "removed") && keys.has(query.queryHash)) notify();
    });
  }, [client, watched]);

  function readSuggestion() {
    if (!client || !reads || !queueKey || !enabled || !viewer.loaded || !viewer.userId ||
        viewer.userId !== draftOwner || !account?.isCurrentAccount() ||
        readConfirmedSuggestionData<InstanceExperimentalSettings>(client, settingsKey)?.enableReplySuggestions !== true ||
        !hasConfirmedClearInputSuggestionInteractions(client, reads.interactionIssueRef)) return null;
    const session = readConfirmedSuggestionData<AuthSession>(client, queryKeys.auth.session);
    const principal = session?.user?.id ?? session?.session?.userId;
    if (principal !== viewer.userId || (session?.session?.userId && session.session.userId !== principal)) return null;
    const issue = readConfirmedSuggestionData<Issue>(client, reads.detailKey);
    const queue = readConfirmedSuggestionData<IssueQueuedCommentQueue>(client, queueKey);
    const live = readConfirmedSuggestionData<unknown[]>(client, reads.liveKey);
    const window = readConfirmedSuggestionData<RecentIssueRunWindow>(client, reads.runsKey);
    const recent = readConfirmedSuggestionData<IssueRecentComments>(client, reads.commentKey);
    if (!issue || issue.id !== reads.issueId || issue.companyId !== reads.companyId ||
        !Array.isArray(queue?.entries) || queue.entries.length || !Array.isArray(live) || live.length ||
        (issue.executionRunId || issue.status === "in_progress") && !reads.activeKey ||
        reads.activeKey && readConfirmedSuggestionData(client, reads.activeKey) !== null ||
        !Array.isArray(window?.recentRuns) || !Array.isArray(recent?.comments) || typeof recent.hasMore !== "boolean" ||
        acknowledgedKeys.some(key => client.getQueryData<IssueComment[]>(key)?.some(comment => comment.authorUserId === viewer.userId))) return null;
    const generation = inputSuggestionGeneration(issue);
    if (generation === undefined) return null;
    const scope = { issueId: issue.id, companyId: issue.companyId, viewerId: viewer.userId, generation };
    const candidate = findInputSuggestion(scope, recent.comments, window.recentRuns, recent.hasMore);
    if (!candidate) return null;
    return {
      text: candidate.text,
      sourceId: JSON.stringify([scope, candidate.sourceId]),
      sourceIdentity: candidate.sourceId,
      dismissalKey: touchSuggestionDismissalKey(scope),
    };
  }

  const snapshot = useSyncExternalStore(subscribe, () => {
    if ((!touch && !focused) || composition) return null;
    const candidate = readSuggestion();
    return candidate ? JSON.stringify(candidate) : null;
  }, getUnavailable);
  const suggestion = snapshot ? JSON.parse(snapshot) as NonNullable<ReturnType<typeof readSuggestion>> : null;
  const visible = suggestion && !hasDraft() &&
    !(ignored?.sourceId === suggestion.sourceId && ignored.account.isCurrentAccount()) &&
    !(touch && (isTouchSuggestionDismissed(suggestion.dismissalKey, suggestion.sourceIdentity) ||
      client && touchDismissed.get(client)?.get(suggestion.sourceId)?.isCurrentAccount())) ? suggestion : null;
  return {
    suggestion: visible,
    refreshDraft,
    focus(target: EventTarget) {
      if (!(target instanceof HTMLElement) || !target.isContentEditable) return;
      editorRef.current = target;
      setFocused(true);
    },
    blur(target: EventTarget) {
      if (target !== editorRef.current) return;
      editorRef.current = null;
      setFocused(false);
      composing.current = false;
      setComposition(false);
    },
    compose(value: boolean) {
      composing.current = value;
      setComposition(value);
    },
    apply(action: "fill" | "dismiss") {
      const editor = editorRef.current;
      if (!account || !visible || (!touch && (!editor || editor.ownerDocument.activeElement !== editor)) ||
        composing.current || hasDraft()) return false;
      const confirmed = readSuggestion();
      if (confirmed?.sourceId !== visible.sourceId || confirmed.text !== visible.text ||
          (touch && isTouchSuggestionDismissed(confirmed.dismissalKey, confirmed.sourceIdentity))) return false;
      if (touch && action === "dismiss") dismissTouchSuggestion(confirmed.dismissalKey, confirmed.sourceIdentity);
      if (action === "fill") fill(confirmed.text);
      if (touch && client) {
        const dismissed = touchDismissed.get(client) ?? new Map<string, ReturnType<typeof bindAccount>>();
        dismissed.set(confirmed.sourceId, account);
        touchDismissed.set(client, dismissed);
      }
      setIgnored({ sourceId: confirmed.sourceId, account });
      return true;
    },
  };
}
