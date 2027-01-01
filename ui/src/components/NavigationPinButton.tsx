import { Pin, PinOff } from "lucide-react";
import { SIDEBAR_PINNED_AGENTS_MAX, isAgentChatPinKey } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import type { usePinnedNavigation } from "@/hooks/usePinnedNavigation";

export type PinControls = Pick<ReturnType<typeof usePinnedNavigation>, "keys" | "canPin" | "toggle"> & {
  canPinAgent?: boolean;
};

export function getPinButtonState(
  pins: Pick<PinControls, "keys" | "canPin" | "canPinAgent">,
  pinKey: string,
  label: string,
  options?: { suffix?: boolean },
) {
  const pinned = pins.keys.has(pinKey);
  const atAgentLimit = pins.canPin && !pinned && isAgentChatPinKey(pinKey) && pins.canPinAgent === false;
  const action = `${pinned ? "Unpin" : "Pin"} ${label}`;
  const disabled = !pins.canPin || atAgentLimit;
  const title = atAgentLimit
    ? `You can pin up to ${SIDEBAR_PINNED_AGENTS_MAX} agents`
    : options?.suffix
      ? `${action} ${pinned ? "from" : "to"} sidebar`
      : action;
  return { pinned, atAgentLimit, action, disabled, title };
}

interface NavigationPinButtonProps {
  pinKey: string;
  label: string;
  pins: PinControls;
  className: string;
}

export function NavigationPinButton({ pinKey, label, pins, className }: NavigationPinButtonProps) {
  const { pinned, action, disabled, title } = getPinButtonState(pins, pinKey, label, { suffix: true });
  const Icon = pinned ? PinOff : Pin;

  return (
    <button
      type="button"
      aria-label={action}
      title={title}
      aria-pressed={pinned}
      disabled={disabled}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!disabled) pins.toggle(pinKey);
      }}
      className={cn(
        "flex items-center justify-center rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
        pinned ? "text-foreground" : "text-muted-foreground",
        className,
      )}
    >
      <Icon aria-hidden className="size-3.5" />
    </button>
  );
}
