import { useEffect, useState } from "react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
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
    <SettingsPage className="min-w-0">
      <SettingsPageHeader
        title="Notifications"
        description="Anything that needs a decision goes to your Inbox. Everything else goes to Notifications, under the bell. Choose what shows there and what also reaches you as a desktop alert."
      />

      {selectedCompanyId ? <ConnectedSources companyId={selectedCompanyId} /> : null}

      <SettingsGroup title="Desktop">
        <SettingsRow label="Desktop notifications" description={desktopNote}>
          <ToggleSwitch
            aria-label="Desktop notifications"
            checked={desktopOn}
            disabled={permission === "unsupported" || permission === "denied"}
            onCheckedChange={(on) => void setDesktop(on)}
          />
        </SettingsRow>
      </SettingsGroup>

      {NOTIFICATION_GROUPS.map((group) => (
        <SettingsGroup key={group.label} title={group.label}>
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
        </SettingsGroup>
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
    </SettingsPage>
  );
}
