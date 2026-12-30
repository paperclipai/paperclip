import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useSidebarNumberShortcuts } from "@/hooks/useSidebarNumberShortcuts";
import { MAX_SIDEBAR_SHORTCUTS, sidebarShortcutModifiers, sidebarShortcutSymbol } from "@/lib/keyboardShortcuts";
import { motionMilliseconds } from "@/lib/onboarding-motion-tokens";
import { cn } from "@/lib/utils";

const NO_NUMBERS: ReadonlyMap<string, number> = new Map();
const NumbersContext = createContext(NO_NUMBERS);
const HintsVisibleContext = createContext(false);
/** `count` tells two picks of the same item apart. */
type SidebarPick = { key: string; count: number };
const PickContext = createContext<SidebarPick | null>(null);

/**
 * Gives the first nine `keys` Cmd+1 … Cmd+9 (Ctrl in an iPad browser), in
 * order. Holding the modifier re-renders only the hints, not the sidebar
 * around them.
 */
export function SidebarNumberShortcuts({ keys, children }: { keys: readonly string[]; children: ReactNode }) {
  const [pick, setPick] = useState<SidebarPick | null>(null);
  useEffect(() => {
    if (pick === null) return;
    const timer = window.setTimeout(() => setPick(null), motionMilliseconds("--motion-sidebar-agent-picked"));
    return () => window.clearTimeout(timer);
  }, [pick]);
  const { available, hintsVisible } = useSidebarNumberShortcuts({
    enabled: keys.length > 0,
    // Click the link itself, so the shortcut can never drift from a real click.
    onOpen: (index, { repeat }) => {
      const link = document.querySelector<HTMLElement>(`[data-sidebar-shortcut="${index + 1}"]`);
      if (!link) return false;
      if (!repeat) {
        link.click();
        const key = keys[index];
        if (key !== undefined) setPick((last) => ({ key, count: (last?.count ?? 0) + 1 }));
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
        <PickContext.Provider value={pick}>{children}</PickContext.Provider>
      </HintsVisibleContext.Provider>
    </NumbersContext.Provider>
  );
}

/** The number (1–9) that opens this item with Cmd, or null when it has none. */
export function useSidebarShortcutNumber(key: string): number | null {
  return useContext(NumbersContext).get(key) ?? null;
}

/**
 * Above zero for a moment after Cmd+number opens this item. It changes with
 * every pick, so a second pick can restart the reaction.
 */
export function useSidebarShortcutPick(key: string): number {
  const pick = useContext(PickContext);
  return pick?.key === key ? pick.count : 0;
}

/** Marks the link that the number shortcut clicks. */
export function sidebarShortcutLinkProps(number: number | null) {
  if (number === null) return {};
  return {
    "data-sidebar-shortcut": number,
    "aria-keyshortcuts": sidebarShortcutModifiers().map((modifier) => `${modifier}+${number}`).join(" "),
  };
}

/** The small shortcut box (⌘1, or ⌃1 in an iPad browser), shown only while the modifier is held. */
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
      {sidebarShortcutSymbol()}{number}
    </kbd>
  );
}
