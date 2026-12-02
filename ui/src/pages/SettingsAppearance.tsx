import { Check } from "lucide-react";
import { useEffect } from "react";
import { SettingsChoice, SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useTheme } from "@/context/ThemeContext";

import { DEFAULT_WALLPAPER_ID, WALLPAPERS, wallpaperThumbnail } from "@/components/wallpaper/wallpapers";
import { cn } from "@/lib/utils";

const THEME_OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

export function SettingsAppearance() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { theme, setTheme, wallpaperId, setWallpaperId } = useTheme();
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
        <SettingsRow label="Wallpaper" description="The background behind your workspace." stacked>
          <div role="radiogroup" aria-label="Wallpaper" className="grid grid-cols-3 gap-2">
            {WALLPAPERS.map(({ id, name }) => {
              const selected = id === wallpaperId;
              return (
                <label key={id} className="group relative flex min-w-0 cursor-pointer flex-col gap-1">
                  <input
                    type="radio"
                    name="workspace-wallpaper"
                    checked={selected}
                    onChange={() => setWallpaperId(id)}
                    className="peer sr-only"
                  />
                  <span
                    className={cn(
                      "aspect-video overflow-hidden rounded-lg border bg-background peer-focus-visible:ring-2 peer-focus-visible:ring-ring",
                      selected ? "border-ring" : "border-border group-hover:border-muted-foreground",
                    )}
                  >
                    {id !== "blank" ? (
                      <img src={wallpaperThumbnail(id, theme)} alt="" className="size-full object-cover" />
                    ) : null}
                  </span>
                  <span className="flex min-w-0 items-center gap-1 text-xs">
                    {name}
                    {id === DEFAULT_WALLPAPER_ID ? (
                      <span className="rounded border border-border px-1 text-muted-foreground">Default</span>
                    ) : null}
                    {selected ? <Check aria-hidden="true" className="ml-auto size-3 shrink-0 max-sm:absolute max-sm:right-1 max-sm:top-1" /> : null}
                  </span>
                </label>
              );
            })}
          </div>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
