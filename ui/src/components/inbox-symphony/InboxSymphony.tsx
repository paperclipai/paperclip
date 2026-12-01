import type { HTMLAttributes, ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Kbd } from "@/components/Kbd";
import { cn } from "@/lib/utils";

/**
 * Inbox in the shape of the Symphony prototype (OmniInbox): a quiet page head,
 * underline tabs with mono counts, and dense one-line rows laid out as
 * dot | source tile | who + context | title + preview | trailing | time.
 * Presentational only: the Inbox page owns data, mutations and keyboard state.
 */

export type InboxUnreadState = "visible" | "fading" | "hidden" | null;

/** Small mono caps label: the prototype's own label style (group and date headings). */
export const inboxMonoLabelClassName =
  "font-mono text-(length:--text-micro) font-medium uppercase tracking-widest text-(--rf-ink-3)";

export function InboxPageHead({ title, right }: { title: string; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <h1 className="text-3xl font-semibold tracking-tight text-foreground">{title}</h1>
      {right ? <div className="flex min-w-0 flex-wrap items-center gap-2">{right}</div> : null}
    </div>
  );
}

export type InboxTabItem<T extends string> = { value: T; label: string; count?: number | null };

export function InboxTabBar<T extends string>({
  items,
  value,
  onChange,
  ariaLabel = "Inbox views",
}: {
  items: readonly InboxTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className="flex items-stretch gap-7 overflow-x-auto border-b border-border">
      {items.map((item) => {
        const selected = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(item.value)}
            className="relative flex shrink-0 items-center gap-1.5 pb-3 text-sm text-muted-foreground transition-colors hover:text-foreground aria-selected:font-medium aria-selected:text-foreground"
          >
            {item.label}
            {item.count != null ? (
              <span className="font-mono text-xs tabular-nums text-(--rf-ink-3)">{item.count}</span>
            ) : null}
            {selected ? <span aria-hidden="true" className="absolute inset-x-0 -bottom-px h-0.5 bg-foreground" /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** The 28px square that says where a row comes from (task status, approval type, run, person). */
export function InboxSourceTile({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <span
      title={label}
      className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground"
    >
      {children}
    </span>
  );
}

const PRIORITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const PRIORITY_LABEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
const BAR_HEIGHTS = ["h-0.75", "h-1.5", "h-2.25", "h-3"] as const;

/** Four rising bars, filled up to the task's priority. Grey: priority is not a status colour. */
export function InboxPriorityBars({ priority }: { priority: string | null | undefined }) {
  const rank = priority ? PRIORITY_RANK[priority] : undefined;
  if (rank === undefined) return <span className="w-5 shrink-0" aria-hidden="true" />;
  const label = `Priority: ${PRIORITY_LABEL[priority!]}`;
  return (
    <span role="img" aria-label={label} title={label} className="flex h-3 w-5 shrink-0 items-end gap-0.5">
      {BAR_HEIGHTS.map((height, index) => (
        <span
          key={height}
          data-on={rank >= index}
          data-top={rank === 3}
          className={cn(
            "w-0.75 rounded-xs bg-input data-[on=true]:bg-muted-foreground data-[on=true]:data-[top=true]:bg-foreground",
            height,
          )}
        />
      ))}
    </span>
  );
}

function UnreadDot({ state, onMarkRead }: { state: InboxUnreadState; onMarkRead?: () => void }) {
  if (state !== "visible" && state !== "fading") return null;
  return (
    <button
      type="button"
      data-slot="icon-button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onMarkRead?.();
      }}
      className="relative flex size-4 items-center justify-center rounded-full transition-colors hover:bg-(--rf-live-bg)"
      aria-label="Mark as read"
      title="Mark as read (R)"
    >
      <span
        className={cn(
          "block size-2 rounded-full bg-(--rf-live) transition-opacity duration-300",
          state === "fading" ? "opacity-0" : "opacity-100",
        )}
      />
    </button>
  );
}

export type InboxRowTone = "muted" | "failed" | "held" | "live";

const PREVIEW_TONE: Record<InboxRowTone, string> = {
  muted: "text-muted-foreground",
  failed: "text-(--rf-failed)",
  held: "text-(--rf-held)",
  live: "text-(--rf-live)",
};

export interface InboxRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** An absolutely positioned link that covers the row (see `inboxRowLinkClassName`). */
  link?: ReactNode;
  unread?: InboxUnreadState;
  onMarkRead?: () => void;
  /** Nesting disclosure column; pass a spacer to keep columns aligned. */
  disclosure?: ReactNode;
  depth?: number;
  tile: ReactNode;
  tileLabel?: string;
  who: ReactNode;
  ctx?: string | null;
  title: ReactNode;
  titleMuted?: boolean;
  titleSuffix?: ReactNode;
  preview?: ReactNode;
  previewTone?: InboxRowTone;
  meta?: ReactNode;
  trailing?: ReactNode;
  actions?: ReactNode;
  time?: string | null;
}

/** Covers the row so the whole line opens the item; controls sit above it with `relative z-10`. */
export const inboxRowLinkClassName =
  "absolute inset-0 rounded-lg no-underline text-inherit focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function InboxRow({
  link,
  unread = null,
  onMarkRead,
  disclosure,
  depth = 0,
  tile,
  tileLabel,
  who,
  ctx,
  title,
  titleMuted = false,
  titleSuffix,
  preview,
  previewTone = "muted",
  meta,
  trailing,
  actions,
  time,
  className,
  ...rest
}: InboxRowProps) {
  const isUnread = unread === "visible" || unread === "fading";
  return (
    <div
      data-slot="inbox-row"
      data-unread={isUnread ? "true" : undefined}
      className={cn(
        "group relative flex min-h-12 items-center gap-3 rounded-lg py-2 pl-2 pr-3 transition-colors hover:bg-accent/50 sm:pl-3",
        className,
      )}
      {...rest}
    >
      {link}
      <span className="relative z-10 flex w-4 shrink-0 justify-center">
        <UnreadDot state={unread} onMarkRead={onMarkRead} />
      </span>
      {disclosure !== undefined ? <span className="relative z-10 flex w-4 shrink-0 items-center justify-center">{disclosure}</span> : null}
      {Array.from({ length: depth }, (_, index) => (
        <span key={index} className="w-4 shrink-0 self-stretch border-l border-border" aria-hidden="true" />
      ))}
      <InboxSourceTile label={tileLabel}>{tile}</InboxSourceTile>
      <span className="hidden w-44 min-w-0 shrink-0 items-baseline gap-2 sm:flex">
        <span className="truncate text-sm font-medium text-foreground">{who}</span>
        {ctx ? <span className="shrink-0 font-mono text-xs text-(--rf-ink-3)">{ctx}</span> : null}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-3">
        <span
          className={cn(
            "min-w-0 truncate text-sm",
            titleMuted ? "font-normal text-muted-foreground" : "font-medium text-foreground",
          )}
        >
          {title}
          {titleSuffix}
        </span>
        {meta ? <span className="relative z-10 flex shrink-0 items-center gap-1.5 self-center">{meta}</span> : null}
        {preview ? (
          <span className={cn("hidden min-w-0 shrink-3 truncate text-sm md:block", PREVIEW_TONE[previewTone])}>{preview}</span>
        ) : null}
      </span>
      {trailing ? <span className="hidden shrink-0 items-center gap-3 text-sm text-muted-foreground lg:flex">{trailing}</span> : null}
      {actions ? <span className="relative z-10 flex shrink-0 items-center gap-1.5">{actions}</span> : null}
      {time ? (
        <span className="w-16 shrink-0 text-right text-sm tabular-nums text-muted-foreground">{time}</span>
      ) : null}
    </div>
  );
}

export function InboxGroupHeader({
  label,
  count,
  collapsed,
  onToggle,
  trailing,
  selected = false,
}: {
  label: string;
  count?: number;
  collapsed: boolean;
  onToggle: () => void;
  trailing?: ReactNode;
  selected?: boolean;
}) {
  return (
    <div className={cn("flex min-h-9 items-center gap-2 rounded-lg px-3", selected ? "bg-accent/50" : "hover:bg-accent/50")}>
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={onToggle}
        className={cn(inboxMonoLabelClassName, "flex min-w-0 items-center gap-2 transition-colors hover:text-foreground")}
      >
        <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", !collapsed && "rotate-90")} aria-hidden="true" />
        <span className="truncate">{label}</span>
        {count !== undefined ? <span className="tabular-nums">{count}</span> : null}
      </button>
      {trailing ? <span className="ml-auto flex items-center">{trailing}</span> : null}
    </div>
  );
}

export function InboxDateLabel({ label }: { label: string }) {
  return (
    <div
      className={cn(inboxMonoLabelClassName, "px-3 pb-1 pt-4")}
      data-testid="inbox-date-group"
      role="separator"
      aria-label={label}
    >
      <span data-date-group-label="">{label}</span>
    </div>
  );
}

export function InboxSectionDivider({ label }: { label: string }) {
  return (
    <div className="mt-4 flex items-center gap-3 border-t border-border px-3 pb-1 pt-4">
      <span className={inboxMonoLabelClassName}>{label}</span>
    </div>
  );
}

export type InboxKeyHint = { keys: readonly string[] | string; label: string };

/** A quiet legend of the list's keys, under the list, like the prototype's footer line. */
export function InboxKeyHints({ hints }: { hints: readonly InboxKeyHint[] }) {
  if (hints.length === 0) return null;
  return (
    <div className="mt-4 hidden flex-wrap items-center gap-x-5 gap-y-2 border-t border-border px-3 pt-4 text-sm text-muted-foreground sm:flex">
      {hints.map((hint) => (
        <span key={hint.label} className="inline-flex items-center gap-1.5">
          <Kbd keys={hint.keys} className="ml-0" />
          {hint.label}
        </span>
      ))}
    </div>
  );
}

/** The empty Mine view: the prototype's "Nothing needs you" headline. */
export function InboxNothingNeedsYou({ title, body }: { title: string; body?: string }) {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-2 py-24">
      <span className="text-3xl font-semibold tracking-tight text-foreground">{title}</span>
      {body ? <span className="text-sm text-muted-foreground">{body}</span> : null}
    </div>
  );
}

export function InboxQuietEmpty({ message }: { message: string }) {
  return <p className="py-16 text-center text-sm text-muted-foreground">{message}</p>;
}
