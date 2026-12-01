import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Kbd } from "./Kbd";

/**
 * The rail tooltip from the prototype: a raised floating label with the
 * hotkey beside it. Used where a control shows only its icon (the collapsed
 * sidebar rail, icon buttons) so the shortcut is still one hover away.
 */
export function HotkeyTooltip({
  label,
  keys,
  side = "right",
  children,
}: {
  label: string;
  keys?: readonly string[];
  side?: "top" | "right" | "bottom" | "left";
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        sideOffset={8}
        className="flex items-center gap-2 rounded-md border border-border bg-(--rf-raised) px-2 py-1 text-xs text-foreground shadow-(--rf-overlay-shadow) [&_svg]:hidden"
      >
        <span>{label}</span>
        {keys && keys.length > 0 ? <Kbd keys={keys} className="ml-0" /> : null}
      </TooltipContent>
    </Tooltip>
  );
}
