import { cn } from "../lib/utils";
import { getProjectIcon } from "../lib/project-icons";

/**
 * Reusable project icon / tile.
 *
 * - `appearance="tile"` (default for `sm`, `md`, `lg`): renders a colored icon
 *   on a subtly tinted darker/color background (or neutral `bg-muted` when
 *   unset). Used in New Project, Projects list rows, and ProjectDetail header.
 * - `appearance="icon"` (default for `xs`): renders just the colored icon with
 *   no background box. Used in the sidebar and inline project references.
 */

export type ProjectTileSize = "xs" | "sm" | "md" | "lg";
export type ProjectTileAppearance = "tile" | "icon";

const TILE_SIZE_STYLES: Record<ProjectTileSize, { box: string; icon: string }> = {
  xs: { box: "h-4 w-4 rounded-sm", icon: "h-3 w-3" },
  sm: { box: "h-6 w-6 rounded-md", icon: "h-3.5 w-3.5" },
  md: { box: "h-7 w-7 rounded-lg", icon: "h-4 w-4" },
  lg: { box: "h-9 w-9 rounded-lg", icon: "h-5 w-5" },
};

const ICON_SIZE_STYLES: Record<ProjectTileSize, { box: string; icon: string }> = {
  xs: { box: "h-4 w-4", icon: "h-4 w-4" },
  sm: { box: "h-4 w-4", icon: "h-4 w-4" },
  md: { box: "h-5 w-5", icon: "h-5 w-5" },
  lg: { box: "h-6 w-6", icon: "h-6 w-6" },
};

export interface ProjectTileProps {
  /** Optional project color. When unset, stays neutral muted. */
  color?: string | null;
  /** Optional Lucide icon name. When unset, defaults to `folder`. */
  icon?: string | null;
  size?: ProjectTileSize;
  /** Defaults to `"icon"` for `size="xs"` (sidebar/inline) and `"tile"` otherwise. */
  appearance?: ProjectTileAppearance;
  className?: string;
}

export function ProjectTile({ color, icon, size = "md", appearance, className }: ProjectTileProps) {
  const resolvedAppearance: ProjectTileAppearance = appearance ?? (size === "xs" ? "icon" : "tile");
  const tinted = Boolean(color);
  const Icon = getProjectIcon(icon);

  if (resolvedAppearance === "icon") {
    const dims = ICON_SIZE_STYLES[size];
    return (
      <span
        aria-hidden
        data-project-tile-appearance="icon"
        className={cn(
          "inline-flex shrink-0 items-center justify-center",
          dims.box,
          !tinted && "text-muted-foreground",
          className,
        )}
        style={tinted ? { color: color ?? undefined } : undefined}
      >
        <Icon className={dims.icon} />
      </span>
    );
  }

  const dims = TILE_SIZE_STYLES[size];
  return (
    <span
      aria-hidden
      data-project-tile-appearance="tile"
      className={cn(
        "inline-flex shrink-0 items-center justify-center",
        dims.box,
        !tinted && "bg-muted text-muted-foreground",
        className,
      )}
      style={
        tinted
          ? {
              color: color ?? undefined,
              backgroundColor: `color-mix(in srgb, ${color} 18%, transparent)`,
            }
          : undefined
      }
    >
      <Icon className={dims.icon} />
    </span>
  );
}
