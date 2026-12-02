import { useWorkspaceWallpaper } from "@/context/ThemeContext";
import { GradientWallpaper } from "./GradientWallpaper";
import { getSelectableWallpaper, wallpaperThumbnail } from "./wallpapers";

export function WorkspaceWallpaper() {
  const preference = useWorkspaceWallpaper();
  if (!preference || preference.wallpaperId === "blank") return null;

  const { wallpaperId, theme } = preference;
  const { gradient } = getSelectableWallpaper(wallpaperId);
  if (!gradient) return null;

  return (
    <div
      aria-hidden="true"
      data-workspace-wallpaper={wallpaperId}
      className="pointer-events-none absolute inset-0 -z-10"
    >
      <div className="sticky top-0 h-dvh max-h-full">
        <GradientWallpaper config={gradient} isDark={theme === "dark"} />
        <div
          className="workspace-wallpaper-fallback absolute inset-0 bg-cover bg-center"
          style={{ backgroundImage: `url("${wallpaperThumbnail(wallpaperId, theme)}")` }}
        />
      </div>
    </div>
  );
}
