import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useSidebarNumberShortcuts } from "@/hooks/useSidebarNumberShortcuts";
import { MAX_SIDEBAR_SHORTCUTS } from "@/lib/keyboardShortcuts";
import { cn } from "@/lib/utils";

const NO_NUMBERS: ReadonlyMap<string, number> = new Map();
const NumbersContext = createContext(NO_NUMBERS);
const HintsVisibleContext = createContext(false);

/**
 * Gives the first nine `keys` Cmd+1 … Cmd+9, in order. Holding Cmd re-renders
 * only the hints, not the sidebar around them.
 */
export function SidebarNumberShortcuts({ keys, children }: { keys: readonly string[]; children: ReactNode }) {
  const { available, hintsVisible } = useSidebarNumberShortcuts({
    enabled: keys.length > 0,
    // Click the link itself, so the shortcut can never drift from a real click.
    onOpen: (index, { repeat }) => {
      const link = document.querySelector<HTMLElement>(`[data-sidebar-shortcut="${index + 1}"]`);
      if (!link) return false;
      if (!repeat) link.click();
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
      <HintsVisibleContext.Provider value={hintsVisible}>{children}</HintsVisibleContext.Provider>
    </NumbersContext.Provider>
  );
}

/** The number (1–9) that opens this item with Cmd, or null when it has none. */
export function useSidebarShortcutNumber(key: string): number | null {
  return useContext(NumbersContext).get(key) ?? null;
}

/** Marks the link that Cmd+number clicks. */
export function sidebarShortcutLinkProps(number: number | null) {
  return number === null
    ? {}
    : { "data-sidebar-shortcut": number, "aria-keyshortcuts": `Meta+${number}` };
}

/** The small number box, shown only while Cmd is held. */
export function SidebarShortcutHint({ number, className }: { number: number | null; className?: string }) {
  const visible = useContext(HintsVisibleContext);
  if (!visible || number === null) return null;
  return (
    <kbd
      aria-hidden
      data-slot="sidebar-shortcut-hint"
      className={cn(
        "sidebar-shortcut-hint pointer-events-none inline-flex size-4 shrink-0 items-center justify-center rounded-sm border font-mono text-(length:--text-nano) font-medium leading-none text-foreground",
        className,
      )}
    >
      {number}
    </kbd>
  );
}
