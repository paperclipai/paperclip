import { useEffect } from "react";
import { SettingsChoice, SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useTheme } from "@/context/ThemeContext";

const THEME_OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

/** Light or dark. Saved on this computer, like the theme switch in ⌘K. */
export function SettingsAppearance() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { theme, setTheme } = useTheme();
  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Appearance" },
    ]);
  }, [setBreadcrumbs]);

  return (
    <SettingsPage>
      <SettingsPageHeader title="Appearance" />
      <SettingsGroup title="Theme">
        <SettingsRow label="Color mode" description="Saved on this computer. Until you pick one, Paperclip follows your system setting.">
          <SettingsChoice
            ariaLabel="Color mode"
            options={THEME_OPTIONS}
            value={theme}
            onChange={(next) => setTheme(next)}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
