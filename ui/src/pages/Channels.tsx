import { modKeyLabel } from "@/lib/nav-shortcuts";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronLeft,
  Circle,
  Hash,
  Link2,
  Loader2,
  MoreHorizontal,
  Plus,
  Quote,
  VolumeX,
} from "lucide-react";
import type { Agent, Channel, ChannelThread, ChannelThreadDetail, ChannelThreadMessage } from "@paperclipai/shared";
import { Kbd } from "@/components/Kbd";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { Link, useNavigate, useParams } from "@/lib/router";
import { agentsApi } from "../api/agents";
import { channelsApi, type ChannelMentionAgent } from "../api/channels";
import { ChannelsSidebar, type ChannelSection, relativeTime, rowButton } from "../components/ChannelsSidebar";
import { MarkdownBody } from "../components/MarkdownBody";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useCompanyLiveEvent } from "../context/LiveUpdatesProvider";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { cn, formatDateTime } from "../lib/utils";

const channelKeys = {
  all: ["channels"] as const,
  list: (companyId: string) => ["channels", "list", companyId] as const,
  threads: (companyId: string, key: string) => ["channels", "threads", companyId, key] as const,
  thread: (threadId: string) => ["channels", "thread", threadId] as const,
  agents: (channelId: string) => ["channels", "agents", channelId] as const,
};

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1]![0] : "")).toUpperCase() || "?";
}

function plainText(body: string) {
  return body.replace(/\[@([^\]]+)\]\(agent:\/\/[^)]+\)/g, "@$1").replace(/[#>*_`]/g, "").replace(/\s+/g, " ").trim();
}

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

function PersonAvatar({ name, size = 40 }: { name: string; size?: 24 | 40 }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-foreground",
        size === 40 ? "size-10 text-[13px]" : "size-6 text-[10px]",
      )}
    >
      {initials(name)}
    </span>
  );
}

function AuthorAvatar({
  agentId,
  name,
  agentsById,
  size = 40,
}: {
  agentId: string | null;
  name: string;
  agentsById: Map<string, Agent>;
  size?: 24 | 40;
}) {
  if (!agentId) return <PersonAvatar name={name} size={size} />;
  return <AgentAvatar agent={agentsById.get(agentId) ?? { id: agentId, name }} size={size} />;
}

function ListHead({ title, sub, right }: { title: string; sub?: string | null; right?: ReactNode }) {
  return (
    <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-6">
      <span className="shrink-0 text-sm font-medium">{title}</span>
      {sub ? <span className="truncate text-sm text-muted-foreground">{sub}</span> : null}
      <span className="ml-auto flex shrink-0 items-center gap-2">{right}</span>
    </div>
  );
}

/** Moves focus between list rows with the arrow keys or j/k, like the design. */
function useRowKeys(count: number) {
  const [sel, setSel] = useState(0);
  useEffect(() => setSel((s) => Math.min(s, Math.max(0, count - 1))), [count]);
  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isTyping(event.target)) return;
    const down = event.key === "ArrowDown" || event.key === "j";
    const up = event.key === "ArrowUp" || event.key === "k";
    if (!down && !up) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(count - 1, sel + (down ? 1 : -1)));
    setSel(next);
    (document.querySelector(`[data-row="${next}"]`) as HTMLElement | null)?.focus();
  }, [count, sel]);
  return { sel, setSel, onKeyDown };
}

/** Mention autocomplete shared by the reply and new-thread composers. */
function useMentions(agents: ChannelMentionAgent[], value: string, setValue: (next: string) => void, ref: RefObject<HTMLTextAreaElement | null>) {
  const [query, setQuery] = useState<string | null>(null);
  const options = useMemo(() => {
    if (query === null) return [];
    const q = query.toLowerCase();
    return agents.filter((a) => a.name.toLowerCase().includes(q)).slice(0, 6);
  }, [agents, query]);
  const update = (next: string, caret: number) => {
    const match = /(^|\s)@([\w ]{0,30})$/.exec(next.slice(0, caret));
    setQuery(match ? match[2]! : null);
  };
  const insert = (name: string) => {
    const el = ref.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret).replace(/@([\w ]{0,30})$/, `@${name} `);
    setValue(before + value.slice(caret));
    setQuery(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(before.length, before.length);
    });
  };
  /** Returns true when the key was used to pick a mention. */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (options.length > 0 && (event.key === "Tab" || (event.key === "Enter" && !event.metaKey && !event.ctrlKey))) {
      event.preventDefault();
      insert(options[0]!.name);
      return true;
    }
    if (event.key === "Escape" && query !== null) {
      setQuery(null);
      event.stopPropagation();
      return true;
    }
    return false;
  };
  const menu = options.length > 0 ? (
    <div className="absolute bottom-full left-0 z-20 mb-1 w-64 overflow-hidden rounded-md border border-border bg-popover shadow-md">
      {options.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent"
          onMouseDown={(e) => { e.preventDefault(); insert(agent.name); }}
        >
          <AgentAvatar agent={{ id: agent.id, name: agent.name, icon: agent.icon } as never} size={20} />
          {agent.name}
        </button>
      ))}
    </div>
  ) : null;
  return { update, onKeyDown, menu, close: () => setQuery(null) };
}

function mentionHint(agents: ChannelMentionAgent[]) {
  if (agents.length === 0) return null;
  const names = agents.slice(0, 2).map((a) => `@${a.name}`);
  return `${names.join(" or ")} hands them the work`;
}

function NewDivider() {
  return (
    <div className="flex items-center gap-2 px-3 py-1 text-xs font-medium text-destructive">
      <span className="h-px flex-1 bg-destructive/40" />
      New
      <span className="h-px flex-1 bg-destructive/40" />
    </div>
  );
}

function Comment({
  message,
  agentsById,
  highlighted,
  onQuote,
  onCopyLink,
}: {
  message: ChannelThreadMessage;
  agentsById: Map<string, Agent>;
  highlighted: boolean;
  onQuote: () => void;
  onCopyLink: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <div
      id={`cm-${message.id}`}
      data-hl={highlighted}
      className="group relative flex gap-3 rounded-xl px-3 py-3 hover:bg-muted/50 data-[hl=true]:bg-muted/50 data-[hl=true]:ring-1 data-[hl=true]:ring-border"
    >
      <AuthorAvatar agentId={message.authorAgentId} name={message.authorName} agentsById={agentsById} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-baseline gap-x-2 pr-24">
          <span className="text-[15px] font-semibold">{message.authorName}</span>
          {message.authorAgentId ? (
            <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Agent</span>
          ) : null}
          <span className="text-[13px] text-muted-foreground" title={formatDateTime(message.createdAt)}>
            {relativeTime(message.createdAt)}
          </span>
        </span>
        <MarkdownBody className="text-[15px] leading-[1.6] text-foreground/90">{message.body}</MarkdownBody>
      </div>
      <div
        data-open={menuOpen}
        className="absolute -top-4 right-3 z-10 flex items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 opacity-0 shadow-sm group-hover:opacity-100 focus-within:opacity-100 data-[open=true]:opacity-100"
      >
        <button
          type="button"
          aria-label="Copy link to comment"
          onClick={onCopyLink}
          className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Link2 className="size-[15px]" />
        </button>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="More actions"
              className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreHorizontal className="size-[15px]" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onQuote}><Quote className="size-4" />Quote in reply</DropdownMenuItem>
            <DropdownMenuItem onSelect={onCopyLink}><Link2 className="size-4" />Copy link</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function ThreadView({
  threadId,
  highlightId,
  channels,
  agentsById,
  replyRef,
  fromInbox,
}: {
  threadId: string;
  highlightId: string | null;
  fromInbox: boolean;
  channels: Channel[];
  agentsById: Map<string, Agent>;
  replyRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pushToast } = useToastActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [alsoSend, setAlsoSend] = useState(false);
  const [unreadDivider, setUnreadDivider] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const endRef = useRef<HTMLSpanElement>(null);

  const threadQuery = useQuery({
    queryKey: channelKeys.thread(threadId),
    queryFn: () => channelsApi.thread(threadId),
    refetchInterval: (query) => ((query.state.data as ChannelThreadDetail | undefined)?.activeAgentId ? 8_000 : false),
  });
  const thread = threadQuery.data;
  const channel = channels.find((c) => c.id === thread?.channelId) ?? null;
  const agentsQuery = useQuery({
    queryKey: channelKeys.agents(thread?.channelId ?? ""),
    queryFn: () => channelsApi.agents(thread!.channelId),
    enabled: !!thread?.channelId,
  });
  const mentionable = agentsQuery.data ?? [];
  const mentions = useMentions(mentionable, draft, setDraft, replyRef);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Channels", href: "/channels" },
      ...(thread ? [{ label: `#${thread.channelName}`, href: `/channels/c/${thread.channelId}` }, { label: thread.title }] : []),
    ]);
  }, [setBreadcrumbs, thread?.channelId, thread?.channelName, thread?.title]);

  const invalidateLists = () => void queryClient.invalidateQueries({ queryKey: ["channels", "threads"] });
  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: channelKeys.thread(threadId) });
    invalidateLists();
    void queryClient.invalidateQueries({ queryKey: ["channels", "list"] });
  };

  const read = useMutation({
    mutationFn: (throughMessageId: string) => channelsApi.setThreadState(threadId, { read: true, throughMessageId }),
    onSuccess: invalidateAll,
  });
  const latestMessage = thread?.messages.at(-1);
  useEffect(() => {
    if (!thread?.firstUnreadMessageId || !latestMessage) return;
    const firstUnread = thread.firstUnreadMessageId;
    setUnreadDivider(previous => previous ?? firstUnread);
    read.mutate(latestMessage.id);
  }, [thread?.firstUnreadMessageId, latestMessage?.id]);

  useCompanyLiveEvent((event) => {
    if (!thread) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const touches =
      (event.type === "activity.logged" && payload.entityId === thread.issueId) ||
      (event.type === "heartbeat.run.status" && !!thread.activeAgentId && payload.agentId === thread.activeAgentId);
    if (touches) void queryClient.invalidateQueries({ queryKey: channelKeys.thread(threadId) });
  });

  const count = thread?.messages.length ?? 0;
  const lastCount = useRef(0);
  useEffect(() => {
    if (!count) return;
    if (highlightId && lastCount.current === 0) {
      document.getElementById(`cm-${highlightId}`)?.scrollIntoView({ block: "center" });
    } else if (lastCount.current === 0 && thread?.firstUnreadMessageId) {
      document.getElementById(`cm-${thread.firstUnreadMessageId}`)?.scrollIntoView({ block: "center" });
    } else if (count > lastCount.current && lastCount.current > 0) {
      endRef.current?.scrollIntoView({ block: "end" });
    }
    lastCount.current = count;
  }, [count, highlightId]);

  const send = useMutation({
    mutationFn: (body: string) => channelsApi.postMessage(threadId, { body, alsoSendToChannel: alsoSend, clientRequestId: crypto.randomUUID() }),
    onSuccess: () => {
      setDraft("");
      setAlsoSend(false);
      if (document.activeElement !== replyRef.current) setOpen(false);
      invalidateAll();
      requestAnimationFrame(() => endRef.current?.scrollIntoView({ block: "end" }));
    },
  });
  const setState = useMutation({
    mutationFn: (patch: { saved?: boolean; muted?: boolean; read?: boolean }) => channelsApi.setThreadState(threadId, patch),
    onSuccess: invalidateAll,
  });
  const move = useMutation({
    mutationFn: (channelId: string) => channelsApi.updateThread(threadId, { channelId }),
    onSuccess: (updated) => {
      setMoving(false);
      invalidateAll();
      pushToast({ title: `Moved to #${updated.channelName}`, tone: "success" });
    },
  });

  const copyLink = (commentId?: string) => {
    const url = `${window.location.origin}${window.location.pathname.replace(/\/channels\/.*$/, "")}/channels/t/${threadId}${commentId ? `?c=${commentId}` : ""}`;
    void navigator.clipboard?.writeText(url);
    pushToast({ title: "Link copied", tone: "success" });
  };

  const submit = () => {
    const body = draft.trim();
    if (!body) { replyRef.current?.focus(); return; }
    if (send.isPending) return;
    send.mutate(body);
  };

  const quote = (message: ChannelThreadMessage) => {
    const text = plainText(message.body);
    setDraft((v) => `> ${text.slice(0, 90)}${text.length > 90 ? "…" : ""}\n${v}`);
    setOpen(true);
    setTimeout(() => replyRef.current?.focus(), 0);
  };

  if (threadQuery.isLoading) {
    return <main className="flex flex-1 items-center justify-center"><Loader2 className="size-4 animate-spin text-muted-foreground" /></main>;
  }
  if (!thread) {
    return <main className="flex flex-1 items-center justify-center text-sm text-muted-foreground">This thread doesn't exist or was removed.</main>;
  }

  const participants = thread.participants;
  const others = participants.filter((p) => p.kind === "user").length - 1;
  const notifies = Math.max(0, others);
  const activeAgent = thread.activeAgentId ? agentsById.get(thread.activeAgentId) : null;
  const back = () => navigate(fromInbox ? "/channels/threads" : `/channels/c/${thread.channelId}`);
  const hint = mentionHint(mentionable);

  return (
    <main className="relative flex min-w-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <button
          type="button"
          onClick={back}
          className="flex h-9 items-center gap-1.5 rounded-md pl-1.5 pr-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" />{fromInbox ? "Threads" : thread.channelName}
        </button>
        <span data-on={scrolled} className="min-w-0 flex-1 truncate text-center text-sm font-medium opacity-0 transition-opacity data-[on=true]:opacity-100">
          {thread.title}
        </span>
        <button
          type="button"
          aria-label={thread.saved ? "Remove from Saved" : "Save thread"}
          aria-pressed={thread.saved}
          onClick={() => {
            setState.mutate({ saved: !thread.saved });
            pushToast({ title: thread.saved ? "Removed from Saved" : "Thread saved", tone: "success" });
          }}
          data-on={thread.saved}
          className="flex size-10 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-[on=true]:text-foreground"
        >
          <Bookmark className={cn("size-[17px]", thread.saved && "fill-current")} />
        </button>
        <button
          type="button"
          aria-label="Mark unread"
          onClick={() => {
            void channelsApi.setThreadState(threadId, { read: false }).then(() => {
              invalidateLists();
              void queryClient.invalidateQueries({ queryKey: ["channels", "list"] });
              pushToast({ title: "Marked unread", tone: "success" });
              back();
            });
          }}
          className="flex size-10 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Circle className="size-[15px]" />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Thread actions"
              className="flex size-10 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreHorizontal className="size-[17px]" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => copyLink()}><Link2 className="size-4" />Copy link</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                setState.mutate({ muted: !thread.muted });
                pushToast({ title: thread.muted ? "Unmuted" : "Muted. New replies won’t show in Unread", tone: "success" });
              }}
            >
              <VolumeX className="size-4" />{thread.muted ? "Unmute thread" : "Mute thread"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setMoving(true)}><Hash className="size-4" />Move to channel…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 96)} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[800px] flex-col px-8 pb-10 pt-10">
          <h1 className="text-balance px-3 text-[32px] font-semibold leading-[1.2] tracking-[-0.6px]">{thread.title}</h1>
          <span className="mt-2 px-3 text-[15px] text-muted-foreground">
            {participants.length} participant{participants.length === 1 ? "" : "s"} ·{" "}
            <button type="button" onClick={() => navigate(`/channels/c/${thread.channelId}`)} className="text-primary hover:underline">#{thread.channelName}</button>
          </span>
          <div className="mt-7 flex flex-col gap-1">
            {thread.messages.map((message) => (
              <Fragment key={message.id}>
                {message.id === (unreadDivider ?? thread.firstUnreadMessageId) ? <NewDivider /> : null}
                <Comment
                  message={message}
                  agentsById={agentsById}
                  highlighted={highlightId === message.id}
                  onQuote={() => quote(message)}
                  onCopyLink={() => copyLink(message.id)}
                />
              </Fragment>
            ))}
          </div>
          {activeAgent || thread.activeAgentId ? (
            <span className="mt-3 flex items-center gap-2 px-3 text-[13px] text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              {activeAgent?.name ?? "An agent"} is replying
            </span>
          ) : null}
          <span ref={endRef} />
        </div>
      </div>

      <div className="shrink-0 px-8 pb-5 pt-2">
        <div className="mx-auto flex max-w-[800px] items-start gap-3 px-3">
          <PersonAvatar name="You" />
          <div
            data-open={open}
            className="relative flex min-w-0 flex-1 flex-col rounded-[22px] border border-border bg-background focus-within:border-muted-foreground/60 data-[open=true]:rounded-xl"
          >
            {mentions.menu}
            <div className="relative flex">
              <textarea
                ref={replyRef}
                value={draft}
                rows={open ? 4 : 1}
                onChange={(e) => { setDraft(e.target.value); mentions.update(e.target.value, e.target.selectionStart); }}
                onFocus={() => setOpen(true)}
                onBlur={() => { mentions.close(); if (!draft.trim() && !alsoSend) setOpen(false); }}
                onKeyDown={(e) => {
                  if (mentions.onKeyDown(e)) return;
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
                  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.currentTarget.blur(); }
                }}
                aria-label="Reply"
                placeholder="Reply"
                className="w-full resize-none bg-transparent px-4 py-2.5 text-[15px] leading-[1.5] outline-none placeholder:text-muted-foreground"
              />
              {!open && !draft ? (
                <Kbd reveal keys="R" className="absolute left-[66px] top-2.5" />
              ) : null}
            </div>
            <label className="flex w-fit cursor-pointer items-center gap-2 px-4 pb-2 text-xs text-muted-foreground">
              <Checkbox checked={alsoSend} onCheckedChange={value => setAlsoSend(value === true)} disabled={send.isPending} />
              <span>Also send to #{thread.channelName}</span>
            </label>
            {read.isError ? <p role="alert" className="px-4 pb-2 text-xs text-destructive">{read.error.message}</p> : null}
            {open ? (
              <div className="flex items-center gap-3 px-3 pb-2.5 pl-4">
                <span className="truncate text-xs text-muted-foreground">
                  {notifies ? `Notifies ${notifies} participant${notifies === 1 ? "" : "s"}` : "No one else is in this thread yet"}
                  {hint ? ` · ${hint}` : ""}
                </span>
                <Button size="sm" className="ml-auto" onMouseDown={(e) => e.preventDefault()} onClick={submit} disabled={send.isPending}>
                  {send.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
                  Reply <Kbd reveal keys={[modKeyLabel(), "↵"]} className="ml-0" />
                </Button>
              </div>
            ) : null}
          </div>
        </div>
        {send.error ? <p className="mx-auto mt-1 max-w-[800px] px-16 text-xs text-destructive">{(send.error as Error).message}</p> : null}
      </div>

      <Dialog open={moving} onOpenChange={setMoving}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Move to channel</DialogTitle>
            <DialogDescription>The thread and its replies move together.</DialogDescription>
          </DialogHeader>
          <div className="flex max-h-72 flex-col overflow-y-auto">
            {channels.filter((c) => c.id !== thread.channelId).map((c) => (
              <button key={c.id} type="button" className={rowButton} disabled={move.isPending} onClick={() => move.mutate(c.id)}>
                <Hash className="size-4" />{c.name}
              </button>
            ))}
            {channels.length <= 1 ? <span className="px-2.5 py-2 text-sm text-muted-foreground">There's no other channel yet.</span> : null}
          </div>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function NewThread({ channels, initialChannelId, companyId }: { channels: Channel[]; initialChannelId: string | null; companyId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { setBreadcrumbs } = useBreadcrumbs();
  const choices = channels.filter((c) => c.joined || c.id === initialChannelId);
  const [channelId, setChannelId] = useState(initialChannelId ?? choices[0]?.id ?? null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const channel = choices.find((c) => c.id === channelId) ?? choices[0] ?? null;
  const agentsQuery = useQuery({
    queryKey: channelKeys.agents(channel?.id ?? ""),
    queryFn: () => channelsApi.agents(channel!.id),
    enabled: !!channel,
  });
  const mentionable = agentsQuery.data ?? [];
  const mentions = useMentions(mentionable, body, setBody, bodyRef);

  useEffect(() => {
    setBreadcrumbs([{ label: "Channels", href: "/channels" }, { label: "New thread" }]);
  }, [setBreadcrumbs]);

  const post = useMutation({
    mutationFn: () => channelsApi.createThread(channel!.id, { title: title.trim(), body: body.trim() }),
    onSuccess: (thread) => {
      void queryClient.invalidateQueries({ queryKey: channelKeys.all });
      navigate(`/channels/t/${thread.id}`, { replace: true });
    },
  });

  const cancel = () => navigate(channel ? `/channels/c/${channel.id}` : "/channels");
  const submit = () => {
    if (!channel) return;
    if (!title.trim()) { setError("Give the thread a title"); return; }
    if (!post.isPending) post.mutate();
  };

  if (!channel) {
    return (
      <main className="flex flex-1 flex-col items-start gap-3 px-10 py-10">
        <span className="text-[15px] font-medium">Join a channel first</span>
        <span className="text-sm text-muted-foreground">Threads live in a channel. Create one or browse the ones in {companyId ? "your company" : "this workspace"}.</span>
        <Button size="sm" onClick={() => navigate("/channels/browse")}>Browse channels</Button>
      </main>
    );
  }

  const hint = mentionHint(mentionable);
  return (
    <main
      className="relative flex min-w-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
        if (e.key === "Escape") {
          e.stopPropagation();
          if (!title.trim() && !body.trim()) cancel();
          else (e.target as HTMLElement).blur?.();
        }
      }}
    >
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <button type="button" onClick={cancel} className="flex h-9 items-center gap-1.5 rounded-md pl-1.5 pr-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
          <ChevronLeft className="size-4" />{channel.name}
        </button>
        <span className="text-sm font-medium">New thread</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[800px] flex-col gap-5 px-11 pt-10">
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            Post in
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[13px] text-foreground hover:bg-accent">
                  <Hash className="size-[13px]" />{channel.name}<ChevronDown className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {choices.map((c) => (
                  <DropdownMenuItem key={c.id} onSelect={() => setChannelId(c.id)}>
                    <Hash className="size-4" />{c.name}{c.id === channel.id ? <Check className="ml-auto size-4" /> : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
          <input
            autoFocus
            value={title}
            onChange={(e) => { setTitle(e.target.value); setError(""); }}
            aria-label="Title"
            aria-invalid={!!error}
            maxLength={200}
            placeholder="Title"
            className="bg-transparent text-[32px] font-semibold tracking-[-0.6px] outline-none placeholder:text-muted-foreground/60"
          />
          {error ? <span role="alert" className="-mt-3 text-sm text-destructive">{error}</span> : null}
          <div className="relative">
            {mentions.menu}
            <textarea
              ref={bodyRef}
              value={body}
              onChange={(e) => { setBody(e.target.value); mentions.update(e.target.value, e.target.selectionStart); }}
              onKeyDown={(e) => { mentions.onKeyDown(e); }}
              onBlur={mentions.close}
              rows={8}
              aria-label="Message"
              placeholder={`Write something…${hint ? ` Mention ${hint.replace(" hands them the work", "")} to hand them the work.` : ""}`}
              className="w-full resize-none bg-transparent text-[15px] leading-[1.65] outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div className="flex items-center gap-3 border-t border-border pt-4">
            <span className="text-[13px] text-muted-foreground">
              Notifies everyone in #{channel.name} ({channel.memberCount} {channel.memberCount === 1 ? "person" : "people"})
              {channel.agentsCanReply ? " · agents can reply" : ""}
            </span>
            <Button variant="outline" size="sm" className="ml-auto" onClick={cancel}>Cancel</Button>
            <Button size="sm" onClick={submit} disabled={post.isPending}>
              {post.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
              Post <Kbd reveal keys={[modKeyLabel(), "↵"]} className="ml-0" />
            </Button>
          </div>
          {post.error ? <span className="text-sm text-destructive">{(post.error as Error).message}</span> : null}
        </div>
      </div>
    </main>
  );
}

function ThreadRow({
  thread,
  index,
  sel,
  setSel,
  showChannel,
  agentsById,
  onOpen,
}: {
  thread: ChannelThread;
  index: number;
  sel: number;
  setSel: (i: number) => void;
  showChannel: boolean;
  agentsById: Map<string, Agent>;
  onOpen: () => void;
}) {
  const first = thread.participants[0];
  return (
    <button
      type="button"
      data-row={index}
      tabIndex={index === sel ? 0 : -1}
      onFocus={() => setSel(index)}
      onClick={onOpen}
      className="flex min-w-0 flex-1 items-center gap-4 px-5 py-3.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
    >
      {first ? (
        <AuthorAvatar agentId={first.kind === "agent" ? first.id : null} name={first.name} agentsById={agentsById} />
      ) : (
        <PersonAvatar name={thread.title} />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span className={cn("truncate text-[15px]", thread.unreadCount > 0 && "font-semibold")}>{thread.title}</span>
          {showChannel ? <span className="shrink-0 text-xs text-muted-foreground">#{thread.channelName}</span> : null}
          {thread.activeAgentId ? <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" /> : null}
        </span>
        <span className="truncate text-[13px] text-muted-foreground">
          {thread.authorName && thread.preview ? `${thread.authorName}: ${thread.preview}` : thread.preview ?? ""}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <span className="text-xs tabular-nums text-muted-foreground">{relativeTime(thread.lastActivityAt)}</span>
        {thread.unreadCount > 0 ? (
          <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold tabular-nums text-primary-foreground">
            {thread.unreadCount}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function ThreadList({
  companyId,
  section,
  channel,
  agentsById,
  onJoin,
}: {
  companyId: string;
  section: "c" | "unread" | "saved";
  channel: Channel | null;
  agentsById: Map<string, Agent>;
  onJoin: (channel: Channel) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const key = section === "c" ? `c:${channel?.id ?? ""}` : section;
  const threadsQuery = useQuery({
    queryKey: channelKeys.threads(companyId, key),
    queryFn: () => channelsApi.threads(companyId, section === "c" ? { channelId: channel!.id } : { view: section }),
    enabled: section !== "c",
  });
  const threads = threadsQuery.data ?? [];
  const timelineQuery = useQuery({
    queryKey: channelKeys.threads(companyId, `timeline:${channel?.id ?? ""}`),
    queryFn: () => channelsApi.timeline(companyId, channel!.id),
    enabled: section === "c" && !!channel,
  });
  const timeline = timelineQuery.data ?? [];
  const firstUnread = timeline.findIndex(entry => entry.unread);
  const { sel, setSel, onKeyDown } = useRowKeys(section === "c" ? timeline.length : threads.length);

  useEffect(() => {
    const label = section === "c" ? (channel ? `#${channel.name}` : "Channel") : section === "unread" ? "Unread" : "Saved";
    setBreadcrumbs([{ label: "Channels", href: "/channels" }, { label }]);
  }, [setBreadcrumbs, section, channel?.name]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["channels", "threads"] });
    void queryClient.invalidateQueries({ queryKey: ["channels", "list"] });
  };
  const markRead = useMutation({
    mutationFn: (threadId: string) => channelsApi.setThreadState(threadId, { read: true }),
    onSuccess: refresh,
  });
  const markAll = useMutation({
    mutationFn: () => channelsApi.markAllRead(companyId),
    onSuccess: () => { refresh(); pushToast({ title: "All caught up", tone: "success" }); },
  });

  const open = (thread: ChannelThread) => navigate(`/channels/t/${thread.id}`);

  let head: ReactNode = null;
  if (section === "c" && channel) {
    head = (
      <ListHead
        title={`#${channel.name}`}
        sub={channel.description}
        right={channel.joined ? (
          <Button variant="outline" size="sm" onClick={() => navigate(`/channels/new?channel=${channel.id}`)}>
            <Plus className="size-[13px]" />New thread <Kbd reveal keys="N" className="ml-0" />
          </Button>
        ) : (
          <Button size="sm" onClick={() => onJoin(channel)}>Join #{channel.name}</Button>
        )}
      />
    );
  } else if (section === "unread") {
    head = (
      <ListHead
        title="Unread"
        sub="Threads with new comments in channels you joined."
        right={threads.length > 0 ? (
          <Button variant="outline" size="sm" onClick={() => markAll.mutate()} disabled={markAll.isPending}>
            <Check className="size-[13px]" />Mark all read
          </Button>
        ) : null}
      />
    );
  } else if (section === "saved") {
    head = <ListHead title="Saved" sub="Threads you saved" />;
  }

  let empty: ReactNode = null;
  const listQuery = section === "c" ? timelineQuery : threadsQuery;
  if (!listQuery.isLoading && !listQuery.isError && (section === "c" ? timeline.length : threads.length) === 0) {
    if (section === "c" && channel) {
      empty = (
        <div className="flex flex-col items-start gap-3 px-5 py-6">
          <span className="text-[15px] font-medium">No threads yet</span>
          <span className="text-sm text-muted-foreground">Threads keep one topic and its context together. Start the first one.</span>
          <Button size="sm" onClick={() => navigate(`/channels/new?channel=${channel.id}`)}>Start a thread <Kbd reveal keys="N" className="ml-0" /></Button>
        </div>
      );
    } else if (section === "unread") {
      empty = <span className="px-5 py-6 text-sm text-muted-foreground">You’re all caught up. New comments in your channels show up here.</span>;
    } else {
      empty = <span className="px-5 py-6 text-sm text-muted-foreground">Save a thread to find it here.</span>;
    }
  }

  return (
    <main className="relative flex min-w-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {head}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col">
          {listQuery.isError ? (
            <p role="alert" className="px-5 py-6 text-sm text-destructive">{listQuery.error.message}</p>
          ) : null}
          {listQuery.isLoading ? (
            <span className="flex items-center gap-2 px-5 py-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Loading…</span>
          ) : null}
          {section === "c" ? timeline.map((entry, index) => (
            <Fragment key={entry.kind === "thread" ? entry.thread.id : entry.message.id}>
              {index === firstUnread ? <NewDivider /> : null}
              <div className="flex border-b border-border last:border-b-0">
                {entry.kind === "thread" ? (
                  <ThreadRow thread={entry.thread} index={index} sel={sel} setSel={setSel} showChannel={false}
                    agentsById={agentsById} onOpen={() => open(entry.thread)} />
                ) : (
                  <div className="flex min-w-0 flex-1 flex-col gap-1 px-5 py-3 text-sm">
                    <span className="flex items-baseline gap-2">
                      <span className="font-medium">{entry.message.authorName}</span>
                      <span className="text-xs text-muted-foreground">{relativeTime(entry.createdAt)}</span>
                    </span>
                    <MarkdownBody>{entry.message.body}</MarkdownBody>
                    <Link to={`/channels/t/${entry.threadId}?c=${entry.message.id}`}
                      data-row={index}
                      tabIndex={sel === index ? 0 : -1}
                      onFocus={() => setSel(index)}
                      className="w-fit text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                    >
                      Reply in {entry.threadTitle}
                    </Link>
                  </div>
                )}
              </div>
            </Fragment>
          )) : threads.map((thread, i) => (
            <div key={thread.id} className="flex items-center border-b border-border pr-3 last:border-b-0">
              <ThreadRow
                thread={thread}
                index={i}
                sel={sel}
                setSel={setSel}
                showChannel
                agentsById={agentsById}
                onOpen={() => open(thread)}
              />
              {section === "unread" ? (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={`Mark “${thread.title}” read`}
                  onClick={() => markRead.mutate(thread.id)}
                  className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Check className="size-4" />
                </button>
              ) : section === "saved" ? (
                <Bookmark className="mr-2 size-[15px] shrink-0 fill-current text-muted-foreground" />
              ) : null}
            </div>
          ))}
          {empty}
        </div>
      </div>
    </main>
  );
}

function BrowseChannels({
  channels,
  companyName,
  onNewChannel,
  onToggleJoin,
}: {
  channels: Channel[];
  companyName: string;
  onNewChannel: () => void;
  onToggleJoin: (channel: Channel) => void;
}) {
  const navigate = useNavigate();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { sel, setSel, onKeyDown } = useRowKeys(channels.length);
  useEffect(() => {
    setBreadcrumbs([{ label: "Channels", href: "/channels" }, { label: "Browse" }]);
  }, [setBreadcrumbs]);
  return (
    <main className="relative flex min-w-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <ListHead
        title="Browse channels"
        sub={`${channels.length} channel${channels.length === 1 ? "" : "s"} in ${companyName}`}
        right={<Button variant="outline" size="sm" onClick={onNewChannel}><Plus className="size-[13px]" />New channel</Button>}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {channels.length === 0 ? (
          <div className="flex flex-col items-start gap-3 px-5 py-6">
            <span className="text-[15px] font-medium">No channels yet</span>
            <span className="text-sm text-muted-foreground">A channel keeps the threads about one subject together.</span>
            <Button size="sm" onClick={onNewChannel}>New channel</Button>
          </div>
        ) : channels.map((channel, i) => (
          <div key={channel.id} className="flex items-center border-b border-border pr-4 last:border-b-0">
            <button
              type="button"
              data-row={i}
              tabIndex={i === sel ? 0 : -1}
              onFocus={() => setSel(i)}
              onClick={() => navigate(`/channels/c/${channel.id}`)}
              className="flex min-w-0 flex-1 items-center gap-4 px-5 py-3.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground">
                <Hash className="size-[17px]" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-[15px]">{channel.name}</span>
                <span className="truncate text-[13px] text-muted-foreground">{channel.description || "No description"}</span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {channel.memberCount} {channel.memberCount === 1 ? "person" : "people"}
                {channel.isPrivate ? " · private" : ""}
                {channel.agentsCanReply ? " · agents can reply" : ""}
              </span>
            </button>
            <Button
              size="sm"
              variant={channel.joined ? "outline" : "default"}
              className="w-[72px] shrink-0"
              onClick={() => onToggleJoin(channel)}
            >
              {channel.joined ? "Leave" : "Join"}
            </Button>
          </div>
        ))}
      </div>
    </main>
  );
}

function NewChannelDialog({ open, onOpenChange, companyId }: { open: boolean; onOpenChange: (open: boolean) => void; companyId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [agentsCanReply, setAgentsCanReply] = useState(true);
  const [isPrivate, setIsPrivate] = useState(false);
  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setAgentsCanReply(true);
    setIsPrivate(false);
  }, [open]);
  const create = useMutation({
    mutationFn: () => channelsApi.create(companyId, { name, description: description.trim() || null, agentsCanReply, isPrivate }),
    onSuccess: (channel) => {
      void queryClient.invalidateQueries({ queryKey: channelKeys.all });
      onOpenChange(false);
      navigate(`/channels/c/${channel.id}`);
    },
  });
  const slug = name.trim().replace(/^#+/, "").toLowerCase().replace(/\s+/g, "-");
  const canCreate = /^[a-z0-9][a-z0-9_-]*$/.test(slug) && !create.isPending;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New channel</DialogTitle>
          <DialogDescription>Channels keep threads about one subject together.</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (canCreate) create.mutate(); }}>
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="channel-name">Name</label>
            <div className="relative">
              <Hash className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input id="channel-name" className="pl-8" value={name} maxLength={60} placeholder="design" autoFocus onChange={(e) => setName(e.target.value)} />
            </div>
            {name && !/^[a-z0-9][a-z0-9_-]*$/.test(slug) ? (
              <p className="text-xs text-destructive">Use letters, numbers, dashes or underscores.</p>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="channel-description">Description <span className="font-normal text-muted-foreground">(optional)</span></label>
            <Textarea id="channel-description" rows={2} value={description} maxLength={500} placeholder="What this channel is for" onChange={(e) => setDescription(e.target.value)} />
          </div>
          <label className="flex items-start justify-between gap-4">
            <span className="flex flex-col">
              <span className="text-sm font-medium">Agents can reply</span>
              <span className="text-xs text-muted-foreground">@mention an agent in a thread and it replies there.</span>
            </span>
            <ToggleSwitch checked={agentsCanReply} onCheckedChange={setAgentsCanReply} aria-label="Agents can reply" />
          </label>
          <label className="flex items-start justify-between gap-4">
            <span className="flex flex-col">
              <span className="text-sm font-medium">Private</span>
              <span className="text-xs text-muted-foreground">Only members can see it or find it in Browse.</span>
            </span>
            <ToggleSwitch checked={isPrivate} onCheckedChange={setIsPrivate} aria-label="Private" />
          </label>
          {create.error ? <p className="text-sm text-destructive">{(create.error as Error).message}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={!canCreate}>
              {create.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
              Create channel
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Channels() {
  const params = useParams<{ section?: string; id?: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const { selectedCompanyId, selectedCompany } = useCompany() as ReturnType<typeof useCompany> & { selectedCompany?: { name?: string } | null };
  const [creatingChannel, setCreatingChannel] = useState(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const search = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();

  const section = (["unread", "saved", "browse", "new", "c", "t", "threads", "chats"].includes(params.section ?? "") ? params.section : "unread") as ChannelSection;
  const id = params.id ?? null;

  const channelsQuery = useQuery({
    queryKey: channelKeys.list(selectedCompanyId ?? ""),
    queryFn: () => channelsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const channels = channelsQuery.data ?? [];
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? ""),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const agentsById = useMemo(() => new Map((agentsQuery.data ?? []).map((a) => [a.id, a])), [agentsQuery.data]);
  const unreadQuery = useQuery({
    queryKey: channelKeys.threads(selectedCompanyId ?? "", "unread"),
    queryFn: () => channelsApi.threads(selectedCompanyId!, { view: "unread" }),
    enabled: !!selectedCompanyId,
  });
  const threadOpen = (section === "t" || section === "threads") && !!id;
  const threadDetail = threadOpen && id ? (queryClient.getQueryData(channelKeys.thread(id)) as ChannelThreadDetail | undefined) : undefined;
  const currentChannelId = section === "c" ? id : threadDetail?.channelId ?? null;

  // New comments anywhere in channels refresh the lists and the sidebar counts.
  useCompanyLiveEvent((event) => {
    if (!selectedCompanyId || event.type !== "activity.logged") return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (payload.entityType === "channel" || payload.action === "issue.comment_added") {
      void queryClient.invalidateQueries({ queryKey: ["channels", "threads"] });
      void queryClient.invalidateQueries({ queryKey: ["channels", "list"] });
    }
  });

  const toggleJoin = useMutation({
    mutationFn: async (channel: Channel) => {
      if (channel.joined) await channelsApi.leave(channel.id);
      else await channelsApi.join(channel.id);
      return channel;
    },
    onSuccess: (channel) => {
      void queryClient.invalidateQueries({ queryKey: channelKeys.all });
      pushToast({ title: channel.joined ? `Left #${channel.name}` : `Joined #${channel.name}`, tone: "success" });
    },
  });

  const newThread = useCallback(() => {
    const target = currentChannelId ?? channels.find((c) => c.joined)?.id ?? null;
    navigate(target ? `/channels/new?channel=${target}` : "/channels/new");
  }, [currentChannelId, channels, navigate]);

  // Keyboard: N starts a thread, R replies, Esc goes back to the channel.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (document.querySelector("[role=dialog]")) return;
      if (event.key === "n" || event.key === "N") { event.preventDefault(); newThread(); }
      else if ((event.key === "r" || event.key === "R") && threadOpen) { event.preventDefault(); replyRef.current?.focus(); }
      else if (event.key === "Escape" && section === "threads" && id) { navigate("/channels/threads"); }
      else if (event.key === "Escape" && section === "t" && currentChannelId) { navigate(`/channels/c/${currentChannelId}`); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [newThread, section, currentChannelId, navigate, threadOpen, id]);

  if (!selectedCompanyId) {
    return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">Pick a company to see its channels.</div>;
  }

  const currentChannel = section === "c" ? channels.find((c) => c.id === id) ?? null : null;
  let content: ReactNode;
  if (threadOpen && id) {
    content = <ThreadView key={id} threadId={id} fromInbox={section === "threads"} highlightId={search.get("c")} channels={channels} agentsById={agentsById} replyRef={replyRef} />;
  } else if (section === "threads") {
    content = <main className="hidden flex-1 items-center justify-center text-sm text-muted-foreground md:flex">Select a thread</main>;
  } else if (section === "new") {
    content = channelsQuery.isLoading
      ? <main className="flex flex-1 items-center justify-center"><Loader2 className="size-4 animate-spin text-muted-foreground" /></main>
      : <NewThread key={search.get("channel") ?? "new"} channels={channels} initialChannelId={search.get("channel")} companyId={selectedCompanyId} />;
  } else if (section === "browse") {
    content = (
      <BrowseChannels
        channels={channels}
        companyName={selectedCompany?.name ?? "this company"}
        onNewChannel={() => setCreatingChannel(true)}
        onToggleJoin={(c) => toggleJoin.mutate(c)}
      />
    );
  } else if (section === "c") {
    content = currentChannel ? (
      <ThreadList key={currentChannel.id} companyId={selectedCompanyId} section="c" channel={currentChannel} agentsById={agentsById} onJoin={(c) => toggleJoin.mutate(c)} />
    ) : channelsQuery.isLoading ? (
      <main className="flex flex-1 items-center justify-center"><Loader2 className="size-4 animate-spin text-muted-foreground" /></main>
    ) : (
      <main className="flex flex-1 items-center justify-center text-sm text-muted-foreground">This channel doesn't exist or is private.</main>
    );
  } else {
    content = (
      <ThreadList
        key={section}
        companyId={selectedCompanyId}
        section={section === "saved" ? "saved" : "unread"}
        channel={null}
        agentsById={agentsById}
        onJoin={(c) => toggleJoin.mutate(c)}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col md:flex-row">
      {section !== "threads" && section !== "chats" && (
        <nav aria-label="Channel views" className="flex shrink-0 gap-1 border-b border-border px-3 py-2 md:hidden">
          <Link to="/channels/chats" className={rowButton}>Chats</Link>
          <Link to="/channels/threads" className={rowButton}>Threads</Link>
        </nav>
      )}
      <ChannelsSidebar
        companyId={selectedCompanyId}
        channels={channels}
        agents={agentsQuery.data ?? []}
        selectedId={id}
        section={section}
        currentChannelId={currentChannelId}
        unreadCount={unreadQuery.data?.length ?? 0}
        onNewThread={newThread}
        onNewChannel={() => setCreatingChannel(true)}
      />
      {section === "chats" ? <div className="hidden min-w-0 flex-1 md:flex">{content}</div> : content}
      <NewChannelDialog open={creatingChannel} onOpenChange={setCreatingChannel} companyId={selectedCompanyId} />
    </div>
  );
}
