import { useInfiniteQuery } from "@tanstack/react-query";
import { Bookmark, Compass, Hash, Inbox, Plus, SquarePlus } from "lucide-react";
import type { Agent, Channel, ChannelThreadsInboxCursor } from "@paperclipai/shared";
import { Kbd } from "@/components/Kbd";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Link, useNavigate } from "@/lib/router";
import { channelsApi } from "../api/channels";
import { agentChatUnavailableReason } from "../lib/agent-chat-availability";
import { agentRouteRef, cn } from "../lib/utils";

export type ChannelSection = "unread" | "saved" | "browse" | "new" | "c" | "t" | "threads" | "chats";

export function relativeTime(iso: string | null) {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export const rowButton =
  "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground";

function ThreadsInbox({ companyId, selectedId }: { companyId: string; selectedId: string | null }) {
  const inbox = useInfiniteQuery({
    queryKey: ["channels", "threads", companyId, "inbox"],
    queryFn: ({ pageParam, signal }) => channelsApi.threadsInbox(companyId, pageParam, { signal }),
    initialPageParam: undefined as ChannelThreadsInboxCursor | undefined,
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const threads = [...new Map(inbox.data?.pages.flatMap(page => page.threads).map(thread => [thread.id, thread])).values()];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
      {threads.map(thread => (
        <Link
          key={thread.id}
          to={`/channels/threads/${thread.id}`}
          aria-current={thread.id === selectedId ? "page" : undefined}
          className="flex flex-col gap-1 rounded-lg px-2.5 py-2 text-sm hover:bg-accent aria-[current=page]:bg-accent"
        >
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">#{thread.channelName}</span>
            {thread.unreadCount > 0 && <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
            <time dateTime={thread.lastActivityAt} className="shrink-0 text-xs text-muted-foreground">{relativeTime(thread.lastActivityAt)}</time>
          </span>
          <span className="line-clamp-2 break-words text-muted-foreground">{thread.preview || thread.title}</span>
          <span className="text-xs text-muted-foreground">{thread.replyCount} {thread.replyCount === 1 ? "reply" : "replies"}</span>
        </Link>
      ))}
      {inbox.isPending && <p className="p-2.5 text-sm text-muted-foreground">Loading threads…</p>}
      {inbox.isError && <p role="alert" className="p-2.5 text-sm text-destructive">{inbox.error.message}</p>}
      {inbox.isSuccess && threads.length === 0 && <p className="p-2.5 text-sm text-muted-foreground">Threads you start, reply to, save, or mute appear here.</p>}
      {inbox.hasNextPage && (
        <Button variant="ghost" size="sm" onClick={() => void inbox.fetchNextPage()} disabled={inbox.isFetching}>
          {inbox.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}

export function ChannelsSidebar({
  companyId,
  channels,
  agents,
  section,
  selectedId,
  currentChannelId,
  unreadCount,
  onNewThread,
  onNewChannel,
}: {
  companyId: string;
  channels: Channel[];
  agents: Agent[];
  section: ChannelSection;
  selectedId: string | null;
  currentChannelId: string | null;
  unreadCount: number;
  onNewThread: () => void;
  onNewChannel: () => void;
}) {
  const navigate = useNavigate();
  const joined = channels.filter((c) => c.joined);
  return (
    <aside className={cn(
      "shrink-0 flex-col border-r border-border bg-muted/30 px-3 pb-3 pt-3 md:flex md:w-72",
      (section === "threads" && !selectedId) || section === "chats" ? "flex w-full" : "hidden",
    )}>
      <nav aria-label="Channel views" className="mb-2 flex shrink-0 gap-1">
        <Link to="/channels/chats" aria-current={section !== "threads"} className={rowButton}>Chats</Link>
        <Link to="/channels/threads" aria-current={section === "threads"} className={rowButton}>Threads</Link>
      </nav>
      {section === "threads" ? <ThreadsInbox companyId={companyId} selectedId={selectedId} /> : (
        <div className="flex min-h-0 flex-col overflow-y-auto">
          <button
            type="button"
            onClick={onNewThread}
            className="flex h-10 items-center gap-2.5 rounded-lg px-2.5 text-[15px] font-medium hover:bg-accent active:scale-[0.97]"
          >
            <span className="flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground"><Plus className="size-[13px]" /></span>
            New thread
            <Kbd reveal keys="N" />
          </button>
          <button type="button" aria-current={section === "unread" || section === "chats"} onClick={() => navigate("/channels/unread")} className={cn(rowButton, "mt-2")}>
            <Inbox className="size-[17px]" />Unread
            {unreadCount > 0 ? <span className="ml-auto text-xs tabular-nums text-muted-foreground">{unreadCount}</span> : null}
          </button>
          <button type="button" aria-current={section === "saved"} onClick={() => navigate("/channels/saved")} className={rowButton}>
            <Bookmark className="size-[17px]" />Saved
          </button>
          <span className="mt-6 px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Channels</span>
          <button type="button" onClick={onNewChannel} className={rowButton}>
            <SquarePlus className="size-[17px]" />New channel
          </button>
          <button type="button" aria-current={section === "browse"} onClick={() => navigate("/channels/browse")} className={rowButton}>
            <Compass className="size-[17px]" />Browse channels
          </button>
          <div className="flex flex-col">
            {joined.map((channel) => {
              const unread = channel.unreadThreadCount > 0;
              return (
                <button
                  key={channel.id}
                  type="button"
                  aria-current={channel.id === currentChannelId}
                  onClick={() => navigate(`/channels/c/${channel.id}`)}
                  className={rowButton}
                >
                  <Hash className="size-[17px] shrink-0" />
                  <span className={cn("truncate", unread && "font-semibold text-foreground")}>{channel.name}</span>
                  {unread ? <span className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" /> : null}
                </button>
              );
            })}
          </div>
          {agents.length > 0 && (
            <>
              <h2 className="mt-4 px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Agents</h2>
              {agents.map(agent => {
                const reason = agentChatUnavailableReason(agent);
                return (
                  <Link key={agent.id} to={`/chats/${agentRouteRef(agent)}`} className={cn(rowButton, "shrink-0")}>
                    <AgentAvatar agent={agent} size={20} />
                    <span className="truncate">{agent.name}</span>
                    <span
                      role="img"
                      aria-label={reason ? "Unavailable" : "Available"}
                      title={reason ?? "Available"}
                      className={cn("ml-auto size-1.5 shrink-0 rounded-full", reason ? "bg-muted-foreground" : "bg-(--status-task-done)")}
                    />
                  </Link>
                );
              })}
            </>
          )}
        </div>
      )}
    </aside>
  );
}
