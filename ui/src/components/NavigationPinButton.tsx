import { Pin, PinOff } from "lucide-react";
import { SIDEBAR_PINNED_AGENTS_MAX, isAgentChatPinKey } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import type { usePinnedNavigation } from "@/hooks/usePinnedNavigation";

export type PinControls = Pick<ReturnType<typeof usePinnedNavigation>, "keys" | "canPin" | "toggle"> & {
  canPinAgent?: boolean;
};

interface NavigationPinButtonProps {
  pinKey: string;
  label: string;
  pins: PinControls;
  className: string;
}

export function NavigationPinButton({ pinKey, label, pins, className }: NavigationPinButtonProps) {
  const pinned = pins.keys.has(pinKey);
  const atAgentLimit = !pinned && isAgentChatPinKey(pinKey) && pins.canPinAgent === false;
  const Icon = pinned ? PinOff : Pin;
  const action = `${pinned ? "Unpin" : "Pin"} ${label}`;

  return (
    <button
      type="button"
      aria-label={action}
      title={atAgentLimit ? `You can pin up to ${SIDEBAR_PINNED_AGENTS_MAX} agents` : `${action} ${pinned ? "from" : "to"} sidebar`}
      aria-pressed={pinned}
      disabled={!pins.canPin || atAgentLimit}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!atAgentLimit) pins.toggle(pinKey);
      }}
      className={cn(
        "flex items-center justify-center rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:pointer-events-none",
        pinned ? "text-foreground" : "text-muted-foreground",
        className,
      )}
    >
      <Icon aria-hidden className="size-3.5" />
    </button>
  );
}
