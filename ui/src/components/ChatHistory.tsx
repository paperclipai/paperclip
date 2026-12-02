import { useState } from "react";
import { History } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { sessionPath, sessionsLocationState, useSessionRows } from "@/hooks/useSessions";
import { Link } from "@/lib/router";
import { formatSessionAge, sessionActivityAt } from "@/lib/sessions";
import { agentRouteRef } from "@/lib/utils";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";

function historyGroup(date: Date, now: Date) {
  const utcDay = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
  const days = (utcDay(now) - utcDay(date)) / 86_400_000;
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Last week";
  if (days <= 14) return "2 weeks ago";
  if (days <= 21) return "3 weeks ago";
  return "Older";
}

const sourceLabels: Partial<Record<NonNullable<Issue["originKind"]>, string>> = {
  chat_channel: "Channel",
  onboarding_chat: "Onboarding",
  routine_execution: "Loop",
  linear_bridge: "Linear",
  automation_conversation: "Automation",
};

function ChatHistoryRows() {
  const { active, archived } = useSessionRows();
  const { chats, agents, enabled } = useAgentChatNavigation();
  const { current } = useAccountIdentity();
  if (!current) return null;

  const agentRefs = new Map(agents.data?.map(agent => [agent.id, agent.status === "terminated" ? agent.id : agentRouteRef(agent)]));
  const chatsById = new Map((enabled ? chats.data ?? [] : []).map(chat => [chat.id, chat]));
  const rows = new Map([...active.data ?? [], ...archived.data ?? []].map(session => [session.id, session]));
  for (const chat of chatsById.values()) rows.set(chat.id, chat);
  const ordered = [...rows.values()].map(issue => ({ issue, date: sessionActivityAt(issue) }))
    .sort((left, right) => right.date.getTime() - left.date.getTime());
  const now = new Date();
  const groups = new Map<string, typeof ordered>();
  for (const item of ordered) {
    const group = historyGroup(item.date, now);
    const items = groups.get(group);
    if (items) items.push(item);
    else groups.set(group, [item]);
  }
  const queries = enabled ? [active, archived, chats] : [active, archived];
  const loading = queries.some(query => query.isPending);
  const failed = queries.filter(query => query.isError);
  return <>
    {!ordered.length && <p className="px-2 py-2 text-sm text-muted-foreground">
      {loading ? "Loading chats…" : failed.length ? "Couldn’t load all chats." : "No chats yet."}
    </p>}
    {failed.length > 0 && <DropdownMenuItem onSelect={event => {
      event.preventDefault();
      for (const query of failed) void query.refetch();
    }}>Retry loading chats</DropdownMenuItem>}
    {[...groups].map(([group, items], index) => <DropdownMenuGroup key={group}>
      {index > 0 && <DropdownMenuSeparator />}
      <DropdownMenuLabel className="text-xs text-muted-foreground">{group}</DropdownMenuLabel>
      {items.map(({ issue, date }) => {
        const agentId = issue.conversationAgentId;
        const isChat = !!agentId && chatsById.has(issue.id);
        const source = issue.originKind ? sourceLabels[issue.originKind] : undefined;
        return <DropdownMenuItem asChild key={issue.id}>
          <Link to={isChat ? `/chats/${encodeURIComponent(agentRefs.get(agentId) ?? agentId)}` : sessionPath(issue)}
            state={isChat ? undefined : sessionsLocationState()} disableIssueQuicklook>
            <span className="flex size-2 shrink-0 items-center justify-center">
              {issue.isUnreadForMe && <span className="size-1.5 rounded-full bg-primary" role="img" aria-label="Unread replies" />}
            </span>
            <span className="min-w-0 flex-1 truncate" title={issue.title}>{issue.title}</span>
            {source && <span className="shrink-0 text-xs text-muted-foreground">{source}</span>}
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground" title={date.toLocaleString()}>{formatSessionAge(date, now)}</span>
          </Link>
        </DropdownMenuItem>;
      })}
    </DropdownMenuGroup>)}
  </>;
}

export function ChatHistory({ inline = false }: { inline?: boolean }) {
  const [open, setOpen] = useState(false);
  return <div data-floating-chat-history={!inline || undefined} className={inline ? undefined : "fixed bottom-3 right-3 z-30"}>
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        {inline
          ? <Button type="button" variant="ghost" size="sm">All chats and sessions</Button>
          : <Button type="button" variant="outline" size="icon-sm" className="rounded-full bg-background shadow-sm"
              aria-label="Chat history" title="Chat history"><History aria-hidden /></Button>}
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align={inline ? "start" : "end"} className="w-80 max-w-(--radix-dropdown-menu-content-available-width)">
        <DropdownMenuLabel>Chat history</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {open && <ChatHistoryRows />}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}
