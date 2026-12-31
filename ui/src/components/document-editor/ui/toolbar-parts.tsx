import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatShortcut } from "./shortcut-label";

export function ToolbarButton({
  label,
  shortcut,
  isActive,
  className,
  children,
  ...props
}: {
  label: string;
  shortcut?: string;
  isActive?: boolean;
} & Omit<React.ComponentProps<typeof Button>, "aria-label" | "aria-pressed" | "variant" | "size">) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          aria-pressed={isActive}
          className={cn(
            "size-8 pointer-coarse:size-11 [&_svg:not([class*='size-'])]:size-4",
            isActive && "bg-selected",
            className,
          )}
          onMouseDown={(event) => event.preventDefault()}
          {...props}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {shortcut ? <span className="ml-2 opacity-70">{formatShortcut(shortcut)}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

export function ToolbarMenu({
  label,
  trigger,
  children,
  isActive,
  className,
  contentClassName,
  align = "start",
  side,
  onOpenChange,
  onReturnFocus,
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  isActive?: boolean;
  className?: string;
  contentClassName?: string;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom";
  onOpenChange?: (open: boolean) => void;
  onReturnFocus?: () => void;
}) {
  return (
    <DropdownMenu onOpenChange={onOpenChange} modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={label}
          title={label}
          className={cn(
            "h-8 gap-0.5 px-1.5 pointer-coarse:h-11 [&_svg:not([class*='size-'])]:size-4",
            isActive && "bg-selected",
            className,
          )}
        >
          {trigger}
          <ChevronDown className="size-3 text-muted-foreground" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        side={side}
        data-document-floating=""
        className={contentClassName}
        onCloseAutoFocus={(event) => {
          if (!onReturnFocus) return;
          event.preventDefault();
          onReturnFocus();
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ToolbarDivider() {
  return <span className="mx-0.5 h-5 w-px shrink-0 bg-border" aria-hidden />;
}
