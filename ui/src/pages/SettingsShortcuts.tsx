import { useEffect } from "react";
import { KeyCap, buildSections } from "@/components/KeyboardShortcutsCheatsheet";
import { SettingsGroup, SettingsPage, SettingsPageHeader } from "@/components/settings/SettingsGroup";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";

/** Every keyboard shortcut, keys on the left and what they do on the right. */
export function SettingsShortcuts() {
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Shortcuts" },
    ]);
  }, [setBreadcrumbs]);

  return (
    <SettingsPage>
      <SettingsPageHeader
        title="Shortcuts"
        description="Shortcuts are off while you type in a field. Press ? anywhere to see them in a dialog."
      />
      {buildSections().map((section) => (
        <SettingsGroup key={section.title} title={section.title}>
          {section.shortcuts.map((shortcut) => (
            <div
              key={shortcut.label + shortcut.keys.join()}
              data-slot="settings-row"
              className="grid grid-cols-[minmax(7rem,10rem)_1fr] items-center gap-4 border-b border-border px-5 py-2.5 last:border-b-0"
            >
              <span className="flex flex-wrap items-center gap-1">
                {shortcut.keys.map((key, index) => (
                  <span key={`${key}-${index}`} className="flex items-center gap-1">
                    {index > 0 ? (
                      <span className="text-xs text-muted-foreground">{shortcut.combo ? "+" : "then"}</span>
                    ) : null}
                    <KeyCap>{key}</KeyCap>
                  </span>
                ))}
              </span>
              <span className="text-sm text-foreground">{shortcut.label}</span>
            </div>
          ))}
        </SettingsGroup>
      ))}
    </SettingsPage>
  );
}
