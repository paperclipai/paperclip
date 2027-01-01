import { useEffect, useMemo } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ChatShareRecipient, SentChatShareSummary } from "@paperclipai/shared";
import { Check, MessageSquareShare } from "lucide-react";
import { chatSharesApi } from "@/api/chatShares";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { describeError } from "@/api/errors";
import { PageSkeleton } from "@/components/PageSkeleton";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { describeChatShareItems } from "@/lib/inbox";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * "Read", "Not opened yet", or "Read by 1 of 3": how far a share has got
 * among the people it was sent to. An agent has no read state: it gets the
 * share as a message in its chat, so a share to agents only says so.
 */
export function describeSentReadState(
  recipients: ReadonlyArray<Pick<ChatShareRecipient, "readAt"> & { type?: ChatShareRecipient["type"] }>,
): { label: string; allRead: boolean } {
  const people = recipients.filter((recipient) => recipient.type !== "agent");
  if (recipients.length > 0 && people.length === 0) {
    return { label: recipients.length === 1 ? "Sent to its chat" : "Sent to their chats", allRead: false };
  }
  const read = people.filter((recipient) => recipient.readAt !== null).length;
  if (people.length === 0 || read === 0) return { label: "Not opened yet", allRead: false };
  if (read === people.length) return { label: people.length === 1 ? "Read" : "Read by everyone", allRead: true };
  return { label: `Read by ${read} of ${people.length}`, allRead: false };
}

function SentRow({ share, nameOf }: { share: SentChatShareSummary; nameOf: (recipient: Pick<ChatShareRecipient, "type" | "id">) => string }) {
  const state = describeSentReadState(share.recipients);
  const note = share.note?.trim();
  return (
    <li>
      <Link
        to={`/shares/${share.id}`}
        data-sent-share-row={share.id}
        className="flex items-start gap-3 rounded-lg px-3 py-2.5 no-underline text-inherit transition-colors hover:bg-accent/50"
      >
        <MessageSquareShare className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium">
            To {listNames(share.recipients.map((recipient) => nameOf(recipient)))} · {describeChatShareItems(share)}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            <span className="font-mono">{share.issueIdentifier ?? share.issueId.slice(0, 8)}</span>{" "}
            <span className={ANALYTICS_WORK_CONTENT_CLASS}>{share.issueTitle}</span>
          </span>
          {note ? <span className={cn("truncate text-xs text-muted-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>{note}</span> : null}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground">
          <span>{timeAgo(share.createdAt)}</span>
          <span className={cn("inline-flex items-center gap-1", state.allRead && "text-success")}>
            {state.allRead ? <Check className="h-3 w-3" aria-hidden="true" /> : null}
            {state.label}
          </span>
        </span>
      </Link>
    </li>
  );
}

/** What the signed-in person has shared, newest first, with who has opened each one. */
export function ChatSharesSent() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const settingsQuery = useQuery(experimentalSettingsQueryOptions);
  const { data: experimentalSettings, isFetched: settingsFetched } = settingsQuery;
  const sharingEnabled = experimentalSettings?.enableChatSharing === true;

  const sent = useInfiniteQuery({
    queryKey: queryKeys.chatShares.sent(selectedCompanyId ?? "__disabled__"),
    queryFn: ({ pageParam, signal }) => chatSharesApi.listSentPage(selectedCompanyId!, pageParam, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
    enabled: sharingEnabled && !!selectedCompanyId,
  });
  const shares = useMemo(() => {
    const byId = new Map<string, SentChatShareSummary>();
    for (const page of sent.data?.pages ?? []) for (const share of page.shares) if (!byId.has(share.id)) byId.set(share.id, share);
    return [...byId.values()];
  }, [sent.data]);

  const directoryQuery = useQuery(companyUserDirectoryQueryOptions(selectedCompanyId, { enabled: shares.length > 0 }));
  const directory = directoryQuery.data;
  const users = useMemo(() => buildCompanyUserProfileMap(directory?.users), [directory]);
  const needsAgents = shares.some((share) => share.recipients.some((recipient) => recipient.type === "agent"));
  const agentsQuery = useQuery({ ...companyAgentsQuery(selectedCompanyId ?? ""), enabled: !!selectedCompanyId && needsAgents });
  const agents = agentsQuery.data;
  const agentNames = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent.name])), [agents]);
  // A neutral name when the agent is not in the list: the list is also empty
  // for a viewer who may not read agents, so absence does not mean removal.
  const nameOf = (recipient: Pick<ChatShareRecipient, "type" | "id">) =>
    recipient.type === "agent"
      ? agentNames.get(recipient.id) ?? "An agent"
      : users.get(recipient.id)?.label ?? "Someone";

  const waiting = sharingEnabled && !!selectedCompanyId && sent.data === undefined && !sent.error;
  usePageContentReady(settingsFetched && !waiting);
  useEffect(() => {
    setBreadcrumbs([{ label: "Inbox", href: "/inbox" }, { label: "Sent shares" }]);
  }, [setBreadcrumbs]);

  if (!settingsFetched || waiting) return <PageSkeleton variant="list" />;
  // A failed read of the settings is not the same as the feature being off.
  if (experimentalSettings === undefined && settingsQuery.error) {
    return (
      <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
        <p>Unable to load sent shares: {describeError(settingsQuery.error).body}</p>
        <Button variant="outline" size="sm" disabled={settingsQuery.isFetching} onClick={() => void settingsQuery.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!sharingEnabled) return <p className="text-sm text-muted-foreground">Chat sharing is not turned on.</p>;

  return (
    <div className="max-w-3xl space-y-4">
      <h2 className="text-lg font-semibold">Sent shares</h2>
      {sent.error ? (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <p>Unable to load sent shares: {describeError(sent.error).body}</p>
          <Button variant="outline" size="sm" onClick={() => void sent.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {shares.length > 0 && directoryQuery.error && !directory ? (
        <div role="alert" data-testid="sent-shares-people-error" className="flex items-center gap-2 text-sm text-destructive">
          <p>Unable to load people's names: {describeError(directoryQuery.error).body}</p>
          <Button variant="outline" size="sm" disabled={directoryQuery.isFetching} onClick={() => void directoryQuery.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {needsAgents && agentsQuery.error && !agents ? (
        <div role="alert" data-testid="sent-shares-agents-error" className="flex items-center gap-2 text-sm text-destructive">
          <p>Unable to load agent names: {describeError(agentsQuery.error).body}</p>
          <Button variant="outline" size="sm" disabled={agentsQuery.isFetching} onClick={() => void agentsQuery.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {shares.length > 0 ? (
        <ul className="flex list-none flex-col p-0">
          {shares.map((share) => (
            <SentRow key={share.id} share={share} nameOf={nameOf} />
          ))}
        </ul>
      ) : sent.error ? null : (
        <p className="text-sm text-muted-foreground">
          Nothing shared yet. Select messages in a task or agent chat and choose Share to send them to someone.
        </p>
      )}
      {sent.hasNextPage ? (
        <div className="flex justify-center">
          <Button variant="ghost" size="sm" disabled={sent.isFetchingNextPage} onClick={() => void sent.fetchNextPage()}>
            {sent.isFetchingNextPage ? "Loading…" : "Show more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
