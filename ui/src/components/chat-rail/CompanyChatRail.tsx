import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { History, MessageCircle, X } from "lucide-react";
import { CHAT_RAIL_PIN_LIMIT, type Issue } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { useAccountIdentity } from "@/api/companies-query";
import { ChatHistory } from "@/components/ChatHistory";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/context/CompanyContext";
import { useSidebar } from "@/context/SidebarContext";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { hasBlockingShortcutDialog } from "@/lib/keyboardShortcuts";
import { queryKeys } from "@/lib/queryKeys";
import { useParams } from "@/lib/router";
import { cn } from "@/lib/utils";
import { ChatRailComposer } from "./ChatRailComposer";
import { ChatRailConversation } from "./ChatRailConversation";
import { useChatRailPins } from "./useChatRailPins";

type OpenPanel = { kind: "agent" | "history" } | { kind: "chat"; issueId: string };
const emptyIds: string[] = [];

export function CompanyChatRailLayout({ children }: { children: ReactNode }) {
  const { companyPrefix } = useParams();
  const { selectedCompany } = useCompany();
  const { userId, current } = useAccountIdentity();
  const { isMobile } = useSidebar();
  const { enabled } = useAgentChatEnabled();
  const companyId = selectedCompany?.issuePrefix.toUpperCase() === companyPrefix?.toUpperCase() ? selectedCompany?.id : null;
  const showRail = !!companyId && current && enabled && !isMobile;
  return (
    <div className={showRail ? "flex h-dvh flex-col [&_[data-floating-chat-history]]:hidden" : "contents"}>
      <div className={showRail ? "min-h-0 flex-1 [&>.paperclip-app-shell]:h-full" : "contents"}>{children}</div>
      {showRail && <CompanyChatRail key={`${companyId}:${userId}`} companyId={companyId} userId={userId} historyFooter={<ChatHistory inline />} />}
    </div>
  );
}

export function CompanyChatRail({ companyId, userId, historyFooter }: {
  companyId: string; userId: string | null; historyFooter?: ReactNode;
}) {
  const [open, setOpen] = useState<OpenPanel | null>(null);
  const panelId = useId();
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const agentButton = useRef<HTMLButtonElement>(null);
  const { preferences, pin } = useChatRailPins(companyId, userId);
  const pinnedIds = preferences.data?.pinnedIds ?? emptyIds;
  const history = useQuery({
    queryKey: queryKeys.agentChats.history(companyId, userId),
    queryFn: () => agentChatsApi.list(companyId, true),
    enabled: pinnedIds.length > 0 || open?.kind === "history" || open?.kind === "chat",
  });
  const byId = useMemo(() => new Map(history.data?.map(chat => [chat.id, chat])), [history.data]);
  const pinned = pinnedIds.slice(-CHAT_RAIL_PIN_LIMIT).flatMap(id => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });
  const activeChat = open?.kind === "chat" ? byId.get(open.issueId) : undefined;
  const title = open?.kind === "history" ? "Recent chats" : open?.kind === "agent" ? "New chat" : activeChat?.title ?? "Conversation";

  function toggle(next: OpenPanel, button: HTMLButtonElement) {
    opener.current = button;
    setOpen(current => current?.kind === next.kind
      && (next.kind !== "chat" || (current.kind === "chat" && current.issueId === next.issueId)) ? null : next);
  }

  useEffect(() => {
    if (!open) return;
    const focusTarget = panel.current?.querySelector<HTMLElement>("[data-chat-rail-focus]") ?? panel.current;
    focusTarget?.focus({ preventScroll: true });
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || hasBlockingShortcutDialog()) return;
      event.preventDefault();
      setOpen(null);
      (opener.current?.isConnected ? opener.current : agentButton.current)?.focus();
    }
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [open]);

  const buttonStyle = "h-7 shrink-0 gap-1.5 font-normal text-muted-foreground aria-expanded:bg-accent aria-expanded:text-accent-foreground";
  return (
    <div className="relative z-30 hidden shrink-0 border-t border-border bg-background md:block" data-chat-rail>
      <nav aria-label="Chat rail" className="flex h-9 min-w-0 items-center gap-1 px-3">
        {pinned.map(chat => {
          const expanded = activeChat?.id === chat.id;
          const unread = chat.isUnreadForMe && !expanded;
          return (
            <div key={chat.id} className={cn("group flex h-7 min-w-0 items-center rounded-md hover:bg-accent", expanded && "bg-accent")}>
              <Button type="button" variant="ghost" size="sm" className="h-7 min-w-0 max-w-44 gap-1.5 pr-1 font-normal"
                title={chat.title} aria-expanded={expanded} aria-controls={expanded ? panelId : undefined}
                onClick={event => toggle({ kind: "chat", issueId: chat.id }, event.currentTarget)}>
                {unread && <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />}
                <span className="truncate">{chat.title}</span>
                {unread && <span className="sr-only">Unread</span>}
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" className="size-6 shrink-0 text-muted-foreground"
                disabled={pin.isPending} aria-label={`Unpin ${chat.title}`} title={`Unpin ${chat.title}`}
                onClick={() => pin.mutate({ issueId: chat.id, pinned: false }, {
                  onSuccess: () => {
                    if (expanded) agentButton.current?.focus();
                    setOpen(current => current?.kind === "chat" && current.issueId === chat.id ? null : current);
                  },
                })}>
                <X className="size-3" aria-hidden />
              </Button>
            </div>
          );
        })}
        <Button ref={agentButton} type="button" variant="ghost" size="sm" className={buttonStyle}
          aria-expanded={open?.kind === "agent"} aria-controls={open?.kind === "agent" ? panelId : undefined}
          onClick={event => toggle({ kind: "agent" }, event.currentTarget)}>
          <MessageCircle className="size-4" aria-hidden /> Agent
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" className={buttonStyle}
          aria-label="Chat history" title="Chat history"
          aria-expanded={open?.kind === "history"} aria-controls={open?.kind === "history" ? panelId : undefined}
          onClick={event => toggle({ kind: "history" }, event.currentTarget)}>
          <History className="size-4" aria-hidden />
        </Button>
        {(pin.error || preferences.error || (pinnedIds.length > 0 && history.error)) && (
          <button type="button" role="status" className="truncate text-xs text-destructive"
            onClick={event => toggle({ kind: "history" }, event.currentTarget)}>Chat rail needs attention</button>
        )}
      </nav>
      {open && (
        <section ref={panel} id={panelId} role="dialog" aria-label={title} tabIndex={-1}
          className="absolute bottom-full left-3 mb-2 flex h-(--chat-rail-panel-height) w-(--sz-420px) flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xl outline-none">
          <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
            <h2 className="truncate text-sm font-medium">{title}</h2>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Close chat panel" onClick={() => {
              setOpen(null);
              (opener.current?.isConnected ? opener.current : agentButton.current)?.focus();
            }}><X aria-hidden /></Button>
          </header>
          {open.kind === "agent" && <ChatRailComposer companyId={companyId} userId={userId}
            onPin={issueId => pin.mutateAsync({ issueId, pinned: true })}
            onStarted={chat => setOpen(current => current === open ? { kind: "chat", issueId: chat.id } : current)} />}
          {open.kind === "chat" && (activeChat
            ? <ChatRailConversation key={activeChat.id} chat={activeChat} userId={userId} />
            : <p className="p-3 text-sm text-muted-foreground">This conversation is unavailable.</p>)}
          {open.kind === "history" && <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {(preferences.error || history.error) && <QueryErrorState error={preferences.error ?? history.error} onRetry={() => {
              void preferences.refetch();
              void history.refetch();
            }} />}
            {pin.error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{pin.error.message}</p>}
            {history.isPending && <p role="status" className="p-2 text-sm text-muted-foreground">Loading chats…</p>}
            {history.data?.length === 0 && <p className="p-2 text-sm text-muted-foreground">No recent chats yet.</p>}
            {history.data?.slice(0, 20).map(chat => {
              const isPinned = pinnedIds.includes(chat.id);
              return <div key={chat.id} className="flex items-center gap-2 rounded-md hover:bg-accent">
                <Button type="button" size="sm" variant="ghost" className="min-w-0 flex-1 justify-start font-normal"
                  onClick={() => setOpen({ kind: "chat", issueId: chat.id })} title={chat.title}>
                  <span className="truncate">{chat.title}</span>
                </Button>
                <Button type="button" size="sm" variant="ghost" className="shrink-0"
                  aria-label={`${isPinned ? "Pinned" : "Pin"} ${chat.title}`}
                  disabled={isPinned || pin.isPending} onClick={() => pin.mutate({ issueId: chat.id, pinned: true })}>
                  {isPinned ? "Pinned" : "Pin"}
                </Button>
              </div>;
            })}
            {historyFooter}
          </div>}
        </section>
      )}
    </div>
  );
}
