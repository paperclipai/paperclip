import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowRight,
  Bell,
  CheckCheck,
  CircleAlert,
  CircleSlash,
  MessageSquare,
  MessageSquareWarning,
  PencilLine,
  SlidersHorizontal,
  SquarePlus,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { useCompany } from "@/context/CompanyContext";
import { useNavigate } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import {
  OPEN_NOTIFICATION_EVENT,
  markNotificationRead,
  useNotifications,
  type AppNotification,
  type NotificationCategory,
} from "@/lib/notifications";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HotkeyTooltip } from "@/components/HotkeyTooltip";

export const NOTIFICATION_SETTINGS_PATH = "/company/settings/notifications";

const CATEGORY_ICON: Record<NotificationCategory, LucideIcon> = {
  join_request: UserPlus,
  chat_blocked: MessageSquareWarning,
  run_failed: CircleAlert,
  run_cancelled: CircleSlash,
  comment: MessageSquare,
  task_created: SquarePlus,
  task_updated: PencilLine,
};

type Tab = "unread" | "all";

/**
 * The bell: everything that happened while you weren't looking. Anything
 * that needs a decision is in the Inbox; this is the record of the rest.
 */
export function NotificationsBell({
  className,
  placement = "below",
}: {
  className?: string;
  /** "below" in the sidebar header; "beside" in the collapsed rail, opening to the right like the prototype. */
  placement?: "below" | "beside";
}) {
  const { selectedCompanyId } = useCompany();
  const navigate = useNavigate();
  const items = useNotifications(selectedCompanyId);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("unread");
  const unread = items.filter((n) => !n.read).length;
  const list = tab === "unread" ? items.filter((n) => !n.read) : items;

  // A click on a desktop alert brings the window forward and opens its target.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; href?: string }>).detail;
      if (selectedCompanyId && detail?.id) markNotificationRead(selectedCompanyId, detail.id, true);
      if (detail?.href) navigate(detail.href);
    };
    window.addEventListener(OPEN_NOTIFICATION_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_NOTIFICATION_EVENT, onOpen);
  }, [navigate, selectedCompanyId]);

  if (!selectedCompanyId) return null;

  const go = (to: string) => {
    setOpen(false);
    navigate(to);
  };
  const openItem = (n: AppNotification) => {
    markNotificationRead(selectedCompanyId, n.id, true);
    if (n.href) go(n.href);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <HotkeyTooltip label={unread ? `Notifications · ${unread} unread` : "Notifications"} side={placement === "beside" ? "right" : "bottom"}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Notifications, ${unread} unread`}
          data-slot="icon-button"
          className={cn(
            "relative flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground aria-expanded:bg-accent/50 aria-expanded:text-foreground",
            className,
          )}
        >
          <Bell className="h-4 w-4" />
          {unread > 0 ? (
            <span
              aria-hidden
              className="absolute right-1.5 top-1.5 size-2 rounded-full bg-primary ring-2 ring-background"
            />
          ) : null}
        </button>
      </PopoverTrigger>
      </HotkeyTooltip>
      <PopoverContent
        align={placement === "beside" ? "end" : "start"}
        side={placement === "beside" ? "right" : "bottom"}
        sideOffset={placement === "beside" ? 8 : 4}
        className="flex w-(--sz-400px) max-w-screen flex-col gap-0 overflow-hidden rounded-xl p-0"
      >
        <div className="flex items-center gap-1 px-4 pb-1 pt-3">
          <span className="flex-1 text-sm font-semibold text-foreground">Notifications</span>
          <IconAction label="Mark all as read" disabled={unread === 0} onClick={() => markNotificationRead(selectedCompanyId, null, true)}>
            <CheckCheck className="h-4 w-4" />
          </IconAction>
          <IconAction label="Notification settings" onClick={() => go(NOTIFICATION_SETTINGS_PATH)}>
            <SlidersHorizontal className="h-4 w-4" />
          </IconAction>
        </div>

        <div role="tablist" aria-label="Show" className="flex gap-4 border-b border-border px-4">
          {(["unread", "all"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className="-mb-px border-b-2 border-transparent pb-2 text-xs text-muted-foreground transition-colors hover:text-foreground aria-selected:border-foreground aria-selected:text-foreground"
            >
              {t === "unread" ? `Unread${unread ? ` ${unread}` : ""}` : "All"}
            </button>
          ))}
        </div>

        <div role="tabpanel" className="flex max-h-(--sz-420px) flex-col overflow-y-auto py-1">
          {list.map((n) => (
            <NotificationRow
              key={n.id}
              notification={n}
              onOpen={() => openItem(n)}
              onToggleRead={() => markNotificationRead(selectedCompanyId, n.id, !n.read)}
            />
          ))}
          {list.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              {tab === "unread" && items.length > 0
                ? "You're caught up."
                : "Nothing yet. Failed runs, comments and task changes show up here."}
            </p>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => go("/inbox")}
          className="flex items-center gap-1.5 border-t border-border px-4 py-3 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          Anything that needs a decision is in your Inbox
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </PopoverContent>
    </Popover>
  );
}

function IconAction({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function NotificationRow({
  notification: n,
  onOpen,
  onToggleRead,
}: {
  notification: AppNotification;
  onOpen: () => void;
  onToggleRead: () => void;
}) {
  const Icon = CATEGORY_ICON[n.category] ?? Bell;
  const danger = n.tone === "error";
  return (
    <div className="flex items-start gap-3 px-4 py-2.5 hover:bg-accent/50">
      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", danger ? "text-destructive" : "text-muted-foreground")} />
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
        <span className="text-pretty text-sm leading-snug text-foreground">{n.title}</span>
        {n.body ? <span className="line-clamp-2 text-xs text-muted-foreground">{n.body}</span> : null}
        <span className="text-xs text-muted-foreground/80">{timeAgo(new Date(n.createdAt))}</span>
      </button>
      <button
        type="button"
        aria-label={n.read ? "Mark as unread" : "Mark as read"}
        title={n.read ? "Mark as unread" : "Mark as read"}
        onClick={onToggleRead}
        className="relative mt-1.5 flex size-2 shrink-0 after:absolute after:-inset-2"
      >
        <span
          data-read={n.read}
          className="size-2 rounded-full bg-primary data-[read=true]:bg-transparent data-[read=true]:ring-1 data-[read=true]:ring-border"
        />
      </button>
    </div>
  );
}
