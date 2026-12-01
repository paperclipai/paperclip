import { useState } from "react";
import type { AttentionItem, ExternalInboxSource } from "@paperclipai/shared";
import { CalendarDays, Inbox as InboxIcon, Mail, MessageSquare, Smartphone, SquareKanban, type LucideIcon } from "lucide-react";
import { AttentionCloseMenu } from "../AttentionCloseMenu";
import { ExternalItemActions } from "../ExternalItemActions";
import { timeAgo } from "../../lib/timeAgo";
import { cn } from "../../lib/utils";
import { InboxRow, inboxRowLinkClassName } from "./InboxSymphony";

const SOURCE: Record<ExternalInboxSource, { label: string; icon: LucideIcon }> = {
  gmail: { label: "Gmail", icon: Mail },
  calendar: { label: "Calendar", icon: CalendarDays },
  linear: { label: "Linear", icon: SquareKanban },
  slack: { label: "Slack", icon: MessageSquare },
  agentmail: { label: "AgentMail", icon: InboxIcon },
  sms: { label: "Texts", icon: Smartphone },
};

/** Outside items (Gmail, Calendar, Linear) from the attention feed. */
export function isExternalInboxItem(item: AttentionItem): boolean {
  return item.sourceKind === "external_item" && item.detail?.kind === "external";
}

/** "Ana Ruiz <ana@example.com>" reads as "Ana Ruiz"; a bare address stays as is. */
export function externalSenderName(from: string | null | undefined): string | null {
  const value = from?.trim();
  if (!value) return null;
  const named = value.match(/^"?([^"<]+?)"?\s*<[^>]+>$/);
  return named ? named[1]!.trim() : value;
}

export function externalItemMatchesSearch(item: AttentionItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const detail = item.detail?.kind === "external" ? item.detail : null;
  return [item.subject.title, detail?.from, detail?.snippet, detail ? SOURCE[detail.source]?.label : null]
    .some(value => value?.toLowerCase().includes(needle));
}

interface ExternalCloseHandlers {
  currentUserId?: string | null;
  userLabelMap?: ReadonlyMap<string, string> | null;
  onArchive?: (item: AttentionItem) => void;
  onSnooze?: (item: AttentionItem, until: string) => void;
  busyItemId?: string | null;
}

/**
 * One outside item as a dense inbox row: source tile, sender, title, a tinted
 * source pill, the snippet and the time. Clicking the row opens its actions
 * (open in the source app, reply, archive, snooze) below it.
 */
export function ExternalInboxRow({
  item,
  companyId,
  defaultOpen = false,
  currentUserId,
  userLabelMap,
  onArchive,
  onSnooze,
  busyItemId,
}: { item: AttentionItem; companyId: string; defaultOpen?: boolean } & ExternalCloseHandlers) {
  const [open, setOpen] = useState(defaultOpen);
  const detail = item.detail?.kind === "external" ? item.detail : null;
  if (!detail) return null;
  const source = SOURCE[detail.source] ?? { label: detail.source, icon: InboxIcon };
  const Icon = source.icon;
  const title = item.subject.title ?? "(no subject)";
  const closeMenu = onArchive || onSnooze ? (
    <AttentionCloseMenu
      item={item}
      currentUserId={currentUserId}
      userLabelMap={userLabelMap}
      onArchive={onArchive}
      onSnooze={onSnooze}
      busy={busyItemId === item.id}
    />
  ) : undefined;

  return (
    <div data-external-item={item.id} data-external-source={detail.source} className={cn(open && "rounded-lg bg-accent/30")}>
      <InboxRow
        link={(
          <button
            type="button"
            className={cn(inboxRowLinkClassName, "cursor-pointer")}
            aria-expanded={open}
            onClick={() => setOpen(value => !value)}
          >
            <span className="sr-only">{open ? "Hide" : "Show"} actions for {source.label}: {title}</span>
          </button>
        )}
        tile={<Icon className="size-3.5" aria-hidden="true" />}
        tileLabel={source.label}
        who={externalSenderName(detail.from) ?? detail.account}
        title={title}
        meta={(
          <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-(--rf-raised) px-2 py-0.5 text-xs font-medium text-muted-foreground">
            {source.label}
          </span>
        )}
        preview={detail.snippet ?? undefined}
        time={timeAgo(item.activityAt)}
      />
      {open ? (
        <div className="pb-3 pl-9 pr-3 sm:pl-[3.25rem]">
          <ExternalItemActions item={item} companyId={companyId} leading={closeMenu} />
        </div>
      ) : null}
    </div>
  );
}

/** The outside items, under their own divider, newest first. */
export function InboxExternalSection({
  items,
  companyId,
  ...handlers
}: { items: readonly AttentionItem[]; companyId: string } & ExternalCloseHandlers) {
  if (items.length === 0) return null;
  const sorted = [...items].sort((a, b) => Date.parse(b.activityAt) - Date.parse(a.activityAt));
  return (
    <section aria-label="From your accounts" className="flex flex-col">
      {/* Sentence case on purpose: this divider names a place, not a category code. */}
      <div className="mt-4 flex items-center gap-2 border-t border-border px-3 pb-1 pt-4">
        <span className="text-xs font-medium text-muted-foreground">From your accounts</span>
        <span className="text-xs tabular-nums text-(--rf-ink-3)">{items.length}</span>
      </div>
      {sorted.map(item => (
        <ExternalInboxRow key={item.id} item={item} companyId={companyId} {...handlers} />
      ))}
    </section>
  );
}
