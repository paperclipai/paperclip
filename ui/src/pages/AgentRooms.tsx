import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Loader2, MessagesSquare, Plus, Send, Users } from "lucide-react";
import type { Agent, AgentRoom, AgentRoomDetail, AgentRoomMessage } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Link, useNavigate, useParams } from "@/lib/router";
import { agentRoomsApi } from "../api/agentRooms";
import { agentsApi } from "../api/agents";
import { MarkdownBody } from "../components/MarkdownBody";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useCompanyLiveEvent } from "../context/LiveUpdatesProvider";
import { queryKeys } from "../lib/queryKeys";
import { cn, formatDateTime } from "../lib/utils";

const roomKeys = {
  list: (companyId: string) => ["agent-rooms", companyId] as const,
  detail: (roomId: string) => ["agent-rooms", "detail", roomId] as const,
};

function relativeTime(iso: string | null) {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function CreateRoomDialog({
  open,
  onOpenChange,
  agents,
  companyId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: Agent[];
  companyId: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [leadId, setLeadId] = useState<string | null>(null);
  const choosable = useMemo(
    () => [...agents]
      .filter((agent) => agent.status !== "terminated")
      .sort((a, b) => Number(b.status !== "paused") - Number(a.status !== "paused") || a.name.localeCompare(b.name)),
    [agents],
  );

  useEffect(() => {
    if (!open) return;
    setName("");
    setTopic("");
    setSelected([]);
    setLeadId(null);
  }, [open]);

  const create = useMutation({
    mutationFn: () =>
      agentRoomsApi.create(companyId, {
        name: name.trim(),
        topic: topic.trim() || null,
        agentIds: selected,
        leadAgentId: leadId && selected.includes(leadId) ? leadId : selected[0],
      }),
    onSuccess: (room) => {
      void queryClient.invalidateQueries({ queryKey: roomKeys.list(companyId) });
      onOpenChange(false);
      navigate(`/rooms/${room.id}`);
    },
  });

  const toggle = (agentId: string, checked: boolean) => {
    setSelected((current) => (checked ? [...current, agentId] : current.filter((id) => id !== agentId)));
  };
  const effectiveLead = leadId && selected.includes(leadId) ? leadId : selected[0] ?? null;
  const canCreate = name.trim().length > 0 && selected.length > 0 && !create.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New room</DialogTitle>
          <DialogDescription>
            Pick the agents to bring in. Messages that address nobody go to the lead, who can pull others in.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (canCreate) create.mutate();
          }}
        >
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="room-name">Name</label>
            <Input id="room-name" value={name} maxLength={80} placeholder="Launch planning" onChange={(e) => setName(e.target.value)} autoFocus />
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="room-topic">Topic <span className="text-muted-foreground font-normal">(optional)</span></label>
            <Input id="room-topic" value={topic} maxLength={500} placeholder="What this room is for" onChange={(e) => setTopic(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <div className="text-sm font-medium">Agents</div>
            <div className="max-h-64 overflow-y-auto rounded-md border divide-y">
              {choosable.length === 0 ? (
                <div className="p-3 text-sm text-muted-foreground">No agents yet.</div>
              ) : choosable.map((agent) => {
                const checked = selected.includes(agent.id);
                return (
                  <div key={agent.id} className="flex items-center gap-3 px-3 py-2">
                    <Checkbox id={`room-agent-${agent.id}`} checked={checked} onCheckedChange={(value) => toggle(agent.id, value === true)} />
                    <label htmlFor={`room-agent-${agent.id}`} className="flex min-w-0 flex-1 items-center gap-2 text-sm cursor-pointer">
                      <AgentAvatar agent={agent} size={24} />
                      <span className="truncate">{agent.name}</span>
                      {agent.status === "paused" ? <span className="text-xs text-muted-foreground">paused</span> : null}
                    </label>
                    {checked ? (
                      <button
                        type="button"
                        className={cn(
                          "rounded-full px-2 py-0.5 text-xs",
                          effectiveLead === agent.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent",
                        )}
                        onClick={() => setLeadId(agent.id)}
                      >
                        {effectiveLead === agent.id ? "Lead" : "Make lead"}
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
          {create.error ? <p className="text-sm text-destructive">{(create.error as Error).message}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={!canCreate}>
              {create.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
              Create room
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MessageRow({ message, agentsById }: { message: AgentRoomMessage; agentsById: Map<string, Agent> }) {
  const agent = message.authorAgentId ? agentsById.get(message.authorAgentId) : undefined;
  const isPerson = !message.authorAgentId;
  return (
    <div className="flex gap-3 px-4 py-2 hover:bg-accent/30">
      <div className="pt-0.5">
        {isPerson ? (
          <div className="flex size-8 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary">
            {message.authorName.slice(0, 1).toUpperCase()}
          </div>
        ) : (
          <AgentAvatar agent={agent ?? { id: message.authorAgentId ?? undefined, name: message.authorName }} size={32} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-semibold">{message.authorName}</span>
          <span className="text-xs text-muted-foreground" title={formatDateTime(message.createdAt)}>
            {relativeTime(message.createdAt)}
          </span>
        </div>
        <MarkdownBody className="text-sm">{message.body}</MarkdownBody>
      </div>
    </div>
  );
}

function RoomView({ roomId, agentsById }: { roomId: string; agentsById: Map<string, Agent> }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [draft, setDraft] = useState("");
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const roomQuery = useQuery({
    queryKey: roomKeys.detail(roomId),
    queryFn: () => agentRoomsApi.get(roomId),
    refetchInterval: (query) => {
      const data = query.state.data as AgentRoomDetail | undefined;
      return data && !data.waitingForPerson ? 10_000 : false;
    },
  });
  const room = roomQuery.data;

  useEffect(() => {
    setBreadcrumbs([{ label: "Rooms", href: "/rooms" }, { label: room?.name ?? "Room" }]);
  }, [setBreadcrumbs, room?.name]);

  useCompanyLiveEvent((event) => {
    if (!room) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const memberIds = room.members.map((m) => m.agentId);
    const touchesRoom =
      (event.type === "activity.logged" && (payload.entityId === room.issueId || payload.entityId === room.id)) ||
      (event.type === "heartbeat.run.status" && typeof payload.agentId === "string" && memberIds.includes(payload.agentId));
    if (touchesRoom) void queryClient.invalidateQueries({ queryKey: roomKeys.detail(roomId) });
  });

  const messageCount = room?.messages.length ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messageCount, roomId]);

  const send = useMutation({
    mutationFn: (body: string) => agentRoomsApi.postMessage(roomId, { body, clientRequestId: crypto.randomUUID() }),
    onSuccess: () => {
      setDraft("");
      void queryClient.invalidateQueries({ queryKey: roomKeys.detail(roomId) });
      if (selectedCompanyId) void queryClient.invalidateQueries({ queryKey: roomKeys.list(selectedCompanyId) });
    },
  });

  const archive = useMutation({
    mutationFn: () => agentRoomsApi.archive(roomId),
    onSuccess: () => {
      if (selectedCompanyId) void queryClient.invalidateQueries({ queryKey: roomKeys.list(selectedCompanyId) });
      navigate("/rooms");
    },
  });

  const mentionOptions = useMemo(() => {
    if (!room || mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return room.members.filter((m) => m.name.toLowerCase().includes(q)).slice(0, 6);
  }, [room, mentionQuery]);

  const updateMentionQuery = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const match = /(^|\s)@([\w ]{0,30})$/.exec(before);
    setMentionQuery(match ? match[2] : null);
  };

  const insertMention = (name: string) => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret).replace(/@([\w ]{0,30})$/, `@${name} `);
    const next = before + draft.slice(caret);
    setDraft(next);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(before.length, before.length);
    });
  };

  const submit = () => {
    const body = draft.trim();
    if (!body || send.isPending) return;
    send.mutate(body);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOptions.length > 0 && (event.key === "Tab" || event.key === "Enter")) {
      event.preventDefault();
      insertMention(mentionOptions[0]!.name);
      return;
    }
    if (event.key === "Escape") setMentionQuery(null);
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  if (roomQuery.isLoading) {
    return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /></div>;
  }
  if (!room) {
    return <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">Room not found.</div>;
  }

  const activeMember = room.members.find((m) => m.agentId === room.activeAgentId);
  const queued = room.turnQueue
    .map((id) => room.members.find((m) => m.agentId === id)?.name)
    .filter((name): name is string => !!name);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{room.name}</div>
          {room.topic ? <div className="truncate text-xs text-muted-foreground">{room.topic}</div> : null}
        </div>
        <div className="flex items-center -space-x-1.5">
          {room.members.map((member) => (
            <span key={member.agentId} title={`${member.name}${member.agentId === room.leadAgentId ? " (lead)" : ""}`}
              className={cn("rounded-full ring-2 ring-background", member.agentId === room.activeAgentId && "ring-primary")}>
              <AgentAvatar agent={agentsById.get(member.agentId) ?? { id: member.agentId, name: member.name }} size={24} />
            </span>
          ))}
        </div>
        <Button variant="ghost" size="icon" title="Archive room" disabled={archive.isPending}
          onClick={() => { if (window.confirm(`Archive ${room.name}?`)) archive.mutate(); }}>
          <Archive className="size-4" />
        </Button>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-3">
        {room.messages.length === 0 ? (
          <div className="mx-auto mt-16 max-w-sm px-4 text-center text-sm text-muted-foreground">
            <MessagesSquare className="mx-auto mb-3 size-8 opacity-50" />
            Say hello. Type @ to address a specific agent; anything else goes to{" "}
            {room.members.find((m) => m.agentId === room.leadAgentId)?.name ?? "the lead"}.
          </div>
        ) : room.messages.map((message) => (
          <MessageRow key={message.id} message={message} agentsById={agentsById} />
        ))}
      </div>

      <div className="border-t px-4 pb-4 pt-2">
        <div className="mb-1.5 h-5 text-xs text-muted-foreground">
          {activeMember ? (
            <span className="inline-flex items-center gap-1.5">
              <Loader2 className="size-3 animate-spin" />
              {activeMember.name} is replying
              {queued.length ? `, then ${queued.join(", ")}` : ""}
            </span>
          ) : queued.length ? (
            <span>Up next: {queued.join(", ")}</span>
          ) : null}
        </div>
        <div className="relative">
          {mentionOptions.length > 0 ? (
            <div className="absolute bottom-full left-0 z-10 mb-1 w-64 overflow-hidden rounded-md border bg-popover shadow-md">
              {mentionOptions.map((member) => (
                <button key={member.agentId} type="button"
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent"
                  onMouseDown={(e) => { e.preventDefault(); insertMention(member.name); }}>
                  <AgentAvatar agent={agentsById.get(member.agentId) ?? { id: member.agentId, name: member.name }} size={20} />
                  {member.name}
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex items-end gap-2">
            <Textarea
              ref={textareaRef}
              value={draft}
              rows={2}
              placeholder={`Message ${room.name}`}
              className="min-h-[44px] resize-none"
              onChange={(e) => { setDraft(e.target.value); updateMentionQuery(e.target.value, e.target.selectionStart); }}
              onKeyDown={onKeyDown}
              onBlur={() => setMentionQuery(null)}
            />
            <Button size="icon" disabled={!draft.trim() || send.isPending} onClick={submit} title="Send">
              {send.isPending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            </Button>
          </div>
          {send.error ? <p className="mt-1 text-xs text-destructive">{(send.error as Error).message}</p> : null}
        </div>
      </div>
    </div>
  );
}

function RoomListItem({ room, active }: { room: AgentRoom; active: boolean }) {
  return (
    <Link to={`/rooms/${room.id}`}
      className={cn("block rounded-md px-3 py-2 text-sm hover:bg-accent", active && "bg-accent")}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">{room.name}</span>
        {room.activeAgentId ? <Loader2 className="size-3 animate-spin text-muted-foreground" /> : null}
        <span className="text-xs text-muted-foreground">{relativeTime(room.lastMessageAt ?? room.updatedAt)}</span>
      </div>
      <div className="truncate text-xs text-muted-foreground">
        {room.lastMessagePreview ?? room.members.map((m) => m.name).join(", ")}
      </div>
    </Link>
  );
}

export function AgentRooms() {
  const { roomId } = useParams<{ roomId?: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!roomId) setBreadcrumbs([{ label: "Rooms" }]);
  }, [roomId, setBreadcrumbs]);

  const roomsQuery = useQuery({
    queryKey: roomKeys.list(selectedCompanyId ?? ""),
    queryFn: () => agentRoomsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? ""),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const agentsById = useMemo(() => new Map((agentsQuery.data ?? []).map((a) => [a.id, a])), [agentsQuery.data]);
  const rooms = roomsQuery.data ?? [];

  useCompanyLiveEvent((event) => {
    if (!selectedCompanyId) return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const issueIds = new Set(rooms.map((r) => r.issueId));
    if (
      (event.type === "activity.logged" && (payload.entityType === "room" || issueIds.has(String(payload.entityId)))) ||
      event.type === "heartbeat.run.status"
    ) {
      void queryClient.invalidateQueries({ queryKey: roomKeys.list(selectedCompanyId) });
    }
  });

  return (
    <div className="flex h-full min-h-0">
      <aside className={cn("w-full shrink-0 flex-col border-r md:flex md:w-72", roomId ? "hidden" : "flex")}>
        <div className="flex items-center justify-between px-3 py-3">
          <div className="flex items-center gap-2 font-semibold"><Users className="size-4" /> Rooms</div>
          <Button size="sm" variant="ghost" onClick={() => setCreating(true)} disabled={!selectedCompanyId}>
            <Plus className="size-4" /> New
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
          {roomsQuery.isLoading ? (
            <div className="px-3 py-2 text-sm text-muted-foreground">Loading…</div>
          ) : rooms.length === 0 ? (
            <div className="px-3 py-2 text-sm text-muted-foreground">No rooms yet.</div>
          ) : rooms.map((room) => <RoomListItem key={room.id} room={room} active={room.id === roomId} />)}
        </div>
      </aside>
      <section className={cn("min-w-0 flex-1 flex-col", roomId ? "flex" : "hidden md:flex")}>
        {roomId ? (
          <RoomView key={roomId} roomId={roomId} agentsById={agentsById} />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <MessagesSquare className="size-10 text-muted-foreground/60" />
            <div className="max-w-sm text-sm text-muted-foreground">
              A room is one conversation with several agents. Everyone sees the whole thread, and agents reply in turn when you address them.
            </div>
            <Button onClick={() => setCreating(true)} disabled={!selectedCompanyId}><Plus className="size-4" /> New room</Button>
          </div>
        )}
      </section>
      {selectedCompanyId ? (
        <CreateRoomDialog open={creating} onOpenChange={setCreating} agents={agentsQuery.data ?? []} companyId={selectedCompanyId} />
      ) : null}
    </div>
  );
}
