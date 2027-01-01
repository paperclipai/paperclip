import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DirectChatMessage } from "@paperclipai/shared";
import { DIRECT_CHAT_MAX_MESSAGE_LENGTH } from "@paperclipai/shared";
import { MessageSquareShare, SendHorizontal } from "lucide-react";
import { describeError } from "@/api/errors";
import { experimentalSettingsQueryOptions, useAccountSessionQuery } from "@/api/companies-query";
import { directChatsApi } from "@/api/directChats";
import { ChatShareItems, chatShareSourceTaskPath } from "@/components/chat-sharing/ChatShareItems";
import { Identity } from "@/components/Identity";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useComposerSubmit } from "@/hooks/useComposerSubmitKey";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { buildCompanyUserProfileMap, type CompanyUserProfile } from "@/lib/company-members";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { describeChatShareItems } from "@/lib/inbox";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams, useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";

function SharedInChat({
  message,
  users,
  agentById,
}: {
  message: DirectChatMessage;
  users: ReadonlyMap<string, CompanyUserProfile>;
  agentById: ReadonlyMap<string, { id: string; name: string }>;
}) {
  const share = message.share;
  if (!share) {
    return (
      <p className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground" data-testid="direct-chat-share-unavailable">
        Shared messages that you can no longer open.
      </p>
    );
  }
  const note = share.note?.trim();
  return (
    <div className="w-full space-y-3 rounded-lg border border-border p-3" data-testid="direct-chat-share">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <MessageSquareShare className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="shrink-0 font-medium">
          Shared {describeChatShareItems({
            messageCount: share.items.filter((item) => item.type === "comment").length,
            artifactCount: share.items.filter((item) => item.type !== "comment").length,
          })}
        </span>
        <Link to={chatShareSourceTaskPath(share)} className="min-w-0 truncate text-xs text-muted-foreground hover:text-foreground">
          <span className="mr-1.5 font-mono">{share.issueIdentifier ?? share.issueId.slice(0, 8)}</span>
          <span className={ANALYTICS_WORK_CONTENT_CLASS}>{share.issueTitle}</span>
        </Link>
      </div>
      {note ? <p className={cn("whitespace-pre-wrap break-words text-sm", ANALYTICS_WORK_CONTENT_CLASS)}>{note}</p> : null}
      <ChatShareItems items={share.items} users={users} agentById={agentById} />
    </div>
  );
}

function subscribeToVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/**
 * The message composer of a conversation. It holds the draft itself, so a key
 * press renders this form and not the messages above it.
 */
function DirectChatComposer({
  companyId,
  otherUserId,
  otherName,
  enabled,
}: {
  companyId: string;
  otherUserId: string;
  otherName: string;
  enabled: boolean;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  // One id per submitted text, so a retry after a lost response does not send
  // the message twice, and an edited retry is a new message.
  const submittedRef = useRef<{ body: string; id: string } | null>(null);
  const send = useMutation({
    mutationFn: (body: string) => {
      if (submittedRef.current?.body !== body) submittedRef.current = { body, id: createUuid() };
      return directChatsApi.send(companyId, otherUserId, { body, clientRequestId: submittedRef.current.id });
    },
    onSuccess: (_message, body) => {
      if (submittedRef.current?.body === body) submittedRef.current = null;
      // Text typed while the message was on its way stays in the composer.
      setDraft((current) => (current.trim() === body ? "" : current));
      void queryClient.invalidateQueries({ queryKey: queryKeys.directChats.all(companyId) });
    },
  });
  const text = draft.trim();
  const canSend = enabled && text.length > 0 && text.length <= DIRECT_CHAT_MAX_MESSAGE_LENGTH && !send.isPending;
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (canSend) send.mutate(text);
  };
  // The person's own send shortcut; on a phone, Return adds a line.
  const sendKey = useComposerSubmit(() => submit());
  return (
    <form
      onSubmit={submit}
      className="mobile-nav-composer sticky bottom-(--tc-composer-bottom) z-20 flex shrink-0 flex-col gap-2 border-t border-border bg-background py-3 md:static"
    >
      {send.error ? (
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t send the message. {describeError(send.error).body}
        </p>
      ) : null}
      <div className="flex items-end gap-2">
        <Textarea
          aria-label={`Message ${otherName}`}
          placeholder={`Message ${otherName}`}
          value={draft}
          rows={1}
          maxLength={DIRECT_CHAT_MAX_MESSAGE_LENGTH}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={sendKey.onKeyDown}
          className="max-h-40 min-h-9 flex-1 resize-none"
        />
        <Button
          type="submit"
          size="icon"
          aria-label="Send message"
          title={`Send (${sendKey.shortcutLabel})`}
          disabled={!canSend}
        >
          <SendHorizontal className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </form>
  );
}

/** One conversation per mount: a draft, its retry id and the read state never follow the viewer to another person. */
export function DirectChat() {
  const { userId } = useParams<{ userId: string }>();
  const { selectedCompanyId } = useCompany();
  return <DirectChatConversation key={`${selectedCompanyId ?? ""}:${userId ?? ""}`} />;
}

function DirectChatConversation() {
  const { userId: otherUserId } = useParams<{ userId: string }>();
  const [searchParams] = useSearchParams();
  const focusShareId = searchParams.get("share");
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const companyId = selectedCompanyId ?? "";

  const settingsQuery = useQuery(experimentalSettingsQueryOptions);
  const settingsSettled = settingsQuery.data !== undefined || settingsQuery.isError;
  const enabled = settingsQuery.data?.enableChatSharing === true && !!selectedCompanyId && !!otherUserId;

  const { data: session } = useAccountSessionQuery();
  const currentUserId = session?.user.id ?? session?.session.userId ?? null;
  const directoryQuery = useQuery(companyUserDirectoryQueryOptions(selectedCompanyId, { enabled }));
  const directory = directoryQuery.data;
  const users = useMemo(() => buildCompanyUserProfileMap(directory?.users), [directory]);
  const other = otherUserId ? users.get(otherUserId) : undefined;
  // Missing from a loaded directory means the person has left; their history stays readable.
  const otherName = other?.label ?? (directory ? "Former teammate" : "Teammate");

  const thread = useInfiniteQuery({
    queryKey: queryKeys.directChats.thread(companyId, otherUserId ?? ""),
    // The signal stops the request when the viewer moves to another person.
    queryFn: ({ pageParam, signal }) => directChatsApi.getThread(companyId, otherUserId!, pageParam, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
  // Pages arrive newest first; each page is oldest first. An id can repeat at a page edge.
  const messages = useMemo(() => {
    const seen = new Set<string>();
    return [...(thread.data?.pages ?? [])]
      .reverse()
      .flatMap((page) => page.messages)
      .filter((message) => (seen.has(message.id) ? false : (seen.add(message.id), true)));
  }, [thread.data]);
  const needsAgents = messages.some((message) => message.share?.items.some((item) => item.snapshot.authorAgentId));
  const agentsQuery = useQuery({ ...companyAgentsQuery(companyId), enabled: enabled && needsAgents });
  const agents = agentsQuery.data;
  // Names fall back to placeholders when a lookup fails; each failure is shown with a retry.
  const nameLookupFailures = [
    directoryQuery.error && !directory ? { key: "people", action: "load people's names", query: directoryQuery } : null,
    needsAgents && agentsQuery.error && !agents ? { key: "agents", action: "load agent names", query: agentsQuery } : null,
  ].filter((failure) => failure !== null);
  // One lookup for the thread; the composer re-renders the page on each key press.
  const agentById = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent])), [agents]);

  useEffect(() => {
    setBreadcrumbs([{ label: "Chat", href: "/chats" }, { label: otherName }]);
  }, [setBreadcrumbs, otherName]);
  usePageContentReady(!otherUserId || (settingsSettled && (!enabled || thread.data !== undefined || !!thread.error)));

  // Reading the conversation reads it on the server, which also reads the
  // shares in it, so the Inbox row and the sidebar count follow from a refetch.
  // Every visit reads once, whoever wrote last: an older share from the other
  // person can wait under the viewer's own newest message.
  const newestId = messages.at(-1)?.id ?? null;
  const newestAt = messages.at(-1)?.createdAt ?? null;
  const newestFromOther = messages.at(-1)?.authorUserId !== currentUserId;
  // Read up to the newest message on screen, so one that arrives while the
  // request is on its way stays unread. A failure is shown with a retry.
  const markRead = useMutation({
    mutationFn: (through: string) => directChatsApi.markRead(companyId, otherUserId!, through),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.directChats.list(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.received(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
    },
  });
  const sendRead = markRead.mutate;
  const markedRef = useRef<string | null>(null);
  // Whether the end of the conversation is on screen, or close to it. A
  // reader who has scrolled up to older messages keeps their place when a
  // new message arrives, and that message stays unread until they reach it.
  const atEndRef = useRef(true);
  const [atEnd, setAtEnd] = useState(true);
  // A conversation opened in a background tab is not read until the reader comes to it.
  const visible = useSyncExternalStore(subscribeToVisibility, () => document.visibilityState !== "hidden");
  useEffect(() => {
    if (!visible) return;
    if (!enabled || !newestId || !newestAt || !currentUserId || markedRef.current === newestId) return;
    if (!newestFromOther && markedRef.current !== null) return;
    // After the visit's first read, a message is read once the reader is at the end.
    if (markedRef.current !== null && !atEnd) return;
    markedRef.current = newestId;
    sendRead(newestAt);
  }, [enabled, newestId, newestAt, newestFromOther, currentUserId, sendRead, atEnd, visible]);

  // Opens at the share the Inbox row pointed to, loading earlier messages
  // until it is on the page; otherwise stays at the newest message.
  const endRef = useRef<HTMLDivElement | null>(null);
  const jumpedShareRef = useRef<string | null>(null);
  // The share the link named, when the conversation does not hold it: a share
  // older than conversations, or one sent another way. Its own page still opens it.
  const [missingShareId, setMissingShareId] = useState<string | null>(null);
  // Only the share the link names now can be missing: a notice from an
  // earlier link must not stay after the link changes.
  const shareMissing = !!missingShareId && missingShareId === focusShareId;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = thread;
  // A failed request for earlier messages stops the search; the retry below restarts it.
  const earlierError = thread.isFetchNextPageError ? thread.error : null;
  // A refresh that failed after messages were loaded: the messages stay, with
  // a notice that they may be out of date.
  const refreshError = thread.error && thread.data && !thread.isFetchNextPageError ? thread.error : null;
  const oldestId = messages[0]?.id ?? null;
  const seeking = !!focusShareId && jumpedShareRef.current !== focusShareId;
  useEffect(() => {
    if (!newestId || !focusShareId || jumpedShareRef.current === focusShareId) return;
    const target = document.getElementById(`direct-chat-share-${focusShareId}`);
    if (target) {
      jumpedShareRef.current = focusShareId;
      setMissingShareId(null);
      target.scrollIntoView({ block: "start" });
    } else if (hasNextPage) {
      if (!isFetchingNextPage && !earlierError) void fetchNextPage();
    } else {
      // Not in this conversation: stay at the newest message and offer the share's own page.
      jumpedShareRef.current = focusShareId;
      setMissingShareId(focusShareId);
      endRef.current?.scrollIntoView({ block: "end" });
    }
  }, [newestId, oldestId, focusShareId, hasNextPage, isFetchingNextPage, fetchNextPage, earlierError]);
  const hasThread = thread.data !== undefined;
  useEffect(() => {
    const end = endRef.current;
    if (!hasThread || !end || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        atEndRef.current = entry.isIntersecting;
        setAtEnd(entry.isIntersecting);
      },
      { rootMargin: "0px 0px 160px 0px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [hasThread]);
  const openedRef = useRef(false);
  useEffect(() => {
    if (!newestId || seeking) return;
    const opening = !openedRef.current;
    openedRef.current = true;
    // Opening the conversation, the reader's own message, and a message that
    // arrives while the end is on screen scroll to the end. Finishing a jump does not.
    if (opening || atEndRef.current || !newestFromOther) endRef.current?.scrollIntoView({ block: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestId]);

  const notFound = <p className="text-sm text-muted-foreground">Conversation not found.</p>;
  if (!otherUserId) return notFound;
  if (!settingsSettled) return <p role="status" className="text-sm text-muted-foreground">Loading conversation…</p>;
  // A failed settings read is not "off": say so, with a retry, before deciding the page does not exist.
  if (settingsQuery.error && settingsQuery.data === undefined) {
    return (
      <QueryErrorState
        size="page"
        error={settingsQuery.error}
        action="load this conversation"
        onRetry={() => void settingsQuery.refetch()}
        retrying={settingsQuery.isFetching}
      />
    );
  }
  if (!enabled) return notFound;
  if (thread.error && !thread.data) {
    return (
      <QueryErrorState
        size="page"
        error={thread.error}
        action="load this conversation"
        onRetry={() => void thread.refetch()}
        retrying={thread.isFetching}
      />
    );
  }
  if (!thread.data) return <p role="status" className="text-sm text-muted-foreground">Loading conversation…</p>;

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col" data-testid="direct-chat">
      <header className="flex shrink-0 items-center gap-2 border-b border-border py-3">
        <Identity name={otherName} avatarUrl={other?.image} />
      </header>
      {nameLookupFailures.map((failure) => (
        <QueryErrorState
          key={failure.key}
          size="inline"
          className="shrink-0 pt-2"
          error={failure.query.error}
          action={failure.action}
          onRetry={() => void failure.query.refetch()}
          retrying={failure.query.isFetching}
        />
      ))}
      {shareMissing ? (
        <p role="status" className="shrink-0 pt-2 text-sm text-muted-foreground" data-testid="direct-chat-missing-share">
          The shared messages you opened are not in this conversation.{" "}
          <Link to={`/shares/${encodeURIComponent(missingShareId)}`} className="text-info underline">Open the shared messages</Link>
        </p>
      ) : null}
      {refreshError ? (
        <QueryErrorState
          size="inline"
          className="shrink-0 pt-2"
          error={refreshError}
          action="refresh this conversation"
          onRetry={() => void thread.refetch()}
          retrying={thread.isFetching}
        />
      ) : null}
      {markRead.error && newestAt ? (
        <QueryErrorState
          size="inline"
          className="shrink-0 pt-2"
          error={markRead.error}
          action="mark this conversation as read"
          onRetry={() => sendRead(newestAt)}
          retrying={markRead.isPending}
        />
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto py-4 scrollbar-auto-hide">
        {earlierError ? (
          <QueryErrorState
            size="inline"
            className="self-center"
            error={earlierError}
            action="load earlier messages"
            onRetry={() => void thread.fetchNextPage()}
            retrying={thread.isFetchingNextPage}
          />
        ) : thread.hasNextPage ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="self-center"
            disabled={thread.isFetchingNextPage}
            onClick={() => void thread.fetchNextPage()}
          >
            {thread.isFetchingNextPage ? "Loading…" : "Show earlier messages"}
          </Button>
        ) : null}
        {messages.length === 0 ? (
          <p className="m-auto max-w-sm text-center text-sm text-muted-foreground">
            No messages yet. Write to {otherName}, or share messages from a chat and they will appear here.
          </p>
        ) : null}
        {messages.map((message) => {
          const mine = message.authorUserId === currentUserId;
          const body = message.body?.trim();
          return (
            <div
              key={message.id}
              id={message.shareId ? `direct-chat-share-${message.shareId}` : undefined}
              data-direct-chat-message={mine ? "mine" : "theirs"}
              className={cn("flex flex-col gap-1", mine ? "items-end" : "items-start")}
            >
              <span className="flex items-baseline gap-2 text-xs text-muted-foreground">
                {mine ? null : <span className="font-medium text-foreground">{otherName}</span>}
                <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString()}</time>
              </span>
              {message.shareId ? (
                <div className="w-full max-w-(--pct-85)">
                  <SharedInChat message={message} users={users} agentById={agentById} />
                </div>
              ) : null}
              {body ? (
                <p
                  className={cn(
                    "max-w-(--pct-85) whitespace-pre-wrap break-words text-sm",
                    ANALYTICS_WORK_CONTENT_CLASS,
                    mine ? "rounded-2xl bg-(--liveness-blue) px-3.5 py-2 text-white" : "text-foreground",
                  )}
                >
                  {body}
                </p>
              ) : null}
            </div>
          );
        })}
        {/* On a phone the page scrolls under the pinned composer and the navigation. */}
        <div ref={endRef} aria-hidden="true" className="scroll-mb-40 md:scroll-mb-0" />
      </div>
      <DirectChatComposer companyId={companyId} otherUserId={otherUserId} otherName={otherName} enabled={enabled} />
    </div>
  );
}
