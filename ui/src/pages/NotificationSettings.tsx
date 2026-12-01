import { useEffect, useState } from "react";
import { Bell } from "lucide-react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { ConnectedSources } from "@/components/ConnectedSources";
import {
  NOTIFICATION_GROUPS,
  clearNotifications,
  desktopPermission,
  requestDesktopPermission,
  setNotificationPrefs,
  useNotificationPrefs,
  useNotifications,
  type DesktopPermission,
  type NotificationCategory,
  type NotificationChannelPrefs,
} from "@/lib/notifications";

const CHANNELS: ReadonlyArray<{ key: keyof NotificationChannelPrefs; label: string }> = [
  { key: "bell", label: "Bell" },
  { key: "desktop", label: "Desktop" },
];

export function NotificationSettings() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const prefs = useNotificationPrefs();
  const items = useNotifications(selectedCompanyId);
  const [permission, setPermission] = useState<DesktopPermission>(() => desktopPermission());

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Notifications" },
    ]);
  }, [setBreadcrumbs]);

  const setDesktop = async (on: boolean) => {
    if (on && permission !== "granted") {
      const result = await requestDesktopPermission();
      setPermission(result);
      if (result !== "granted") return;
    }
    setNotificationPrefs((p) => ({ ...p, desktop: on }));
  };

  const toggle = (category: NotificationCategory, channel: keyof NotificationChannelPrefs) =>
    setNotificationPrefs((p) => ({
      ...p,
      categories: {
        ...p.categories,
        [category]: { ...p.categories[category], [channel]: !p.categories[category][channel] },
      },
    }));

  const desktopOn = prefs.desktop && permission === "granted";
  const desktopNote =
    permission === "unsupported"
      ? "This window can't show desktop alerts. Open Paperclip in Chrome or Safari to use them."
      : permission === "denied"
        ? "Alerts are blocked for this site. Allow notifications for it in your browser or System Settings, then turn this on."
        : "Alerts while Paperclip is open but not in front. Each one opens what it's about.";

  return (
    <div className="min-w-0 max-w-3xl space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Bell className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Notifications</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          Anything that needs a decision goes to your Inbox. Everything else goes to Notifications, under the bell.
          Choose what shows there and what also reaches you as a desktop alert.
        </p>
      </div>

      {selectedCompanyId ? <ConnectedSources companyId={selectedCompanyId} /> : null}

      <Card className="block rounded-xl border-border/70 p-0">
        <div className="flex items-center gap-4 px-5 py-4">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium text-foreground">Desktop notifications</p>
            <p className="text-sm text-muted-foreground">{desktopNote}</p>
          </div>
          <ToggleSwitch
            aria-label="Desktop notifications"
            checked={desktopOn}
            disabled={permission === "unsupported" || permission === "denied"}
            onCheckedChange={(on) => void setDesktop(on)}
          />
        </div>
      </Card>

      {NOTIFICATION_GROUPS.map((group) => (
        <section key={group.label} className="space-y-2">
          <h2 className="px-1 text-xs font-medium text-muted-foreground">{group.label}</h2>
          <Card className="block overflow-hidden rounded-xl border-border/70 p-0">
            <div className="flex items-center gap-2 border-b border-border px-5 py-2.5 text-xs text-muted-foreground">
              <span className="flex-1">Activity</span>
              {CHANNELS.map((c) => (
                <span key={c.key} className="w-16 text-center">
                  {c.label}
                </span>
              ))}
            </div>
            {group.categories.map((cat) => (
              <div key={cat.key} className="flex items-center gap-2 border-b border-border px-5 py-3 last:border-b-0">
                <span className="flex-1 text-sm text-foreground">{cat.label}</span>
                {CHANNELS.map((c) => (
                  <span key={c.key} className="flex w-16 justify-center">
                    <input
                      type="checkbox"
                      aria-label={`${cat.label}, ${c.label}`}
                      checked={prefs.categories[cat.key][c.key]}
                      disabled={c.key === "desktop" && !desktopOn}
                      onChange={() => toggle(cat.key, c.key)}
                      className="size-4 accent-primary disabled:opacity-40"
                    />
                  </span>
                ))}
              </div>
            ))}
          </Card>
        </section>
      ))}

      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          size="sm"
          disabled={!selectedCompanyId || items.length === 0}
          onClick={() => selectedCompanyId && clearNotifications(selectedCompanyId)}
        >
          Clear all notifications
        </Button>
        <span className="text-xs text-muted-foreground">
          Kept on this computer. The latest 100 are saved.
        </span>
      </div>
    </div>
  );
}
