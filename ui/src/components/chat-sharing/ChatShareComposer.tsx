import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUp, MessageSquareQuote, TriangleAlert, X } from "lucide-react";
import { chatSharesApi } from "@/api/chatShares";
import { issuesApi } from "@/api/issues";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { useToast } from "@/context/ToastContext";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { taskChatComposerSurfaceClasses } from "../task-chat/composer-surface";
import { useChatShareSelection } from "./selection";
import { describeSelection, shareRefsForItem } from "./share-items";

interface Person {
  id: string;
  name: string;
  image: string | null;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase();
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function PersonAvatar({ person }: { person: Person }) {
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

export function ChatShareComposer({
  companyId,
  issueId,
  currentUserId,
  mobile,
  streamlined,
}: {
  companyId: string;
  issueId: string;
  currentUserId: string | null;
  mobile: boolean;
  streamlined: boolean;
}) {
  const selection = useChatShareSelection()!;
  const { pushToast } = useToast();
  const [recipients, setRecipients] = useState<Person[]>([]);
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");

  const directory = useQuery(companyUserDirectoryQueryOptions(companyId));
  const issue = useQuery({ queryKey: queryKeys.issues.detail(issueId), queryFn: () => issuesApi.get(issueId), staleTime: 60_000 });
  const people = useMemo<Person[]>(
    () =>
      (directory.data?.users ?? [])
        .filter((entry) => entry.principalId !== currentUserId)
        .map((entry) => ({
          id: entry.principalId,
          name: entry.user?.name?.trim() || entry.user?.email?.trim() || entry.principalId.slice(0, 5),
          image: entry.user?.image ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [directory.data, currentUserId],
  );

  const recipientIds = recipients.map((person) => person.id);
  const access = useQuery({
    queryKey: [...queryKeys.chatShares.received(companyId), "check", issueId, [...recipientIds].sort()],
    queryFn: () =>
      chatSharesApi.checkRecipients(companyId, { issueId, recipients: recipientIds.map((id) => ({ type: "user" as const, id })) }),
    enabled: recipientIds.length > 0,
    staleTime: 30_000,
  });
  const blockedIds = new Set((access.data?.blocked ?? []).map((ref) => ref.id));
  const held = recipients.filter((person) => blockedIds.has(person.id));
  const reachable = recipients.filter((person) => !blockedIds.has(person.id));
  const checking = recipientIds.length > 0 && access.isPending;

  const send = useMutation({
    mutationFn: () =>
      chatSharesApi.create(companyId, {
        issueId,
        items: selection.picked.flatMap(shareRefsForItem),
        recipients: reachable.map((person) => ({ type: "user" as const, id: person.id })),
        note: note.trim() || null,
      }),
    onSuccess: () => {
      pushToast({ title: `Sent to ${listNames(reachable.map((person) => person.name))}`, tone: "success" });
      selection.cancel();
    },
  });

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? people.filter((person) => !recipientIds.includes(person.id) && person.name.toLowerCase().includes(needle)).slice(0, 4)
    : [];
  const summary = describeSelection(selection.picked);
  const taskLabel = issue.data ? [issue.data.identifier, issue.data.title].filter(Boolean).join(" · ") : "";
  const taskName = issue.data?.identifier ?? "this task";
  const canSend = reachable.length > 0 && !checking && !send.isPending;

  return (
    <form
      aria-label={`Share ${summary}`}
      data-testid="chat-share-composer"
      className={cn(taskChatComposerSurfaceClasses(mobile, streamlined), "flex flex-col gap-3")}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) send.mutate();
      }}
    >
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
          aria-label="Add a person"
          placeholder={recipients.length ? "Add another" : "Add a person"}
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
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {held.length > 0 ? (
        <p role="status" data-testid="chat-share-warning" className="flex items-start gap-2 rounded-lg bg-warning-surface px-3 py-2 text-label text-warning">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {listNames(held.map((person) => person.name))} can't open {taskName}, so they won't get this. Give them access to the task first, or
            remove them.
          </span>
        </p>
      ) : null}
      <div className="flex items-center gap-3 px-2 py-1">
        <ChatShareStack count={selection.count} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium text-foreground first-letter:uppercase">{summary}</span>
          {taskLabel ? <span className="truncate text-xs text-muted-foreground">{taskLabel}</span> : null}
        </span>
      </div>
      <textarea
        value={note}
        onChange={(event) => setNote(event.target.value)}
        aria-label="Note"
        placeholder="Add a note"
        rows={mobile ? 2 : 1}
        className="field-sizing-content min-h-9 w-full resize-none bg-transparent px-1 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
      {send.isError ? (
        <p role="alert" className="px-1 text-sm text-destructive">
          {send.error instanceof Error ? send.error.message : "Couldn't send the share."}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" size="sm" onClick={() => selection.setStage("selecting")}>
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
