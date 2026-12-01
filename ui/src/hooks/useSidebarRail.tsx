import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

/**
 * Desktop sidebar collapse: the full sidebar folds to an icon rail. The choice
 * is remembered per browser. Mobile keeps its drawer and ignores this.
 */
const STORAGE_KEY = "paperclip.sidebar.collapsed";

/** Rail width in px, matching the prototype's 56px rail. */
export const SIDEBAR_RAIL_WIDTH = 56;

function readStoredCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredCollapsed(collapsed: boolean) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Storage can be unavailable in private contexts; collapsing still works.
  }
}

export interface SidebarRailValue {
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  toggleCollapsed: () => void;
}

const NOOP_RAIL: SidebarRailValue = {
  collapsed: false,
  setCollapsed: () => {},
  toggleCollapsed: () => {},
};

const SidebarRailContext = createContext<SidebarRailValue | null>(null);

/** Owns the collapsed state. Layout calls this once and provides it. */
export function useSidebarRailState(): SidebarRailValue {
  const [collapsed, setCollapsedState] = useState(readStoredCollapsed);

  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    writeStoredCollapsed(next);
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsedState((current) => {
      const next = !current;
      writeStoredCollapsed(next);
      return next;
    });
  }, []);

  return useMemo(() => ({ collapsed, setCollapsed, toggleCollapsed }), [collapsed, setCollapsed, toggleCollapsed]);
}

export function SidebarRailProvider({ value, children }: { value: SidebarRailValue; children: ReactNode }) {
  return <SidebarRailContext.Provider value={value}>{children}</SidebarRailContext.Provider>;
}

/** Reads the rail state. Outside the shell (stories, tests) it is always expanded. */
export function useSidebarRail(): SidebarRailValue {
  return useContext(SidebarRailContext) ?? NOOP_RAIL;
}
