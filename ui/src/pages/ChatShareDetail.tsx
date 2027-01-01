import { useEffect, useMemo, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatShareItem, ReceivedChatShare } from "@paperclipai/shared";
import { MessageSquareShare, Paperclip } from "lucide-react";
import { chatSharesApi } from "@/api/chatShares";
import { experimentalSettingsQueryOptions, useAccountSessionQuery } from "@/api/companies-query";
import { AgentIdentity } from "@/components/AgentIdentity";
import { resolveSharedMessageImageSrc } from "@/components/chat-sharing/share-image-src";
import { Identity } from "@/components/Identity";
import { MarkdownBody } from "@/components/MarkdownBody";
import { PageSkeleton } from "@/components/PageSkeleton";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "@/components/QueryView";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { buildCompanyUserProfileMap, type CompanyUserProfile } from "@/lib/company-members";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { describeChatShareItems } from "@/lib/inbox";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { cn } from "@/lib/utils";

type AgentRef = { id: string; name: string };

/** The task the share came from; opens at the first shared message when there is one. */
export function chatShareSourceTaskPath(share: Pick<ReceivedChatShare, "issueId" | "issueIdentifier" | "items">): string {
  const first = share.items[0];
  const anchor = first?.type === "comment" ? `#comment-${first.sourceId}` : "";
  return `/issues/${share.issueIdentifier ?? share.issueId}${anchor}`;
}

function SharedComment({
  item,
  users,
  agents,
}: {
  item: ChatShareItem;
  users: ReadonlyMap<string, CompanyUserProfile>;
  agents: ReadonlyArray<AgentRef>;
}) {
  const { snapshot } = item;
  const agentId = snapshot.authorAgentId;
  const user = snapshot.authorUserId ? users.get(snapshot.authorUserId) : undefined;
  return (
    <div className="border border-border/60 rounded-md p-3" data-chat-share-item={item.type}>
      <div className="flex items-center justify-between gap-2 mb-1">
        {agentId ? (
          <AgentIdentity agent={agents.find((agent) => agent.id === agentId) ?? { id: agentId, name: "Agent" }} size="sm" />
        ) : (
          <Identity name={user?.label ?? "User"} avatarUrl={user?.image} size="sm" />
        )}
        {snapshot.createdAt ? (
          <span className="shrink-0 text-xs text-muted-foreground">{new Date(snapshot.createdAt).toLocaleString()}</span>
        ) : null}
      </div>
      <MarkdownBody className={cn("text-sm", ANALYTICS_WORK_CONTENT_CLASS)} resolveImageSrc={resolveSharedMessageImageSrc}>
        {snapshot.body ?? ""}
      </MarkdownBody>
      {snapshot.attachments.length > 0 ? (
        <ul className="mt-2 space-y-1" aria-label="Attachments">
          {snapshot.attachments.map((attachment, index) => (
            <li key={`${attachment.name}:${index}`} className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{attachment.name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function SharedArtifact({ item }: { item: ChatShareItem }) {
  return (
    <div
      className="flex min-w-0 items-center gap-2 border border-border/60 rounded-md px-3 py-2 text-sm"
      data-chat-share-item={item.type}
    >
      <span className={cn("min-w-0 truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{item.snapshot.title ?? "Untitled"}</span>
      {item.snapshot.detail ? <span className="shrink-0 text-xs text-muted-foreground">{item.snapshot.detail}</span> : null}
    </div>
  );
}

export function ChatShareDetail() {
  const { shareId } = useParams<{ shareId: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();

  // The share is only requested while Chat sharing is on. The setting comes
  // from the query the shell already loads, so this adds no request.
  const settingsQuery = useQuery(experimentalSettingsQueryOptions);
  const settingsSettled = settingsQuery.data !== undefined || settingsQuery.isError;
  const sharingEnabled = settingsQuery.data?.enableChatSharing === true;

  const shareQuery = useQuery({
    queryKey: queryKeys.chatShares.detail(selectedCompanyId ?? "", shareId ?? ""),
    queryFn: ({ signal }) => chatSharesApi.get(selectedCompanyId!, shareId!, { signal }),
    enabled: sharingEnabled && !!selectedCompanyId && !!shareId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const { data: share } = shareQuery;
  const sessionQuery = useAccountSessionQuery();
  const session = sessionQuery.data;
  const currentUserId = session?.user.id ?? session?.session.userId ?? null;
  const sentByMe = !!share && !!currentUserId && share.createdByUserId === currentUserId;
  const shareView = useQueryView(shareQuery);

  const directoryQuery = useQuery(companyUserDirectoryQueryOptions(selectedCompanyId, { enabled: !!share }));
  const directory = directoryQuery.data;
  const users = useMemo(() => buildCompanyUserProfileMap(directory?.users), [directory]);
  const needsAgents = !!share?.items.some((item) => item.snapshot.authorAgentId);
  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId ?? ""),
    enabled: !!selectedCompanyId && needsAgents,
  });
  const agents = agentsQuery.data;

  const waitingForShare = sharingEnabled && !!selectedCompanyId && !isQueryViewSettled(shareView.kind);
  usePageContentReady(!shareId || (settingsSettled && !waitingForShare));

  useEffect(() => {
    setBreadcrumbs(
      sentByMe
        ? [{ label: "Inbox", href: "/inbox" }, { label: "Sent shares", href: "/shares" }, { label: "Shared messages" }]
        : [{ label: "Inbox", href: "/inbox" }, { label: "Shared messages" }],
    );
  }, [setBreadcrumbs, sentByMe]);

  // Opening a share reads it. The server holds the read state, so the Inbox
  // row and the sidebar count follow from a refetch. A failure is shown on
  // the page with a retry; the share stays unread until one succeeds.
  const markRead = useMutation({
    mutationFn: (target: { companyId: string; shareId: string }) => chatSharesApi.markRead(target.companyId, target.shareId),
    onSuccess: ({ readAt }, { companyId, shareId: readShareId }) => {
      queryClient.setQueryData<ReceivedChatShare>(queryKeys.chatShares.detail(companyId, readShareId), (current) =>
        current ? { ...current, readAt } : current);
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.received(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
    },
  });
  const sendRead = markRead.mutate;
  // Opening happens once per share on this page, whether or not the share was
  // unread then. A share marked unread elsewhere while this page stays open
  // arrives here unread again, and that choice is kept.
  //
  // The opening is taken from what the server says now, not from a saved copy
  // that a refresh is about to replace: a share marked unread while this page
  // was closed still has its old read time saved here.
  const shareIsCurrent = sharingEnabled
    && !shareQuery.isFetching
    && (shareQuery.isFetchedAfterMount || !shareQuery.isStale)
    && !shareQuery.isError;
  const openedShareRef = useRef<string | null>(null);
  useEffect(() => {
    if (!share || !selectedCompanyId || !shareIsCurrent) return;
    // The sender can open a share without being one of its recipients; there is nothing of theirs to mark.
    if (!currentUserId || !share.recipients.some((recipient) => recipient.type === "user" && recipient.id === currentUserId)) return;
    if (openedShareRef.current === share.id) return;
    openedShareRef.current = share.id;
    if (share.readAt !== null) return;
    sendRead({ companyId: selectedCompanyId, shareId: share.id });
  }, [share, selectedCompanyId, shareIsCurrent, currentUserId, sendRead]);

  const notFound = <p className="text-sm text-muted-foreground">Shared messages not found.</p>;
  if (!shareId) return notFound;
  if (!settingsSettled || waitingForShare) return <PageSkeleton variant="detail" />;
  // A failed read of the settings is not the same as the feature being off.
  if (settingsQuery.data === undefined && settingsQuery.error) {
    return (
      <QueryErrorState
        size="page"
        error={settingsQuery.error}
        action="load these shared messages"
        onRetry={() => void settingsQuery.refetch()}
        retrying={settingsQuery.isFetching}
      />
    );
  }
  if (!sharingEnabled) return notFound;
  if (shareView.kind === "error") {
    if (shareView.errorKind === "not_found") return notFound;
    return (
      <QueryErrorState
        size="page"
        error={shareView.error}
        action="load these shared messages"
        onRetry={shareView.retry}
        retrying={shareView.isFetching}
      />
    );
  }
  if (!share) return notFound;

  const sender = users.get(share.createdByUserId);
  const note = share.note?.trim();

  return (
    <div className="space-y-6 max-w-3xl">
      {/* The messages stay; a failed lookup of names is said, with a retry. */}
      {/* Without the viewer, the share cannot be marked read and the sender's view of who read it is not shown. */}
      {sessionQuery.error && session === undefined ? (
        <QueryErrorState
          size="inline"
          error={sessionQuery.error}
          action="check who is signed in"
          onRetry={() => void sessionQuery.refetch()}
          retrying={sessionQuery.isFetching}
        />
      ) : null}
      {directoryQuery.error && !directory ? (
        <QueryErrorState
          size="inline"
          error={directoryQuery.error}
          action="load people's names"
          onRetry={() => void directoryQuery.refetch()}
          retrying={directoryQuery.isFetching}
        />
      ) : null}
      {needsAgents && agentsQuery.error && !agents ? (
        <QueryErrorState
          size="inline"
          error={agentsQuery.error}
          action="load agent names"
          onRetry={() => void agentsQuery.refetch()}
          retrying={agentsQuery.isFetching}
        />
      ) : null}
      {markRead.error && share ? (
        <QueryErrorState
          size="inline"
          error={markRead.error}
          action="mark this share as read"
          onRetry={() => selectedCompanyId && sendRead({ companyId: selectedCompanyId, shareId: share.id })}
          retrying={markRead.isPending}
        />
      ) : null}
      <div className="border border-border rounded-lg p-4 space-y-3">
        <div className="flex items-center gap-2">
          <MessageSquareShare className="h-5 w-5 text-muted-foreground shrink-0" aria-hidden="true" />
          <h2 className="text-lg font-semibold">Shared messages</h2>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-muted-foreground text-xs">Shared by</span>
          <Identity name={sender?.label ?? "User"} avatarUrl={sender?.image} size="sm" />
          <span className="text-xs text-muted-foreground">{new Date(share.createdAt).toLocaleString()}</span>
        </div>
        {note ? (
          <p className={cn("text-sm whitespace-pre-wrap break-words", ANALYTICS_WORK_CONTENT_CLASS)}>{note}</p>
        ) : null}
        {sentByMe ? (
          <ul data-testid="chat-share-recipients" className="flex list-none flex-col gap-1 p-0 pt-2 border-t border-border/60">
            {share.recipients.map((recipient) => (
              <li key={`${recipient.type}:${recipient.id}`} className="flex items-center justify-between gap-2 text-xs">
                <Identity name={users.get(recipient.id)?.label ?? "Someone"} avatarUrl={users.get(recipient.id)?.image} size="sm" />
                <span className="text-muted-foreground">
                  {recipient.readAt ? `Read ${new Date(recipient.readAt).toLocaleString()}` : "Not opened yet"}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="pt-2 border-t border-border/60">
          <p className="text-xs text-muted-foreground mb-1.5">From task</p>
          <Link
            to={chatShareSourceTaskPath(share)}
            className="block text-xs rounded border border-border/70 px-2 py-1.5 hover:bg-accent/20"
          >
            <span className="font-mono text-muted-foreground mr-2">
              {share.issueIdentifier ?? share.issueId.slice(0, 8)}
            </span>
            <span className={ANALYTICS_WORK_CONTENT_CLASS}>{share.issueTitle}</span>
          </Link>
        </div>
      </div>

      <div className="border border-border rounded-lg p-4 space-y-3">
        <h3 className="text-sm font-medium">{describeChatShareItems({ messageCount: share.items.filter((item) => item.type === "comment").length, artifactCount: share.items.filter((item) => item.type !== "comment").length })}</h3>
        <div className="space-y-2">
          {share.items.map((item) =>
            item.type === "comment" ? (
              <SharedComment key={item.id} item={item} users={users} agents={agents ?? []} />
            ) : (
              <SharedArtifact key={item.id} item={item} />
            ),
          )}
        </div>
      </div>
    </div>
  );
}
