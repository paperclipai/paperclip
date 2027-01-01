import { uiStyle } from "@/lib/ui-refresh";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Agent } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { personInitials } from "@/components/chat-sharing/DirectChatPeopleNav";
import { directChatPath } from "@/lib/direct-chat-path";
import { Link } from "@/lib/router";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem } from "@/components/ui/command";

export interface AgentChatPickerPerson {
  id: string;
  name: string;
  image: string | null;
  preview: string;
  /** True when `preview` is text of a message, which is work content. */
  hasMessages?: boolean;
  /** True when the preview is only the start of the message: it is masked in session replay. */
  previewCut?: boolean;
  unread: number;
}

/** People entries mounted in the picker at first, and added by each "Show more". */
const PICKER_PEOPLE_LIMIT = 4;
const PICKER_PEOPLE_BATCH = 8;

export interface AgentChatPickerProps {
  agents: Agent[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (agent: Agent, signal?: AbortSignal) => void | Promise<void>;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  existingChatAgentIds?: readonly string[];
  unreadMessageCounts?: ReadonlyMap<string, number>;
  renderAgentIcon?: (agent: Agent) => ReactNode;
  /**
   * People the viewer can also talk to, listed above the agents as picker
   * entries, so the arrow keys and Enter reach them as they reach agents.
   */
  people?: readonly AgentChatPickerPerson[];
  onSelectPerson?: (personId: string) => void;
  /** Set while the viewer has conversations older than the ones listed; `load` reads the next page of them. */
  peopleOlder?: { load: () => void; loading: boolean } | null;
  /** A failed read of the people, shown above the list with a retry. */
  peopleFailure?: { message: string; onRetry: () => void } | null;
  trigger?: ReactNode;
}

export function AgentChatPicker({ open, onOpenChange, trigger, ...props }: AgentChatPickerProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent aria-describedby={undefined} className="gap-0 overflow-hidden p-0 sm:max-w-md">
        <div className="px-4 pt-4 pb-3">
          <DialogTitle>Chat with an agent</DialogTitle>
          {props.existingChatAgentIds && <p className="mt-2 text-sm text-muted-foreground">One conversation per agent. Pick up where you left off.</p>}
        </div>
        {/* The dialog unmounts its content on close, so each search starts empty. */}
        <AgentChatPickerResults key={String(open)} {...props} onComplete={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function AgentChatPickerResults({ agents, onSelect, onComplete, loading, error, onRetry, existingChatAgentIds, unreadMessageCounts, renderAgentIcon, people, onSelectPerson, peopleFailure, peopleOlder }: Omit<AgentChatPickerProps, "open" | "onOpenChange"> & { onComplete: () => void }) {
  const existingIds = useMemo(() => new Set(existingChatAgentIds), [existingChatAgentIds]);
  const orderedAgents = useMemo(() => {
    if (!unreadMessageCounts || unreadMessageCounts.size === 0) return agents;
    const unread: Agent[] = [];
    const read: Agent[] = [];
    for (const agent of agents) {
      if ((unreadMessageCounts.get(agent.id) ?? 0) > 0) unread.push(agent);
      else read.push(agent);
    }
    return unread.length > 0 ? [...unread, ...read] : agents;
  }, [agents, unreadMessageCounts]);
  const mounted = useRef(false);
  const selection = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; selection.current?.abort(); };
  }, []);
  const [search, setSearch] = useState("");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  async function selectAgent(agent: Agent) {
    if (openingId) return;
    setOpeningId(agent.id);
    setSelectionError(null);
    const request = new AbortController();
    selection.current = request;
    try {
      await onSelect(agent, request.signal);
      if (mounted.current) onComplete();
    } catch (error) {
      setSelectionError(error instanceof Error ? error.message : "Couldn’t open chat. Try again.");
    } finally {
      setOpeningId(null);
    }
  }
  // The entries a search matches, a few at a time: the list of people can be
  // the whole company. "Show more" reveals the next batch, so every match stays reachable.
  const [peopleShown, setPeopleShown] = useState(PICKER_PEOPLE_LIMIT);
  const matchedPeople = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return (people ?? []).filter((person) => !needle || person.name.toLocaleLowerCase().includes(needle));
  }, [people, search]);
  const visiblePeople = matchedPeople.slice(0, peopleShown);
  const hiddenPeople = matchedPeople.length - visiblePeople.length;
  const peopleGroup = visiblePeople.length > 0 || peopleOlder ? (
            <CommandGroup heading="People">
              {visiblePeople.map((person) => (
                <CommandItem
                  key={person.id}
                  value={`person:${person.id}`}
                  keywords={[person.name]}
                  onSelect={() => { onSelectPerson?.(person.id); onComplete(); }}
                  disabled={openingId !== null}
                  className="p-0"
                >
                  {/* The row is a link, so the conversation opens in a new tab and its
                      address can be copied. A plain click and Enter select the row. */}
                  <Link
                    to={directChatPath(person.id)}
                    tabIndex={-1}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) event.stopPropagation();
                      else event.preventDefault();
                    }}
                    className="flex min-w-0 flex-1 items-center gap-3 px-3 py-3 text-inherit no-underline"
                  >
                    <Avatar className="size-8">
                      {person.image ? <AvatarImage src={person.image} alt="" /> : null}
                      <AvatarFallback>{personInitials(person.name)}</AvatarFallback>
                    </Avatar>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate font-medium">{person.name}</span>
                      <span className={cn("truncate text-xs text-muted-foreground", person.hasMessages ? (person.previewCut ? ANALYTICS_MASK_CLASS : ANALYTICS_WORK_CONTENT_CLASS) : null)}>{person.preview}</span>
                    </span>
                    {person.unread > 0 && <Badge variant="ghost" aria-label={`${person.unread} unread ${person.unread === 1 ? "message" : "messages"} from ${person.name}`} className="count-unread shrink-0">{person.unread}</Badge>}
                  </Link>
                </CommandItem>
              ))}
              {hiddenPeople > 0 ? (
                <CommandItem
                  value="people:more"
                  keywords={matchedPeople.slice(peopleShown).map((person) => person.name)}
                  onSelect={() => setPeopleShown((count) => count + PICKER_PEOPLE_BATCH)}
                  className="px-3 py-2 text-xs text-muted-foreground"
                >
                  Show {Math.min(hiddenPeople, PICKER_PEOPLE_BATCH)} more {hiddenPeople === 1 ? "person" : "people"}
                </CommandItem>
              ) : peopleOlder ? (
                // Mounted during a search too: the person searched for may be in an older conversation.
                <CommandItem
                  value="people:older"
                  forceMount
                  disabled={peopleOlder.loading}
                  onSelect={() => { setPeopleShown((count) => count + PICKER_PEOPLE_BATCH); peopleOlder.load(); }}
                  className="px-3 py-2 text-xs text-muted-foreground"
                >
                  {peopleOlder.loading ? "Loading older conversations…" : "Show older conversations"}
                </CommandItem>
              ) : null}
            </CommandGroup>
  ) : null;
  return (
    <Command>
      <CommandInput
        aria-label="Search agents by name or role"
        placeholder="Search by name or role…"
        value={search}
        onValueChange={setSearch}
      />
      {selectionError && <p role="alert" className="px-4 py-3 text-sm text-destructive">{selectionError}</p>}
      {openingId && <p role="status" className="sr-only">Opening conversation…</p>}
      {peopleFailure ? (
        <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm">
          <p className="min-w-0 flex-1">Couldn’t load people. {peopleFailure.message}</p>
          <Button variant="outline" size="sm" onClick={peopleFailure.onRetry}>Retry</Button>
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="flex flex-col items-start gap-2 p-4 text-sm">
          <p>Couldn’t load agents. Try again.</p>
          {onRetry && <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>}
        </div>
      ) : loading ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">Loading agents…</p>
      ) : null}
      {error || loading ? (
        // People load on their own: they stay reachable while agents load or fail.
        peopleGroup ? <CommandList>{peopleGroup}</CommandList> : null
      ) : (
        <CommandList>
          <CommandEmpty>
            <div className="flex flex-col items-center gap-2 px-4">
              <span>{agents.length ? `No agents match “${search}”` : "No agents yet."}</span>
              {agents.length ? <>
                <span className="text-xs text-muted-foreground">Try another name or role.</span>
                <Button variant="ghost" size="sm" onClick={() => setSearch("")}>Clear search</Button>
              </> : <span className="text-xs text-muted-foreground">Create an agent from the Agents page to start chatting.</span>}
            </div>
          </CommandEmpty>
          {peopleGroup}
          <CommandGroup>
            {orderedAgents.map((agent) => {
              const unreadCount = unreadMessageCounts?.get(agent.id) ?? 0;
              return (
                <CommandItem
                  key={agent.id}
                  value={agent.id}
                  keywords={[agent.name, agent.title ?? "", agent.role]}
                  onSelect={() => { void selectAgent(agent); }}
                  disabled={openingId !== null}
                  className="gap-3 px-3 py-3"
                >
                  {renderAgentIcon ? renderAgentIcon(agent) : <AgentAvatar agent={agent} size={32} />}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate font-medium">{agent.name}</span>
                    <span className="truncate text-xs text-muted-foreground">{agent.title ?? agent.role}</span>
                  </span>
                  {unreadCount > 0 && <Badge variant="ghost" aria-label={`${unreadCount} unread ${unreadCount === 1 ? "message" : "messages"} from ${agent.name}`} className={uiStyle("shrink-0 bg-primary font-mono tabular-nums text-primary-foreground", "shrink-0 count-unread")}>{unreadCount}</Badge>}
                  {existingChatAgentIds && <span className="shrink-0 text-xs text-muted-foreground">{existingIds.has(agent.id) ? "Open chat" : "New chat"}</span>}
                  {agent.status === "paused" && <span className="text-xs text-(--status-agent-paused)">Paused</span>}
                  {agent.status === "terminated" && <span className="text-xs text-muted-foreground">Terminated</span>}
                  {agent.status === "pending_approval" && <span className="text-xs text-muted-foreground">Awaiting approval</span>}
                </CommandItem>
              );
            })}
          </CommandGroup>
        </CommandList>
      )}
    </Command>
  );
}
