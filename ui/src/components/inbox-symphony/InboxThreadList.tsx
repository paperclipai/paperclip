import { useEffect, useRef, type ReactNode } from "react";
import { CalendarDays, ChevronRight, Inbox as InboxIcon, Lock, Mail, MessageSquare, SlidersHorizontal, Smartphone, SquareKanban, type LucideIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Kbd } from "@/components/Kbd";
import { cn } from "@/lib/utils";
import {
  DEFAULT_INBOX_FILTER,
  INBOX_FROM_LABELS,
  PRIORITY_NAMES,
  inboxFilterActive,
  shortAge,
  type InboxThread,
  type InboxThreadFilter,
  type InboxThreadFrom,
  type InboxThreadSource,
  type InboxThreadTab,
} from "./inbox-threads";

/**
 * The Inbox list, drawn from Sebastian's Wonder prototype (Tuolomne → Active →
 * "Symphony dark prototype", OmniInbox): a quiet "Inbox" head, underline tabs
 * with mono counts, and one dense row per thread laid out as
 * dot | source tile | who + ctx | title + preview | priority | age.
 * Presentational only; the page owns data, selection and keys.
 */

const SOURCE_ICON: Record<Exclude<InboxThreadSource, "agent">, LucideIcon> = {
  gmail: Mail,
  calendar: CalendarDays,
  linear: SquareKanban,
  slack: MessageSquare,
  agentmail: InboxIcon,
  sms: Smartphone,
};

/** The prototype's agent mark: four short bars. */
export function AgentWave({ hot = false, className }: { hot?: boolean; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex h-3 items-center gap-[1.5px]", className)}>
      {[6, 12, 8, 10].map((height, index) => (
        <span
          key={index}
          className={cn("w-[1.5px] rounded-full", hot ? "bg-(--rf-held)" : "bg-current")}
          style={{ height }}
        />
      ))}
    </span>
  );
}

export function InboxThreadSourceTile({ source, count }: { source: InboxThreadSource; count?: number }) {
  const Icon = source === "agent" ? null : SOURCE_ICON[source];
  return (
    <span className="relative flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background text-foreground">
      {Icon ? <Icon className="size-3.5" aria-hidden="true" /> : <AgentWave />}
      {count && count > 1 ? (
        <span className="absolute -right-2 -top-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground px-1 text-[10px] font-semibold text-background">
          {count}
        </span>
      ) : null}
    </span>
  );
}

/** Four rising bars; Urgent lights amber, like the prototype. */
export function InboxThreadPriority({ priority }: { priority: 0 | 1 | 2 | 3 }) {
  const label = `Priority: ${PRIORITY_NAMES[priority]}`;
  return (
    <span role="img" aria-label={label} title={label} className="flex h-3 w-5 shrink-0 items-end gap-[2px]">
      {[0, 1, 2, 3].map((index) => (
        <span
          key={index}
          className={cn(
            "w-[3px] rounded-[1px]",
            priority >= index ? (priority === 3 ? "bg-(--rf-held)" : "bg-muted-foreground") : "bg-(--rf-hairline-strong)",
          )}
          style={{ height: 3 + index * 3 }}
        />
      ))}
    </span>
  );
}

export function InboxThreadTabs({
  tab,
  counts,
  onChange,
}: {
  tab: Exclude<InboxThreadTab, "later">;
  counts: Record<InboxThreadTab, number>;
  onChange: (tab: Exclude<InboxThreadTab, "later">) => void;
}) {
  const tabs: [Exclude<InboxThreadTab, "later">, string][] = [["needs", "Needs you"], ["progress", "In progress"], ["closed", "Closed"], ["hidden", "Hidden"]];
  return (
    <div role="tablist" aria-label="Inbox views" className="flex items-stretch gap-7 overflow-x-auto border-b border-border">
      {tabs.map(([value, label]) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={tab === value}
          onClick={() => onChange(value)}
          className="relative flex shrink-0 items-center gap-1.5 pb-3 text-sm text-muted-foreground transition-colors hover:text-foreground aria-selected:font-medium aria-selected:text-foreground"
        >
          {label}
          <span className="font-mono text-xs tabular-nums text-(--rf-ink-3)">{counts[value]}</span>
          {tab === value ? <span aria-hidden="true" className="absolute inset-x-0 -bottom-px h-0.5 bg-foreground" /> : null}
        </button>
      ))}
    </div>
  );
}

export function InboxThreadRow({
  thread,
  selected,
  now,
  onSelect,
  onOpen,
  rowRef,
  ticked = false,
  hint,
}: {
  thread: InboxThread;
  selected: boolean;
  ticked?: boolean;
  /** A one-time pointer under the row ("This needs you most. Press Enter…"). */
  hint?: ReactNode;
  now?: number;
  onSelect: () => void;
  onOpen: () => void;
  rowRef?: (element: HTMLButtonElement | null) => void;
}) {
  const muted = thread.tab === "closed" || thread.tab === "hidden";
  return (
    <button
      ref={rowRef}
      type="button"
      data-inbox-thread={thread.id}
      data-selected={selected || undefined}
      data-ticked={ticked || undefined}
      tabIndex={selected ? 0 : -1}
      onFocus={onSelect}
      onMouseEnter={onSelect}
      onClick={onOpen}
      className="relative grid w-full grid-cols-[14px_28px_minmax(0,1fr)_20px_56px] items-center gap-3 rounded-lg px-3 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[selected]:bg-(--rf-raised) md:grid-cols-[14px_28px_minmax(0,210px)_minmax(0,1fr)_20px_56px]"
    >
      <span
        aria-label={ticked ? "Ticked" : thread.tab === "needs" ? "Needs you" : undefined}
        className={cn(
          "justify-self-center",
          ticked ? "size-3.5 rounded-[4px] bg-foreground" : "size-1.5 rounded-full",
          !ticked && thread.tab === "needs" && "bg-(--rf-held)",
        )}
      />
      <InboxThreadSourceTile source={thread.source} />
      <span className="hidden min-w-0 items-baseline gap-2 md:flex">
        <span className="truncate text-sm font-medium text-foreground">{thread.who}</span>
        {thread.ctx ? <span className="shrink-0 font-mono text-xs text-(--rf-ink-3)">{thread.ctx}</span> : null}
      </span>
      <span className="flex min-w-0 items-baseline gap-3">
        <span className={cn("max-w-[65%] shrink-0 truncate text-sm", muted ? "font-normal text-muted-foreground" : "font-medium text-foreground")}>
          {thread.title}
        </span>
        {thread.private ? <Lock aria-label="Private" className="size-3 shrink-0 self-center text-(--rf-ink-3)" /> : null}
        {thread.preview ? (
          <span className={cn("truncate text-sm", thread.live ? "font-mono text-[13px] text-(--rf-held)" : "text-muted-foreground")}>
            {thread.preview}
          </span>
        ) : null}
      </span>
      <InboxThreadPriority priority={thread.priority} />
      <span className="text-right text-[13px] tabular-nums text-muted-foreground">{shortAge(thread.at, now)}</span>
      {hint ? (
        <span className="pointer-events-none absolute right-10 top-full z-10 mt-1 flex items-center gap-2 whitespace-nowrap rounded-lg bg-(--rf-raised) px-3 py-2 text-[13px] text-foreground shadow-[0_0_0_1px_oklch(1_0_0/0.08),0_12px_28px_rgba(0,0,0,0.45)]">
          {hint}
        </span>
      ) : null}
    </button>
  );
}

const QUIET_EMPTY: Record<Exclude<InboxThreadTab, "needs" | "later">, string> = {
  progress: "Nothing is running.",
  closed: "Nothing done yet. Finished threads wait in Needs you.",
  hidden: "Nothing hidden.",
};

export function InboxThreadList({
  tab,
  threads,
  later = [],
  counts,
  selected,
  ticked,
  showHint = false,
  now,
  laterOpen,
  onToggleLater,
  onTab,
  onSelect,
  onOpen,
  headRight,
  zero,
  footer,
}: {
  tab: Exclude<InboxThreadTab, "later">;
  threads: readonly InboxThread[];
  later?: readonly InboxThread[];
  counts: Record<InboxThreadTab, number>;
  selected: number;
  ticked?: ReadonlySet<string>;
  showHint?: boolean;
  now?: number;
  laterOpen: boolean;
  onToggleLater: () => void;
  onTab: (tab: Exclude<InboxThreadTab, "later">) => void;
  onSelect: (index: number) => void;
  onOpen: (thread: InboxThread) => void;
  headRight?: ReactNode;
  /** The "Nothing needs you" body (the prototype embeds its composer here). */
  zero?: ReactNode;
  footer?: ReactNode;
}) {
  const rows = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    // Keyboard selection keeps focus on the selected row once a row has focus.
    const active = document.activeElement;
    const row = rows.current[selected];
    if (row && active !== row && rows.current.includes(active as HTMLButtonElement)) row.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-5" data-testid="inbox-thread-list">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-[28px] font-semibold tracking-[-0.7px] text-foreground">Inbox</h1>
        {headRight ? <div className="flex items-center gap-2">{headRight}</div> : null}
      </div>
      <InboxThreadTabs tab={tab} counts={counts} onChange={onTab} />
      <div className="flex flex-col" role="list" aria-label="Threads">
        {ticked && ticked.size > 0 ? (
          <span className="px-3 pb-2 text-[13px] text-muted-foreground">{ticked.size} ticked · E closes them, L puts them off, X hides them, Esc clears</span>
        ) : null}
        {threads.length === 0 ? (
          tab === "needs" ? (
            <div className="mx-auto flex w-full max-w-[720px] flex-col gap-5 pb-[12vh] pt-[10vh]">
              <span className="text-[28px] font-semibold leading-[1.15] tracking-[-0.7px] text-foreground">Nothing needs you</span>
              {zero}
            </div>
          ) : (
            <span className="py-16 text-center text-sm text-muted-foreground">{QUIET_EMPTY[tab]}</span>
          )
        ) : null}
        {threads.map((thread, index) => (
          <div role="listitem" key={thread.id}>
            <InboxThreadRow
              thread={thread}
              selected={index === selected}
              ticked={ticked?.has(thread.id)}
              hint={showHint && index === 0 && tab === "needs" ? <>This needs you most. Press <Kbd keys="Enter" className="ml-0" /> to open it</> : undefined}
              now={now}
              rowRef={(element) => { rows.current[index] = element; }}
              onSelect={() => onSelect(index)}
              onOpen={() => onOpen(thread)}
            />
          </div>
        ))}
        {tab === "progress" && later.length > 0 ? (
          <>
            <button
              type="button"
              aria-expanded={laterOpen}
              onClick={onToggleLater}
              className="mt-4 flex items-center gap-2 self-start px-3 py-2 text-[15px] text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className={cn("size-3.5 transition-transform", laterOpen && "rotate-90")} aria-hidden="true" />
              Later
              <span className="font-mono text-xs text-(--rf-ink-3)">{later.length}</span>
            </button>
            {laterOpen
              ? later.map((thread) => (
                <button
                  key={thread.id}
                  type="button"
                  data-inbox-thread={thread.id}
                  onClick={() => onOpen(thread)}
                  className="flex items-center gap-3 rounded-lg py-3 pl-[38px] pr-3 text-left text-sm hover:bg-(--rf-raised)"
                >
                  <InboxThreadSourceTile source={thread.source} />
                  <span className="shrink-0 font-medium text-foreground">{thread.who}</span>
                  <span className="truncate text-muted-foreground">
                    {thread.title}
                    {thread.item?.snoozedUntil ? ` · Back ${new Date(thread.item.snoozedUntil).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : ""}
                  </span>
                  <span className="ml-auto text-[13px] text-muted-foreground">{shortAge(thread.at, now)}</span>
                </button>
              ))
              : null}
          </>
        ) : null}
        {footer}
      </div>
    </div>
  );
}

/** Under Needs you: one quiet line, like the prototype's footer. */
export function InboxThreadFooter({ children }: { children: ReactNode }) {
  return <span className="mt-4 border-t border-border px-3 pt-4 text-[13px] text-muted-foreground">{children}</span>;
}

function Pill({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border px-2.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-(--rf-ink-3) aria-pressed:bg-accent aria-pressed:text-foreground"
    >
      {children}
    </button>
  );
}

function FilterLabel({ children }: { children: ReactNode }) {
  return <span className="w-[120px] shrink-0 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-(--rf-ink-3)">{children}</span>;
}

function toggle<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

/** The prototype's "View and filters" button and popover (Sort, Priority, From, Sent). */
export function InboxFilterButton({ filter, onChange, shown, total }: { filter: InboxThreadFilter; onChange: (next: InboxThreadFilter) => void; shown: number; total: number }) {
  const active = inboxFilterActive(filter);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="View and filters"
          aria-label="View and filters"
          className="relative flex size-8 items-center justify-center rounded-lg border border-(--rf-hairline-strong) text-muted-foreground hover:bg-(--rf-raised) hover:text-foreground aria-expanded:bg-(--rf-raised) aria-expanded:text-foreground"
        >
          <SlidersHorizontal className="size-3.5" />
          {active ? <span className="absolute -right-1 -top-1 size-2 rounded-full bg-(--rf-live)" /> : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[560px] max-w-[calc(100vw-32px)] p-0">
        <div className="flex flex-col gap-3 p-5">
          <div className="flex flex-wrap items-center gap-4">
            <FilterLabel>Sort by</FilterLabel>
            {(["Priority", "Sent"] as const).map((sort) => (
              <Pill key={sort} on={filter.sort === sort} onClick={() => onChange({ ...filter, sort })}>{sort}</Pill>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-4 border-t border-border pt-4">
            <FilterLabel>Priority</FilterLabel>
            {[3, 2, 1, 0].map((priority) => (
              <Pill key={priority} on={filter.priority.includes(priority)} onClick={() => onChange({ ...filter, priority: toggle(filter.priority, priority) })}>
                <InboxThreadPriority priority={priority as 0 | 1 | 2 | 3} />{PRIORITY_NAMES[priority]}
              </Pill>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <FilterLabel>From</FilterLabel>
            {(Object.keys(INBOX_FROM_LABELS) as InboxThreadFrom[]).map((from) => (
              <Pill key={from} on={filter.from.includes(from)} onClick={() => onChange({ ...filter, from: toggle(filter.from, from) })}>{INBOX_FROM_LABELS[from]}</Pill>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <FilterLabel>Sent</FilterLabel>
            {(["Today", "This week", "Any time"] as const).map((sent) => (
              <Pill key={sent} on={filter.sent === sent} onClick={() => onChange({ ...filter, sent })}>{sent}</Pill>
            ))}
          </div>
        </div>
        <div className="flex items-center border-t border-border px-5 py-3 text-[13px] text-muted-foreground">
          Showing {shown} of {total}
          {active ? (
            <button type="button" className="ml-auto hover:text-foreground" onClick={() => onChange({ ...DEFAULT_INBOX_FILTER, sort: filter.sort })}>Clear filters</button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
