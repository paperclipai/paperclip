import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { AttentionItem } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { coordinatorCardTitle } from "@/lib/coordinator-attention";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";

export function DecisionInboxColumns({
  groups,
  selectedId,
  select,
  renderCard,
  settlingIds,
  more,
}: {
  groups: { label: string; items: AttentionItem[] }[];
  selectedId: string | null;
  select: (id: string | null) => void;
  renderCard: (item: AttentionItem) => ReactNode;
  settlingIds: ReadonlySet<string>;
  more: ReactNode;
}) {
  const items = groups.flatMap((group) => group.items);
  const index = items.findIndex((item) => item.id === selectedId);
  const currentIndex = Math.max(index, 0);
  const current = items[currentIndex];
  const row = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [edited, setEdited] = useState(() => new Set<string>());
  function keepDraft(id: string) {
    if (!edited.has(id)) setEdited(prev => new Set(prev).add(id));
  }
  useEffect(() => {
    row.current?.scrollIntoView?.({ block: "nearest" });
    if (detail.current) detail.current.scrollTop = 0;
    if (back.current?.getClientRects().length) detail.current?.scrollIntoView?.({ block: "start" });
  }, [current?.id, selectedId]);
  if (!current) return null;

  return (
    <div data-decision-columns className="@container w-full min-w-0">
      <div className="grid min-w-0 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <nav
          aria-label="Decision list"
          className={cn(
            "min-w-0 space-y-4 @3xl:block @3xl:max-h-(--inbox-column-max-height) @3xl:overflow-y-auto @3xl:border-r @3xl:pr-3",
            index >= 0 && "hidden",
          )}
        >
          {groups.map(({ label, items: rows }) => (
            <div key={label}>
              {label && <h2 className="px-3 pb-2 text-label font-label text-muted-foreground">{label}</h2>}
              {rows.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  data-decision-row={item.id}
                  ref={item === current ? row : undefined}
                  aria-current={item === current ? "true" : undefined}
                  className={cn(
                    "block w-full rounded-lg px-3 py-3 text-left text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-current:bg-selected",
                    ANALYTICS_WORK_CONTENT_CLASS,
                  )}
                  onClick={() => select(item.id)}
                >
                  <span className="flex gap-2 text-label text-muted-foreground">
                    <span className="truncate">
                      {item.originAgentName ?? item.project?.name ?? item.relatedIssue?.identifier ?? "Decision"}
                    </span>
                    <time dateTime={item.activityAt} className="ml-auto shrink-0">
                      {timeAgo(item.activityAt)}
                    </time>
                  </span>
                  <span className="line-clamp-2 font-medium">{coordinatorCardTitle(item)}</span>
                  {item.whyNow && (
                    <span className="block truncate text-label text-muted-foreground">{item.whyNow}</span>
                  )}
                </button>
              ))}
            </div>
          ))}
          {more}
        </nav>
        <div
          ref={detail}
          className={cn(
            "min-w-0 space-y-3 @3xl:block @3xl:max-h-(--inbox-column-max-height) @3xl:overflow-y-auto @3xl:px-5",
            index < 0 && "hidden",
          )}
        >
          <div className="flex items-center gap-1 text-label text-muted-foreground">
            <Button ref={back} className="@3xl:hidden" size="sm" variant="ghost" onClick={() => select(null)}>
              <ChevronLeft />
              Inbox
            </Button>
            <span className="ml-auto">
              {currentIndex + 1} of {items.length}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Previous decision"
              disabled={index <= 0}
              onClick={() => select(items[index - 1].id)}
            >
              <ChevronLeft />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Next decision"
              disabled={currentIndex === items.length - 1}
              onClick={() => select(items[currentIndex + 1].id)}
            >
              <ChevronRight />
            </Button>
          </div>
          {items.map((item) => {
            const active = item === current;
            if (!active && !edited.has(item.id) && !settlingIds.has(`${item.sourceKind}:${item.subject.id}`))
              return null;
            return (
              <div
                key={item.id}
                hidden={!active}
                onChangeCapture={() => keepDraft(item.id)}
                onClickCapture={event => {
                  if (event.target instanceof Element && event.target.closest("button, [role=radio], [role=checkbox], [role=option]")) {
                    keepDraft(item.id);
                  }
                }}
              >
                {renderCard(item)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
