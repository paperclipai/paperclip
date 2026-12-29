import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccountSessionQuery } from "@/api/companies-query";
import { directChatsApi } from "@/api/directChats";
import { olderDirectChatsCursor } from "@/lib/direct-chat-pages";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { QueryErrorState } from "@/components/QueryView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useChatSharingEnabled } from "@/hooks/useChatSharingEnabled";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { cn } from "@/lib/utils";
import { directChatPath } from "@/lib/direct-chat-path";
import { directChatListQueryOptions, directChatUnreadCountQueryOptions } from "@/lib/directChatsQuery";

/** The name shown for a person who is no longer in the company directory. */
export const FORMER_TEAMMATE = "Former teammate";

export function personInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase();
}

/** The name of the person whose conversation is open, or null on any other page. */
export function useActiveDirectChatPersonName(companyId: string | null): string | null {
  const sharing = useChatSharingEnabled();
  const { pathname } = useLocation();
  const activeUserId = decodeURIComponent(pathname.split("/chats/people/")[1]?.split("/")[0] ?? "");
  const enabled = sharing && !!companyId && !!activeUserId;
  const { data: directory } = useQuery(companyUserDirectoryQueryOptions(companyId, { enabled }));
  if (!enabled) return null;
  const entry = directory?.users.find((candidate) => candidate.principalId === activeUserId);
  return entry?.user?.name?.trim() || entry?.user?.email?.trim() || (directory ? FORMER_TEAMMATE : "Teammate");
}

/** A person in the chat list or the chat picker, with their conversation when there is one. */
export interface DirectChatPerson {
  id: string;
  name: string;
  image: string | null;
  /** The last message as a short line, or an invitation to start. Work content when `hasMessages`. */
  preview: string;
  hasMessages: boolean;
  /** True when the preview is only the start of the message: it is masked in session replay. */
  previewCut: boolean;
  unread: number;
}

const NO_PEOPLE: DirectChatPerson[] = [];

/**
 * The people the viewer can talk to: those they already talk to first, most
 * recent first, then everyone else by name. One source for the chat list and
 * the chat picker. Empty while Chat sharing is off.
 */
export function useDirectChatPeople(companyId: string | null, search = "") {
  const sharing = useChatSharingEnabled();
  const enabled = sharing && !!companyId;
  const { data: session } = useAccountSessionQuery();
  const currentUserId = session?.user.id ?? session?.session.userId ?? null;
  const directoryQuery = useQuery(companyUserDirectoryQueryOptions(companyId, { enabled }));
  const chatsQuery = useQuery(directChatListQueryOptions(companyId, { enabled }));
  // The first page holds the most recent conversations. Older ones are read a
  // page at a time, on request, so a long history stays reachable.
  const firstCursor = chatsQuery.data ? olderDirectChatsCursor(chatsQuery.data) : null;
  // The older pages start where the first page ends, so they are keyed by that
  // boundary. When a new conversation moves it, the pages are read again from
  // the new boundary: a conversation pushed out of the first page is then in
  // them. They are read only once the viewer has asked for older conversations.
  const olderKey = useMemo(() => [...queryKeys.directChats.list(companyId ?? ""), "older"], [companyId]);
  const queryClient = useQueryClient();
  const olderWanted = queryClient.getQueriesData({ queryKey: olderKey }).some(([, data]) => data !== undefined);
  const olderQuery = useInfiniteQuery({
    queryKey: [...olderKey, firstCursor],
    queryFn: ({ pageParam }) => directChatsApi.list(companyId!, pageParam),
    initialPageParam: firstCursor ?? "",
    getNextPageParam: (page) => olderDirectChatsCursor(page) ?? undefined,
    enabled: enabled && firstCursor !== null && olderWanted,
    // The pages read from the previous boundary stay listed until the new ones
    // arrive. Pages of another company are never carried over.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === (companyId ?? "") ? previous : undefined,
    staleTime: 30_000,
  });
  // The count behind the Chat badge in the navigation. It is read here too,
  // from the same cache entry, so a failure of it is shown where the badge points.
  const countQuery = useQuery(directChatUnreadCountQueryOptions(companyId, { enabled }));
  const directory = directoryQuery.data;
  const olderPages = olderQuery.data?.pages;
  const chats = useMemo(() => {
    const first = chatsQuery.data;
    if (!first || !olderPages) return first;
    // A conversation that became active since an older page was read is in the first page too.
    const firstIds = new Set(first.map((chat) => chat.id));
    const seen = new Set<string>();
    const older = olderPages.flat().filter((chat) => !firstIds.has(chat.id) && !seen.has(chat.id) && seen.add(chat.id));
    return [...first, ...older];
  }, [chatsQuery.data, olderPages]);
  const hasOlder = olderPages ? olderQuery.hasNextPage : firstCursor !== null;
  const loadingOlder = olderQuery.isFetchingNextPage || (olderQuery.isFetching && !olderPages);
  const fetchOlder = olderQuery.fetchNextPage;
  const older = useMemo(
    () => (hasOlder ? { load: () => void fetchOlder(), loading: loadingOlder } : null),
    [hasOlder, loadingOlder, fetchOlder],
  );

  const people = useMemo((): DirectChatPerson[] => {
    if (!currentUserId) return [];
    const chatByUser = new Map((chats ?? []).map((chat) => [chat.userId, chat]));
    const needle = search.trim().toLocaleLowerCase();
    const listed = (directory?.users ?? [])
      .filter((entry) => entry.principalId !== currentUserId && (entry.status === "active" || chatByUser.has(entry.principalId)))
      .map((entry) => ({
        id: entry.principalId,
        name: entry.user?.name?.trim() || entry.user?.email?.trim() || entry.principalId.slice(0, 5),
        image: entry.user?.image ?? null,
        chat: chatByUser.get(entry.principalId),
      }));
    // The directory lists current members only. Someone who left keeps their
    // conversation, so it stays in the list and its history stays reachable.
    const listedIds = new Set(listed.map((person) => person.id));
    const former = directory
      ? (chats ?? [])
          .filter((chat) => chat.userId !== currentUserId && !listedIds.has(chat.userId))
          .map((chat) => ({ id: chat.userId, name: FORMER_TEAMMATE, image: null, chat }))
      : [];
    return [...listed, ...former]
      .filter((person) => !needle || person.name.toLocaleLowerCase().includes(needle))
      .sort((a, b) => (b.chat?.lastMessageAt ?? "").localeCompare(a.chat?.lastMessageAt ?? "") || a.name.localeCompare(b.name))
      .map(({ chat, ...person }) => {
        const last = chat?.lastMessage;
        return {
          ...person,
          preview: last
            ? `${last.authorUserId === currentUserId ? "You: " : ""}${last.shareId ? "Shared messages" : (last.body ?? "")}`
            : "Start a conversation",
          hasMessages: !!last,
          previewCut: !!last?.bodyCut,
          unread: chat?.unreadCount ?? 0,
        };
      });
  }, [directory, chats, currentUserId, search]);

  // A failed read is shown with the rows that did load, not as an empty list.
  // The result is kept while the failed read stays the same, so what depends
  // on it is not worked out again on every render.
  const directoryError = directoryQuery.error;
  const directoryRetrying = directoryQuery.isFetching;
  const refetchDirectory = directoryQuery.refetch;
  const chatsError = chatsQuery.error;
  const chatsRetrying = chatsQuery.isFetching;
  const refetchChats = chatsQuery.refetch;
  const olderError = olderQuery.error;
  const olderRetrying = olderQuery.isFetching;
  const countError = countQuery.data === undefined ? countQuery.error : null;
  const countRetrying = countQuery.isFetching;
  const refetchCount = countQuery.refetch;
  const failure = useMemo(() => {
    if (directoryError) return { error: directoryError, action: "load people", retry: () => void refetchDirectory(), retrying: directoryRetrying };
    if (chatsError) return { error: chatsError, action: "load your conversations with people", retry: () => void refetchChats(), retrying: chatsRetrying };
    if (olderError) return { error: olderError, action: "load older conversations", retry: () => void fetchOlder(), retrying: olderRetrying };
    if (countError) return { error: countError, action: "count your unread conversations", retry: () => void refetchCount(), retrying: countRetrying };
    return null;
  }, [
    directoryError, directoryRetrying, refetchDirectory,
    chatsError, chatsRetrying, refetchChats,
    olderError, olderRetrying, fetchOlder,
    countError, countRetrying, refetchCount,
  ]);
  // With Chat sharing off, what an earlier read left in the cache is not
  // offered: every action on it would call an API that is now disabled.
  if (!enabled) return { enabled: false, people: NO_PEOPLE, failure: null, older: null };
  return { enabled: !!currentUserId, people, failure, older };
}

/**
 * The people of the company in the chat list, above the agents. Renders
 * nothing while Chat sharing is off or the viewer is alone.
 */
export function DirectChatPeopleNav({
  companyId,
  search = "",
  batchSize = 8,
}: {
  companyId: string | null;
  search?: string;
  /** Rows mounted at first, and added by each "Show more". */
  batchSize?: number;
}) {
  const { pathname } = useLocation();
  const activeUserId = decodeURIComponent(pathname.split("/chats/people/")[1]?.split("/")[0] ?? "");
  const { enabled, people, failure, older } = useDirectChatPeople(companyId, search);
  const [shown, setShown] = useState(batchSize);

  // The section stays while older conversations can be read: a search that
  // matches nobody listed may match someone in them.
  if (!enabled || (people.length === 0 && !failure && !older)) return null;
  const visible = people.slice(0, shown);
  const hidden = people.length - visible.length;
  return (
    <nav aria-label="People" className="flex flex-col gap-1 border-b border-border pb-2" data-testid="direct-chat-people">
      <h3 className="px-2.5 pt-1 text-xs font-medium text-muted-foreground">People</h3>
      {failure ? (
        <QueryErrorState
          size="inline"
          className="px-2.5"
          error={failure.error}
          action={failure.action}
          onRetry={failure.retry}
          retrying={failure.retrying}
        />
      ) : null}
      {visible.map((person) => {
        const selected = person.id === activeUserId;
        const { preview, unread } = person;
        return (
          <Link
            key={person.id}
            to={directChatPath(person.id)}
            aria-label={`Open chat with ${person.name}`}
            aria-current={selected ? "page" : undefined}
            className={cn(
              "flex min-w-0 items-center gap-3 rounded-md px-2.5 py-3 text-left text-inherit no-underline transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              selected ? "bg-accent/60 text-foreground" : "hover:bg-accent/60",
            )}
          >
            <span className="flex size-10 shrink-0 items-center justify-center">
              <Avatar>
                {person.image ? <AvatarImage src={person.image} alt="" /> : null}
                <AvatarFallback>{personInitials(person.name)}</AvatarFallback>
              </Avatar>
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm font-semibold">{person.name}</span>
              <span className={cn("truncate text-xs", unread > 0 ? "text-foreground" : "text-muted-foreground", person.hasMessages ? (person.previewCut ? ANALYTICS_MASK_CLASS : ANALYTICS_WORK_CONTENT_CLASS) : null)}>
                {preview}
              </span>
            </span>
            {unread > 0 ? (
              <Badge variant="ghost" aria-label={`${unread} unread ${unread === 1 ? "message" : "messages"} from ${person.name}`} className="count-unread shrink-0">
                {unread}
              </Badge>
            ) : null}
          </Link>
        );
      })}
      {hidden > 0 ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-start px-2.5 text-muted-foreground"
          onClick={() => setShown((count) => count + batchSize)}
        >
          Show {Math.min(hidden, batchSize)} more
        </Button>
      ) : older ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-start px-2.5 text-muted-foreground"
          disabled={older.loading}
          onClick={() => { setShown((count) => count + batchSize); older.load(); }}
        >
          {older.loading ? "Loading older conversations…" : "Show older conversations"}
        </Button>
      ) : null}
    </nav>
  );
}
