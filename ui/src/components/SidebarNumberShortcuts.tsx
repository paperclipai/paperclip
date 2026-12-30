import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useSidebarNumberShortcuts } from "@/hooks/useSidebarNumberShortcuts";
import { commandKeyLabel, MAX_SIDEBAR_SHORTCUTS } from "@/lib/keyboardShortcuts";
import { motionMilliseconds } from "@/lib/onboarding-motion-tokens";
import { cn } from "@/lib/utils";

const NO_NUMBERS: ReadonlyMap<string, number> = new Map();
const NumbersContext = createContext(NO_NUMBERS);
const HintsVisibleContext = createContext(false);
const PickedContext = createContext<string | null>(null);

/**
 * Gives the first nine `keys` Cmd+1 … Cmd+9, in order. Holding Cmd re-renders
 * only the hints, not the sidebar around them.
 */
export function SidebarNumberShortcuts({ keys, children }: { keys: readonly string[]; children: ReactNode }) {
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  useEffect(() => {
    if (pickedKey === null) return;
    const timer = window.setTimeout(() => setPickedKey(null), motionMilliseconds("--motion-sidebar-agent-picked"));
    return () => window.clearTimeout(timer);
  }, [pickedKey]);
  const { available, hintsVisible } = useSidebarNumberShortcuts({
    enabled: keys.length > 0,
    // Click the link itself, so the shortcut can never drift from a real click.
    onOpen: (index, { repeat }) => {
      const link = document.querySelector<HTMLElement>(`[data-sidebar-shortcut="${index + 1}"]`);
      if (!link) return false;
      if (!repeat) {
        link.click();
        setPickedKey(keys[index] ?? null);
      }
      return true;
    },
  });
  const numbers = useMemo(
    () => available
      ? new Map(keys.slice(0, MAX_SIDEBAR_SHORTCUTS).map((key, index) => [key, index + 1]))
      : NO_NUMBERS,
    [available, keys],
  );
  return (
    <NumbersContext.Provider value={numbers}>
      <HintsVisibleContext.Provider value={hintsVisible}>
        <PickedContext.Provider value={pickedKey}>{children}</PickedContext.Provider>
      </HintsVisibleContext.Provider>
    </NumbersContext.Provider>
  );
}

/** The number (1–9) that opens this item with Cmd, or null when it has none. */
export function useSidebarShortcutNumber(key: string): number | null {
  return useContext(NumbersContext).get(key) ?? null;
}

/** True for a moment after Cmd+number opens this item. */
export function useSidebarShortcutPicked(key: string): boolean {
  return useContext(PickedContext) === key;
}

/** Marks the link that Cmd+number clicks. */
export function sidebarShortcutLinkProps(number: number | null) {
  return number === null
    ? {}
    : { "data-sidebar-shortcut": number, "aria-keyshortcuts": `Meta+${number}` };
}

/** The small shortcut box (⌘1), shown only while Cmd is held. */
export function SidebarShortcutHint({ number, className }: { number: number | null; className?: string }) {
  const visible = useContext(HintsVisibleContext);
  if (!visible || number === null) return null;
  return (
    <kbd
      aria-hidden
      data-slot="sidebar-shortcut-hint"
      className={cn(
        "sidebar-shortcut-hint pointer-events-none inline-flex h-4 shrink-0 items-center justify-center rounded-sm border px-1 font-mono text-(length:--text-nano) font-medium leading-none text-foreground",
        className,
      )}
    >
      {commandKeyLabel()}{number}
    </kbd>
  );
}
