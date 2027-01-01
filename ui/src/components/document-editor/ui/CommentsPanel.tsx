import { useMemo, useState } from "react";
import type { DocumentAnnotationThreadWithComments } from "@paperclipai/shared";
import { CheckCheck, ListFilter, MessageSquare, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { threadMatches } from "../review/thread-text";
import { threadKind, type DocumentReviewController, type ThreadFilter } from "../review/types";
import { CommentComposer } from "./CommentComposer";
import { ThreadCard, type ThreadCardProps } from "./ThreadCard";

const FILTERS: readonly [ThreadFilter, string][] = [["open", "Open"], ["resolved", "Resolved"], ["all", "All"]];

export interface CommentsPanelProps extends Omit<ThreadCardProps, "thread" | "isFocused" | "isDetached" | "onFocus"> {
  review: DocumentReviewController;
  focusedThreadId: string | null;
  missingThreadIds: ReadonlySet<string>;
  orderOf: (threadId: string) => number;
  isComposing: boolean;
  startsWithAgent: boolean;
  onFocusThread: (threadId: string) => void;
  onCommentOnDocument: (draft: { body: string; agentId: string | null }) => Promise<void>;
  onAcceptAll: () => Promise<void>;
  onClose: () => void;
}

export function CommentsPanel({
  review,
  focusedThreadId,
  missingThreadIds,
  orderOf,
  isComposing,
  startsWithAgent,
  onFocusThread,
  onCommentOnDocument,
  onAcceptAll,
  onClose,
  ...card
}: CommentsPanelProps) {
  const [filter, setFilter] = useState<ThreadFilter>("open");
  const [query, setQuery] = useState<string | null>(null);
  const [isAccepting, setIsAccepting] = useState(false);
  const { whole, placed, suggestionCount } = useMemo(() => {
    const visible = review.threads.filter((thread) =>
      (filter === "all" || thread.status === filter || thread.id === focusedThreadId) && threadMatches(thread, query ?? ""),
    );
    return {
      whole: visible.filter((thread) => threadKind(thread) === "document"),
      placed: visible
        .filter((thread) => threadKind(thread) !== "document")
        .sort((left, right) => orderOf(left.id) - orderOf(right.id)),
      suggestionCount: review.threads.filter((thread) => threadKind(thread) === "suggestion" && thread.status === "open").length,
    };
  }, [filter, focusedThreadId, orderOf, query, review.threads]);

  const renderThread = (thread: DocumentAnnotationThreadWithComments) => (
    <li key={thread.id}>
      <ThreadCard
        {...card}
        review={review}
        thread={thread}
        isFocused={thread.id === focusedThreadId}
        isDetached={missingThreadIds.has(thread.id)}
        onFocus={() => onFocusThread(thread.id)}
      />
    </li>
  );

  return (
    <aside className="document-comments-panel" aria-label="Comments" data-testid="document-comments-panel">
      <header className="flex items-center gap-1">
        <h2 className="flex-1 text-sm font-medium">Comments</h2>
        {suggestionCount > 1 && card.canDecide ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Accept all suggestions"
            title="Accept all suggestions"
            disabled={isAccepting}
            onClick={() => {
              setIsAccepting(true);
              void onAcceptAll().finally(() => setIsAccepting(false));
            }}
          >
            <CheckCheck aria-hidden />
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Search comments"
          title="Search comments"
          aria-pressed={query !== null}
          onClick={() => setQuery((current) => (current === null ? "" : null))}
        >
          <Search aria-hidden />
        </Button>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-xs" aria-label="Filter comments" title="Filter comments">
              <ListFilter aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" data-document-floating="">
            <DropdownMenuRadioGroup value={filter} onValueChange={(value) => setFilter(value as ThreadFilter)}>
              {FILTERS.map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close comments" title="Close" onClick={onClose}>
          <X aria-hidden />
        </Button>
      </header>
      {query !== null ? (
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search comments"
          aria-label="Search comments"
          className="h-9 w-full rounded-md border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      ) : null}
      <CommentComposer
        key={`${isComposing}-${startsWithAgent}`}
        placeholder="Comment on the whole document"
        submitLabel="Comment"
        askAgent={review.askAgent}
        startsWithAgent={startsWithAgent}
        autoFocus={isComposing}
        onSubmit={onCommentOnDocument}
      />
      {whole.length > 0 ? (
        <section aria-label="Whole document" className="space-y-2">
          <h3 className="text-xs text-muted-foreground">Whole document</h3>
          <ul className="space-y-2">{whole.map(renderThread)}</ul>
        </section>
      ) : null}
      {placed.length > 0 ? <ul className="space-y-2">{placed.map(renderThread)}</ul> : null}
      {whole.length + placed.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-8 text-sm text-muted-foreground">
          <MessageSquare className="size-5" aria-hidden />
          {query ? "No matching comments" : filter === "resolved" ? "No resolved comments" : "No comments"}
        </div>
      ) : null}
    </aside>
  );
}
