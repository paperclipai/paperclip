import { useState } from "react";
import type { LucideIcon } from "lucide-react";
import { useAccountIdentity } from "@/api/companies-query";
import type { NavShortcutId } from "@/lib/nav-shortcuts";
import type { SidebarBadgeStyle, SidebarVisibility } from "@/lib/sidebar-visibility";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";

export type SidebarDestination = {
  label: string;
  to: string;
  icon: LucideIcon;
  group: "main" | "work" | "org" | "admin";
  shortcut?: NavShortcutId;
  badge?: number;
  badgeLabel?: string;
};

type Preferences = { badgeStyle: SidebarBadgeStyle; visibility: Record<string, SidebarVisibility> };

const defaults: Preferences = { badgeStyle: "count", visibility: {} };
const groups = { main: "Workspace", work: "Work", org: "Agent team", admin: "Administration" };
const selectClass = "min-h-8 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function load(key: string | null): Preferences {
  if (!key) return defaults;
  try {
    const saved: Partial<Preferences> | null = JSON.parse(localStorage.getItem(key) ?? "null");
    return { badgeStyle: saved?.badgeStyle === "dot" ? "dot" : "count", visibility: saved?.visibility ?? {} };
  } catch {
    return defaults;
  }
}

export function useSidebarCustomization() {
  const { current, userId } = useAccountIdentity();
  const key = current ? `paperclip.sidebar-customization.v1:${encodeURIComponent(userId ?? "local-board")}` : null;
  const [snapshot, setSnapshot] = useState(() => ({ key, value: load(key) }));
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const preferences = snapshot.key === key ? snapshot.value : load(key);
  function save(value: Preferences) {
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
      setSnapshot({ key, value });
      setFailedKey(null);
    } catch {
      setFailedKey(key);
    }
  }
  return { preferences, save, canSave: !!key, error: key && failedKey === key ? "Couldn’t save sidebar preferences." : null };
}

export function SidebarCustomization({
  open, onOpenChange, destinations, preferences, save, canSave, error,
}: ReturnType<typeof useSidebarCustomization> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  destinations: readonly SidebarDestination[];
}) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent aria-describedby={undefined} className="flex max-h-(--pct-80) flex-col overflow-y-auto">
      <DialogHeader><DialogTitle>Customize sidebar</DialogTitle></DialogHeader>
      {destinations.some(item => item.badge !== undefined) && <label className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2 text-sm font-medium">
        Default badge style
        <select className={selectClass} disabled={!canSave} value={preferences.badgeStyle}
          onChange={event => save({ ...preferences, badgeStyle: event.currentTarget.value as SidebarBadgeStyle })}>
          <option value="count">Count</option>
          <option value="dot">Dot</option>
        </select>
      </label>}
      {Object.entries(groups).map(([group, label]) => {
        const items = destinations.filter(item => item.group === group);
        if (items.length === 0) return null;
        return <fieldset key={group} className="min-w-0 rounded-lg border px-3 py-2">
          <legend className="px-1 text-xs font-medium text-muted-foreground">{label}</legend>
          <div className="grid divide-y divide-border">
            {items.map(({ to, label, icon: Icon, badge }) => (
              <label key={to} className="flex min-w-0 items-center justify-between gap-3 py-1.5 text-sm">
                <span className="flex min-w-0 items-center gap-2"><Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{label}</span></span>
                <select className={selectClass} disabled={!canSave} value={preferences.visibility[to] ?? (group === "main" ? "always" : "more")}
                  onChange={event => save({ ...preferences, visibility: { ...preferences.visibility, [to]: event.currentTarget.value as SidebarVisibility } })}>
                  <option value="always">Always show</option>
                  {badge !== undefined && <option value="badged">Show when badged</option>}
                  <option value="more">Don’t show</option>
                </select>
              </label>
            ))}
          </div>
        </fieldset>;
      })}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}
