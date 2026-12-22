import { useEffect, useRef, useState, type PointerEvent } from "react";
import { ChevronRight, Contrast, Monitor, Moon, Sun } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useFlyoutAppearance } from "@/components/ui/flyout";
import { useSidebar } from "@/context/SidebarContext";
import { useTheme } from "@/context/ThemeContext";
import { cn } from "@/lib/utils";

interface ThemeToggleProps {
  className?: string;
  variant?: "icon" | "menu-action" | "compact-menu-action";
  onAfterToggle?: () => void;
}

const options = [
  { value: "light", label: "Light mode", icon: Sun },
  { value: "dark", label: "Dark mode", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const;

function menuOffsets(compact: boolean, refreshed: boolean, mobile: boolean) {
  const tokens = getComputedStyle(document.documentElement);
  const unit = Number.parseFloat(tokens.getPropertyValue("--sz-4px"));
  const border = Number.parseFloat(tokens.getPropertyValue("--sz-1px"));
  const optionInset = border + unit * (refreshed ? 3 : 2.5);
  const parentInset = compact ? optionInset : border + unit * 4;
  return {
    sideOffset: mobile ? unit : parentInset + unit,
    alignOffset: mobile ? 0 : -optionInset,
    collisionPadding: Number.parseFloat(tokens.getPropertyValue("--sz-8px")),
  };
}

function AppearanceMenu({ className, variant, onAfterToggle }: ThemeToggleProps) {
  const { preference, setTheme } = useTheme();
  const { isMobile } = useSidebar();
  const refreshed = useFlyoutAppearance() === "refreshed";
  const compact = variant === "compact-menu-action";
  const [openedBy, setOpenedBy] = useState<"hover" | "activation" | null>(null);
  const open = openedBy !== null;
  const trigger = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  function cancelClose() {
    clearTimeout(closeTimer.current);
  }

  useEffect(() => cancelClose, []);

  function setOpen(next: boolean) {
    cancelClose();
    setOpenedBy(next ? "activation" : null);
  }

  function scheduleClose(event: PointerEvent) {
    if (event.pointerType !== "mouse" || openedBy !== "hover") return;
    cancelClose();
    const delay = getComputedStyle(event.currentTarget).getPropertyValue("--profile-popover-close-delay");
    closeTimer.current = setTimeout(() => setOpenedBy(null), Number.parseFloat(delay));
  }

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        ref={trigger}
        aria-label="Appearance"
        className={cn(
          "flex w-full items-center text-left text-foreground transition-colors hover:bg-accent data-[state=open]:bg-accent",
          compact
            ? "h-(--profile-popover-row-height) gap-(--profile-popover-row-gap) rounded-lg px-2.5 text-(length:--text-compact) font-medium leading-(--profile-popover-label-line-height)"
            : "gap-3 rounded-xl p-3",
          className,
        )}
        onPointerEnter={(event) => {
          cancelClose();
          if (!open && event.pointerType === "mouse") setOpenedBy("hover");
        }}
        onPointerLeave={scheduleClose}
        onPointerDown={(event) => {
          if (open && event.pointerType === "mouse") {
            event.preventDefault();
            setOpen(true);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className={cn(
          "flex shrink-0 items-center justify-center text-muted-foreground",
          compact ? "size-5" : "rounded-lg border border-border bg-background/70 p-2",
        )}>
          <Contrast className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className={compact ? undefined : "block text-sm font-medium"}>Appearance</span>
          {!compact && (
            <span className="block text-xs text-muted-foreground">
              {options.find(option => option.value === preference)?.label}
            </span>
          )}
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label="Appearance"
        side={isMobile ? "top" : "right"}
        align="start"
        {...(open && menuOffsets(compact, refreshed, isMobile))}
        className="w-(--flyout-width) rounded-xl border-border p-0 shadow-(--shadow-profile-popover)"
        onPointerEnter={cancelClose}
        onPointerLeave={scheduleClose}
        onPointerDownOutside={(event) => {
          if (trigger.current?.contains(event.target as Node)) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            setOpen(false);
          } else if (openedBy === "hover") {
            setOpen(true);
          }
        }}
      >
        <DropdownMenuRadioGroup
          data-flyout-options
          className="flex flex-col gap-0.5 p-2.5"
          value={preference}
        >
          {options.map(({ value, label, icon: Icon }) => (
            <DropdownMenuRadioItem
              key={value}
              value={value}
              trailingCheck
              className="h-(--profile-popover-row-height) gap-(--profile-popover-row-gap) rounded-lg pl-2.5 text-(length:--text-compact) font-medium leading-(--profile-popover-label-line-height) pointer-coarse:min-h-11"
              onSelect={() => {
                setTheme(value);
                onAfterToggle?.();
              }}
            >
              <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
                <Icon className="size-4" />
              </span>
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ThemeToggle({ className, variant = "icon", onAfterToggle }: ThemeToggleProps) {
  const { theme, toggleTheme } = useTheme();
  if (variant !== "icon") {
    return <AppearanceMenu className={className} variant={variant} onAfterToggle={onAfterToggle} />;
  }

  const isDark = theme === "dark";
  const label = isDark ? "Switch to light mode" : "Switch to dark mode";
  const Icon = isDark ? Sun : Moon;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      onClick={() => {
        toggleTheme();
        onAfterToggle?.();
      }}
      aria-label={label}
      title={label}
      className={cn("text-muted-foreground", className)}
    >
      <Icon />
    </Button>
  );
}
