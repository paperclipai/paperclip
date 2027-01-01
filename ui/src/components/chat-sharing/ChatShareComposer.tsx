import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCompany } from "@/context/CompanyContext";
import { applyCompanyPrefix } from "@/lib/company-routes";
import { CHAT_SHARE_MAX_ITEMS, CHAT_SHARE_MAX_NOTE_LENGTH, CHAT_SHARE_MAX_RECIPIENTS, type ChatShareBlockReason } from "@paperclipai/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, MessageSquareQuote, TriangleAlert, X } from "lucide-react";
import { agentChatsApi } from "@/api/agentChats";
import { chatSharesApi } from "@/api/chatShares";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { useToast } from "@/context/ToastContext";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { isAgentTaskTarget } from "@/lib/company-members";
import { createUuid } from "@/lib/uuid";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { issueDetailQueryOptions } from "@/lib/issueDetailQuery";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { taskChatComposerSurfaceClasses } from "../task-chat/composer-surface";
import { ChatShareExcerpt, type ExcerptFile } from "./ChatShareExcerpt";
import { useChatShareSelection, type ChatShareDraftRecipient } from "./selection";
import { describeSelection, shareRefsForItem } from "./share-items";

type Person = ChatShareDraftRecipient;

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase();
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function PersonAvatar({ person }: { person: Person }) {
  if (person.kind === "agent") return <AgentAvatar agent={person.agent} name={person.name} size={20} />;
  return (
    <Avatar size="xs">
      {person.image ? <AvatarImage src={person.image} alt="" /> : null}
      <AvatarFallback>{initials(person.name)}</AvatarFallback>
    </Avatar>
  );
}

const SHEET = "absolute size-11 rounded-md border border-(--chat-share-sheet-edge) bg-(--chat-share-paper) [filter:var(--chat-share-sheet-shadow)]";

/** One square card per picked item, up to three, so the stack reads as "this many things". */
export function ChatShareStack({ count }: { count: number }) {
  const right = count >= 2;
  const left = count >= 3;
  return (
    <span
      aria-hidden
      data-chat-share-stack={Math.min(Math.max(count, 1), 3)}
      className={cn("relative block h-16 shrink-0", left && right ? "w-(--sz-60px)" : right ? "w-13" : "w-11")}
    >
      {left ? <span className={cn(SHEET, "top-3 left-1 rotate-(--chat-share-tilt-left)")} /> : null}
      {right ? <span className={cn(SHEET, "top-3 rotate-(--chat-share-tilt-right)", left ? "left-3.5" : "left-1.5")} /> : null}
      <span className={cn(SHEET, "top-2.5 flex items-center justify-center text-(--chat-share-ink)", left ? "left-2" : "left-0")}>
        <MessageSquareQuote className="size-5" />
      </span>
    </span>
  );
}

/**
 * Tells the stylesheet how much room the form has: the space between the top
 * of its thread and its own bottom edge. The dock holds the form's bottom edge
 * in place, so the form grows upward; a share of the viewport alone does not
 * count the page header, the tabs or the navigation bar, and on a short screen
 * the form's top would go under them. The stylesheet owns the cap and the gap.
 */
function useRoomInsideThread() {
  const ref = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    const form = ref.current;
    const thread = form?.closest<HTMLElement>('[data-testid="task-chat-thread"]');
    if (!form || !thread) return;
    const measure = () => {
      const room = form.getBoundingClientRect().bottom - thread.getBoundingClientRect().top;
      form.style.setProperty("--chat-share-room", `${Math.max(0, Math.round(room))}px`);
    };
    measure();
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(thread);
    observer?.observe(form);
    return () => {
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      observer?.disconnect();
      form.style.removeProperty("--chat-share-room");
    };
  }, []);
  return ref;
}

export function ChatShareComposer({
  companyId,
  issueId,
  currentUserId,
  mobile,
  streamlined,
  selectionText,
  filesByComment,
}: {
  companyId: string;
  issueId: string;
  currentUserId: string | null;
  /** The picked rows as text, for the message posted to an agent's chat. */
  selectionText: () => string;
  /** Files attached to each picked message, shown by name in the preview. */
  filesByComment?: ReadonlyMap<string, readonly ExcerptFile[]>;
  mobile: boolean;
  streamlined: boolean;
}) {
  const selection = useChatShareSelection()!;
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const { draft, setDraft } = selection;
  const { recipients, note } = draft;
  const setRecipients = (update: (current: readonly Person[]) => readonly Person[]) =>
    setDraft((current) => ({ ...current, recipients: update(current.recipients) }));
  const setNote = (next: string) => setDraft((current) => ({ ...current, note: next }));
  const [query, setQuery] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const formRef = useRoomInsideThread();

  const directory = useQuery(companyUserDirectoryQueryOptions(companyId));
  const issue = useQuery(issueDetailQueryOptions(issueId));
  const agents = useQuery(companyAgentsQuery(companyId));
  const people = useMemo<Person[]>(
    () =>
      (directory.data?.users ?? [])
        .filter((entry) => entry.principalId !== currentUserId)
        .map((entry): Person => ({
          kind: "user",
          id: entry.principalId,
          name: entry.user?.name?.trim() || entry.user?.email?.trim() || entry.principalId.slice(0, 5),
          image: entry.user?.image ?? null,
        }))
        .concat(
          (agents.data ?? [])
            .filter(isAgentTaskTarget)
            .map((agent): Person => ({ kind: "agent", id: agent.id, name: agent.name, image: null, agent })),
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    [directory.data, agents.data, currentUserId],
  );

  const recipientIds = recipients.map((person) => person.id);
  const access = useQuery({
    queryKey: ["chat-shares", companyId, "recipient-check", issueId, recipients.map((person) => `${person.kind}:${person.id}`).sort()],
    queryFn: () =>
      chatSharesApi.checkRecipients(companyId, { issueId, recipients: recipients.map((person) => ({ type: person.kind, id: person.id })) }),
    enabled: recipientIds.length > 0,
    staleTime: 30_000,
  });
  // Only a check that answered counts. While it is loading or has failed,
  // nobody is treated as reachable, so a failed check never permits a send.
  const checkError = access.error;
  const checked = recipientIds.length > 0 && access.data !== undefined && !checkError && !access.isFetching;
  const blockReasons = new Map<string, ChatShareBlockReason>((access.data?.blocked ?? []).map((ref) => [ref.id, ref.reason]));
  const blockedIds = new Set(blockReasons.keys());
  const held = checked ? recipients.filter((person) => blockedIds.has(person.id)) : [];
  const reachable = checked ? recipients.filter((person) => !blockedIds.has(person.id)) : [];
  const refs = useMemo(() => selection.picked.flatMap(shareRefsForItem), [selection.picked]);
  const tooManyItems = refs.length > CHAT_SHARE_MAX_ITEMS;
  const recipientsFull = recipients.length >= CHAT_SHARE_MAX_RECIPIENTS;

  const { companies } = useCompany();
  const sentSharesHref = applyCompanyPrefix("/shares", companies.find((company) => company.id === companyId)?.issuePrefix);

  const send = useMutation({
    // The variable names the selection this send began in.
    mutationFn: async (_attempt: number) => {
      // Read before anything is awaited: Cancel during this send starts a new
      // delivery record, and this send must keep writing to its own.
      const done = selection.delivery();
      // Checked again at the moment of sending: the answer on screen may be old.
      const fresh = await chatSharesApi.checkRecipients(companyId, {
        issueId,
        recipients: reachable.map((person) => ({ type: person.kind, id: person.id })),
      });
      if (fresh.blocked.length) {
        await access.refetch();
        throw new Error("Some recipients can no longer be sent this. Check the list and try again.");
      }
      // One record names every recipient. It delivers to people; an agent
      // reads the share as the message posted to its chat below.
      const toRecord = reachable.filter((person) => !done.recorded.has(person.id));
      const toAgents = reachable.filter((person) => person.kind === "agent" && !done.agents.has(person.id));
      const quoted = selectionText()
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
      const body = [note.trim(), `Shared from ${taskLabel || "a task"}:`, quoted].filter(Boolean).join("\n\n");
      const itemsKey = refs.map((ref) => `${ref.type}:${ref.id}`).join(",");
      let owed = toRecord;
      while (owed.length) {
        // A save that got no answer keeps its request id. If it reached the
        // server, the retry gets that share back and makes no second one.
        const request = (done.shareRequest ??= { id: crypto.randomUUID(), sent: false, excerpts: new Map() });
        const repeated = request.sent;
        request.sent = true;
        request.excerpts.set(itemsKey, quoted);
        const saved = await chatSharesApi.create(companyId, {
          issueId,
          items: refs,
          recipients: owed.map((person) => ({ type: person.kind, id: person.id })),
          note: note.trim() || null,
          clientRequestId: request.id,
        });
        done.shareRequest = null;
        // The share names who it was saved for. After a retry that can be
        // fewer people than were asked for now: the rest get a share of their own.
        const named = new Set(saved.recipients.map((recipient) => recipient.id));
        const rest = owed.filter((person) => !named.has(person.id));
        // A repeated request can get back a share for other people only, when
        // the sender replaced every recipient since. The loop then saves a new
        // share for the people asked for now. A first request cannot.
        if (rest.length === owed.length && !repeated) throw new Error("The share was not saved for these recipients. Try again.");
        // After a retry the share can hold an earlier note and earlier items
        // than the form shows now. An agent reads what the share holds, as people do.
        const savedKey = [...saved.items]
          .sort((a, b) => a.position - b.position)
          .map((item) => `${item.type}:${item.sourceId}`)
          .join(",");
        const savedQuoted = request.excerpts.get(savedKey) ?? quoted;
        const savedBody = [saved.note?.trim(), `Shared from ${taskLabel || "a task"}:`, savedQuoted].filter(Boolean).join("\n\n");
        // Everyone the share names is remembered, also a recipient the sender
        // has removed from the form since. If they are added again, they are
        // on a share already and get no second one.
        for (const recipient of saved.recipients) {
          done.recorded.add(recipient.id);
          if (recipient.type === "agent") done.messages.set(recipient.id, savedBody);
        }
        owed = rest;
      }
      for (const agent of toAgents) {
        const requestId = done.requestIds.get(agent.id) ?? createUuid();
        done.requestIds.set(agent.id, requestId);
        const chat = await agentChatsApi.ensure(companyId, agent.id);
        await issuesApi.addComment(chat.id, done.messages.get(agent.id) ?? body, undefined, undefined, undefined, requestId);
        done.agents.add(agent.id);
      }
    },
    onSuccess: (_result, attempt) => {
      pushToast({
        title: `Sent to ${listNames(reachable.map((person) => person.name))}`,
        tone: "success",
        // The link names the company the share was sent in, so it still
        // opens that company's sent shares after the viewer switches company.
        action: { label: "View sent", href: sentSharesHref },
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chatShares.sent(companyId) });
      // A send can finish after Cancel, when the reader may already be writing
      // another share. Only the selection this send began in is closed.
      if (selection.attempt() === attempt) selection.cancel();
    },
  });

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? people.filter((person) => !recipientIds.includes(person.id) && person.name.toLowerCase().includes(needle)).slice(0, 4)
    : [];
  const summary = describeSelection(selection.picked);
  const taskLabel = issue.data ? [issue.data.identifier, issue.data.title].filter(Boolean).join(" · ") : "";
  const taskName = issue.data?.identifier ?? "this task";
  const canSend = reachable.length > 0 && !tooManyItems && !send.isPending;
  const heldForAccess = held.filter((person) => blockReasons.get(person.id) !== "restricted_source");
  const heldForPrivacy = held.filter((person) => blockReasons.get(person.id) === "restricted_source");

  return (
    <form
      ref={formRef}
      aria-label={`Share ${summary}`}
      data-testid="chat-share-composer"
      className={cn(taskChatComposerSurfaceClasses(mobile, streamlined), "chat-share-composer flex min-h-0 flex-col gap-3")}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) send.mutate(selection.attempt());
      }}
    >
      <div data-testid="chat-share-composer-fields" className="flex min-h-0 flex-col gap-3 overflow-y-auto scrollbar-auto-hide">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="pr-1 text-label text-muted-foreground">To</span>
        {recipients.map((person) => {
          const blocked = blockedIds.has(person.id);
          return (
            <span
              key={person.id}
              data-blocked={blocked || undefined}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full px-1 text-label font-label",
                blocked ? "bg-warning-surface text-warning" : "bg-(--selected) text-foreground",
              )}
            >
              <PersonAvatar person={person} />
              {person.name}
              {blocked ? <TriangleAlert aria-label="Can't open this task" className="size-3.5" /> : null}
              <button
                type="button"
                aria-label={`Remove ${person.name}`}
                className={cn(
                  "flex size-5 items-center justify-center rounded-full transition-colors hover:bg-background hover:text-foreground",
                  blocked ? "text-warning" : "text-muted-foreground",
                )}
                onClick={() => setRecipients((current) => current.filter((chosen) => chosen.id !== person.id))}
              >
                <X className="size-3" />
              </button>
            </span>
          );
        })}
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Add a person or agent"
          placeholder={recipientsFull ? `Up to ${CHAT_SHARE_MAX_RECIPIENTS} recipients` : recipients.length ? "Add" : "A person or an agent"}
          disabled={recipientsFull}
          autoFocus
          className="h-7 min-w-24 flex-1 bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
      </div>
      {matches.length > 0 ? (
        <ul className="flex list-none flex-col p-0">
          {matches.map((person) => (
            <li key={person.id}>
              <button
                type="button"
                onClick={() => {
                  setRecipients((current) => [...current, person]);
                  setQuery("");
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-(--selected)"
              >
                <PersonAvatar person={person} />
                <span className="text-sm font-medium text-foreground">{person.name}</span>
                {person.kind === "agent" ? <span className="text-xs text-muted-foreground">Agent</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {directory.error && !directory.data ? (
        <p role="alert" data-testid="chat-share-people-error" className="flex items-center gap-2 px-1 text-sm text-destructive">
          Couldn't load people.
          <Button type="button" variant="outline" size="sm" onClick={() => void directory.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      {issue.error && !issue.data ? (
        <p role="alert" data-testid="chat-share-task-error" className="flex items-center gap-2 px-1 text-sm text-destructive">
          Couldn't load the task these messages come from.
          <Button type="button" variant="outline" size="sm" onClick={() => void issue.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      {agents.error && !agents.data ? (
        <p role="alert" data-testid="chat-share-agents-error" className="flex items-center gap-2 px-1 text-sm text-destructive">
          Couldn't load agents.
          <Button type="button" variant="outline" size="sm" onClick={() => void agents.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      {held.length > 0 ? (
        <p role="status" data-testid="chat-share-warning" className="flex items-start gap-2 rounded-lg bg-warning-surface px-3 py-2 text-label text-warning">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {heldForAccess.length > 0
              ? `${listNames(heldForAccess.map((person) => person.name))} can't open ${taskName}, so they won't get this. Give them access to the task first, or remove them.`
              : null}
            {heldForAccess.length > 0 && heldForPrivacy.length > 0 ? " " : null}
            {heldForPrivacy.length > 0
              ? `${listNames(heldForPrivacy.map((person) => person.name))} won't get this: ${taskName} isn't visible to the whole company, and an agent chat is.`
              : null}
          </span>
        </p>
      ) : null}
      {checkError ? (
        <p role="alert" data-testid="chat-share-check-error" className="flex items-center gap-2 px-1 text-sm text-destructive">
          Couldn't check who can open {taskName}.
          <Button type="button" variant="outline" size="sm" onClick={() => void access.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      {tooManyItems ? (
        <p role="alert" className="px-1 text-sm text-destructive">
          A share holds up to {CHAT_SHARE_MAX_ITEMS} items and this selection has {refs.length}. Go back and pick fewer.
        </p>
      ) : null}
      <button
        type="button"
        aria-expanded={previewOpen}
        onClick={() => setPreviewOpen((current) => !current)}
        className="flex w-full items-center gap-3 rounded-xl px-2 py-1 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChatShareStack count={selection.count} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium text-foreground first-letter:uppercase">{summary}</span>
          {taskLabel ? <span className="truncate text-xs text-muted-foreground">{taskLabel}</span> : null}
        </span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          {previewOpen ? "Hide" : "Preview"}
          <ChevronDown className={cn("size-3.5 transition-transform motion-reduce:transition-none", previewOpen && "rotate-180")} />
        </span>
      </button>
      {previewOpen ? <ChatShareExcerpt rows={selection.rows} picked={selection.picked} filesByComment={filesByComment} /> : null}
      <textarea
        value={note}
        onChange={(event) => setNote(event.target.value)}
        aria-label="Note"
        placeholder="Add a note"
        maxLength={CHAT_SHARE_MAX_NOTE_LENGTH}
        rows={mobile ? 2 : 1}
        className="field-sizing-content min-h-9 w-full resize-none bg-transparent px-1 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
      {send.error ? (
        <p role="alert" className="px-1 text-sm text-destructive">
          {describeError(send.error).body}
        </p>
      ) : null}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3">
        <Button type="button" variant="ghost" size="sm" disabled={send.isPending} onClick={() => selection.setStage("selecting")}>
          Back
        </Button>
        <button
          type="submit"
          aria-label="Send"
          disabled={!canSend}
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background outline-none transition-colors hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <ArrowUp className="size-4" />
        </button>
      </div>
    </form>
  );
}
