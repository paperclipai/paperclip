import { useCallback, useMemo, useRef, useState, type UIEvent } from "react";
import { PROJECT_COLORS, PROJECT_ICON_NAMES, type ProjectIconName } from "@paperclipai/shared";
import { Ban, Search, X } from "lucide-react";
import { ProjectTile, type ProjectTileSize } from "./ProjectTile";
import { ColorSwatch } from "./ui/color-swatch";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { PROJECT_ICON_KEYWORDS } from "@/lib/project-icon-keywords";
import { PROJECT_ICONS } from "@/lib/project-icons";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";

const DEFAULT_PROJECT_ICON: ProjectIconName = "folder";
const INITIAL_VISIBLE_ICONS = 56;
const ICON_BATCH_SIZE = 56;
const PROJECT_ICON_ENTRIES = PROJECT_ICON_NAMES.map((name) => {
  const spacedName = name.includes("-") ? name.replaceAll("-", " ") : "";
  const keywords = PROJECT_ICON_KEYWORDS[name] ?? "";
  const searchText = [name, spacedName, keywords].filter(Boolean).join(" ").toLowerCase();
  return [name, PROJECT_ICONS[name], searchText] as const;
});

/**
 * Allows native trackpad / wheel / touch scrolling inside a portaled popover
 * rendered while a Radix modal Dialog has `react-remove-scroll` active on
 * `window` / `document`. Uses a callback ref so listeners attach the exact
 * moment the portaled scrollable node mounts.
 */
export function usePortalScrollUnlock<T extends HTMLElement>() {
  const cleanupRef = useRef<(() => void) | null>(null);
  return useCallback((node: T | null) => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    if (!node) return;
    const stopPropagation = (event: Event) => {
      if (node.scrollHeight > node.clientHeight) {
        event.stopPropagation();
      }
    };
    node.addEventListener("wheel", stopPropagation, { passive: true });
    node.addEventListener("touchmove", stopPropagation, { passive: true });
    cleanupRef.current = () => {
      node.removeEventListener("wheel", stopPropagation);
      node.removeEventListener("touchmove", stopPropagation);
    };
  }, []);
}

export interface ProjectIconColorPickerProps {
  icon: string | null;
  color: string | null;
  onSelectIcon: (icon: ProjectIconName | null) => void;
  onSelectColor: (color: string | null) => void;
  size?: ProjectTileSize;
  defaultOpen?: boolean;
  disabled?: boolean;
}

export function ProjectIconColorPicker({
  icon,
  color,
  onSelectIcon,
  onSelectColor,
  size = "sm",
  defaultOpen = false,
  disabled = false,
}: ProjectIconColorPickerProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ICONS);
  const scrollRef = usePortalScrollUnlock<HTMLDivElement>();

  const filteredIcons = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return PROJECT_ICON_ENTRIES;
    return PROJECT_ICON_ENTRIES.filter(([, , searchText]) => searchText.includes(query));
  }, [search]);

  const visibleIcons = useMemo(
    () => filteredIcons.slice(0, visibleCount),
    [filteredIcons, visibleCount],
  );
  const remainingCount = filteredIcons.length - visibleIcons.length;

  const updateSearch = useCallback((value: string) => {
    setSearch(value);
    setVisibleCount(INITIAL_VISIBLE_ICONS);
  }, []);

  const handleGridScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const element = event.currentTarget;
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 48) {
        setVisibleCount((prev) =>
          prev >= filteredIcons.length ? prev : Math.min(prev + ICON_BATCH_SIZE, filteredIcons.length),
        );
      }
    },
    [filteredIcons.length],
  );

  const activeIcon = (icon as ProjectIconName | null) ?? DEFAULT_PROJECT_ICON;
  const isDefault = (icon === null || icon === DEFAULT_PROJECT_ICON) && color === null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setSearch("");
          setVisibleCount(INITIAL_VISIBLE_ICONS);
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md outline-none transition-(--tp-box-shadow)",
            "hover:ring-2 hover:ring-foreground/20 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
          )}
          aria-label="Change project icon and color"
          title="Choose icon and color"
        >
          <ProjectTile color={color} icon={icon} size={size} appearance="tile" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-72 p-3"
        onEscapeKeyDown={(event) => {
          if (search) {
            event.preventDefault();
            updateSearch("");
          }
        }}
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 rounded-md border border-input bg-transparent px-2.5 focus-within:border-ring focus-within:ring-(length:--rad-3) focus-within:ring-ring/25">
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              type="text"
              aria-label="Search icons"
              value={search}
              onChange={(event) => updateSearch(event.target.value)}
              placeholder="Search icons"
              autoFocus
              className="h-8 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            {search && (
              <button
                type="button"
                onClick={() => updateSearch("")}
                aria-label="Clear icon search"
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            ref={scrollRef}
            onScroll={handleGridScroll}
            role="group"
            aria-label="Project icons"
            className="grid max-h-56 grid-cols-7 gap-1 overflow-y-auto overscroll-contain touch-pan-y p-0.5 pointer-coarse:grid-cols-5"
          >
            {visibleIcons.map(([name, Icon]) => {
              const selected = activeIcon === name;
              return (
                <button
                  key={name}
                  type="button"
                  onClick={() => onSelectIcon(name)}
                  aria-label={`Select ${name} icon`}
                  aria-pressed={selected}
                  title={name}
                  className={cn(
                    "flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors pointer-coarse:size-11",
                    uiStyle("hover:bg-accent", "hover:bg-muted"),
                    selected && uiStyle("bg-accent ring-1 ring-primary", "bg-selected ring-1 ring-input"),
                  )}
                  style={color ? { color } : undefined}
                >
                  <Icon className="size-4" />
                </button>
              );
            })}
            {remainingCount > 0 && (
              <button
                type="button"
                onClick={() =>
                  setVisibleCount((prev) => Math.min(prev + ICON_BATCH_SIZE, filteredIcons.length))
                }
                className="col-span-full mt-1 cursor-pointer rounded-md py-1 text-center text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                Show more ({remainingCount} remaining)
              </button>
            )}
            {filteredIcons.length === 0 && (
              <p className="col-span-full py-4 text-center text-xs text-muted-foreground">No matching icons</p>
            )}
          </div>

          <div className="border-t border-border pt-3">
            <div className="grid grid-cols-6 gap-1.5" role="group" aria-label="Project color">
              {[null, ...PROJECT_COLORS].map((swatch) => (
                <ColorSwatch
                  key={swatch ?? "neutral"}
                  variant="project"
                  color={swatch}
                  selected={swatch === color}
                  onSelect={() => onSelectColor(swatch)}
                  label={swatch ? `Select color ${swatch}` : "Reset to neutral gray"}
                  title={swatch ? undefined : "Neutral (default)"}
                >
                  {!swatch && <ProjectTile color={null} icon={activeIcon} size="sm" appearance="tile" />}
                </ColorSwatch>
              ))}
            </div>
          </div>

          <div className="border-t border-border pt-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isDefault}
              className="w-full justify-center gap-2 text-muted-foreground hover:text-foreground"
              onClick={() => {
                onSelectIcon(null);
                onSelectColor(null);
              }}
            >
              <Ban className="size-3.5" aria-hidden="true" />
              Reset icon and color
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
