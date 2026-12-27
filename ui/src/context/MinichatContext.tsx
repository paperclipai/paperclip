import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Agent } from "@paperclipai/shared";
import type { MinichatPageContext } from "@/components/minichat/types";

export interface MinichatOffset {
  x: number;
  y: number;
}

export interface MinichatContextValue {
  open: boolean;
  minimized: boolean;
  companyId: string | null;
  context: MinichatPageContext | null;
  selectedAgentId: string | null;
  offset: MinichatOffset;
  lastAgentByPage: Readonly<Record<string, string>>;
  openMinichat: (context: MinichatPageContext, companyId?: string | null) => void;
  toggleMinichat: (context: MinichatPageContext, companyId?: string | null) => void;
  updateContext: (context: MinichatPageContext) => void;
  selectAgent: (agentId: string, companyId?: string | null) => void;
  setMinimized: (minimized: boolean) => void;
  setOffset: (offset: MinichatOffset) => void;
  resetOffset: () => void;
  closeMinichat: () => void;
}

const MinichatContext = createContext<MinichatContextValue | null>(null);

export function pageMemoryKey(companyId: string | null | undefined, pageUrl: string): string {
  return `${companyId ?? "__default__"}:${pageUrl}`;
}

/**
 * Resolves the active Minichat agent in documented priority order:
 * 1. Explicit user selection in the open window
 * 2. Page-specific default (`context.defaultAgentId`)
 * 3. Last agent used on this `(companyId, pageUrl)` during this session
 * 4. Last agent chatted with globally (`recentAgentIds`)
 * 5. First available non-terminated company agent
 */
export function resolveMinichatDefaultAgentId(input: {
  agents: ReadonlyArray<Pick<Agent, "id" | "status">>;
  selectedAgentId: string | null;
  context: MinichatPageContext | null;
  companyId: string | null | undefined;
  lastAgentByPage: Readonly<Record<string, string>>;
  recentAgentIds: readonly string[];
}): string | null {
  const activeAgents = input.agents.filter((agent) => agent.status !== "terminated");
  const validIds = new Set(activeAgents.map((agent) => agent.id));
  if (validIds.size === 0) return null;

  if (input.selectedAgentId && validIds.has(input.selectedAgentId)) {
    return input.selectedAgentId;
  }
  if (input.context?.defaultAgentId && validIds.has(input.context.defaultAgentId)) {
    return input.context.defaultAgentId;
  }
  if (input.context) {
    const remembered = input.lastAgentByPage[pageMemoryKey(input.companyId, input.context.pageUrl)];
    if (remembered && validIds.has(remembered)) {
      return remembered;
    }
  }
  for (const recentId of input.recentAgentIds) {
    if (validIds.has(recentId)) {
      return recentId;
    }
  }
  return activeAgents[0]?.id ?? null;
}

const ZERO_OFFSET: MinichatOffset = { x: 0, y: 0 };

export function MinichatProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [context, setContext] = useState<MinichatPageContext | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [offset, setOffset] = useState<MinichatOffset>(ZERO_OFFSET);
  const [lastAgentByPage, setLastAgentByPage] = useState<Record<string, string>>({});

  const lastAgentByPageRef = useRef(lastAgentByPage);
  lastAgentByPageRef.current = lastAgentByPage;
  const contextRef = useRef(context);
  contextRef.current = context;
  const openRef = useRef(open);
  openRef.current = open;
  const minimizedRef = useRef(minimized);
  minimizedRef.current = minimized;

  const openMinichat = useCallback(
    (nextContext: MinichatPageContext, nextCompanyId?: string | null) => {
      contextRef.current = nextContext;
      openRef.current = true;
      minimizedRef.current = false;
      setCompanyId(nextCompanyId ?? null);
      setContext(nextContext);
      setOpen(true);
      setMinimized(false);
      // Priority 1: page-specific default; Priority 2: last agent on this page; else let host resolve from recent chats.
      if (nextContext.defaultAgentId) {
        setSelectedAgentId(nextContext.defaultAgentId);
      } else {
        const remembered =
          lastAgentByPageRef.current[pageMemoryKey(nextCompanyId, nextContext.pageUrl)] ?? null;
        setSelectedAgentId(remembered);
      }
    },
    [],
  );

  const closeMinichat = useCallback(() => {
    openRef.current = false;
    minimizedRef.current = false;
    contextRef.current = null;
    setOpen(false);
    setMinimized(false);
    setCompanyId(null);
    setContext(null);
    setSelectedAgentId(null);
    setOffset(ZERO_OFFSET);
  }, []);

  const toggleMinichat = useCallback(
    (nextContext: MinichatPageContext, companyId?: string | null) => {
      if (
        openRef.current &&
        !minimizedRef.current &&
        contextRef.current?.pageUrl === nextContext.pageUrl
      ) {
        closeMinichat();
        return;
      }
      openMinichat(nextContext, companyId);
    },
    [closeMinichat, openMinichat],
  );

  const updateContext = useCallback((nextContext: MinichatPageContext) => {
    contextRef.current = nextContext;
    setContext(nextContext);
  }, []);

  const selectAgent = useCallback((agentId: string, companyId?: string | null) => {
    setSelectedAgentId(agentId);
    const activeContext = contextRef.current;
    if (activeContext) {
      const key = pageMemoryKey(companyId, activeContext.pageUrl);
      lastAgentByPageRef.current = { ...lastAgentByPageRef.current, [key]: agentId };
      setLastAgentByPage((prev) =>
        prev[key] === agentId ? prev : { ...prev, [key]: agentId },
      );
    }
  }, []);

  const resetOffset = useCallback(() => {
    setOffset(ZERO_OFFSET);
  }, []);

  const value = useMemo<MinichatContextValue>(
    () => ({
      open,
      minimized,
      companyId,
      context,
      selectedAgentId,
      offset,
      lastAgentByPage,
      openMinichat,
      toggleMinichat,
      updateContext,
      selectAgent,
      setMinimized,
      setOffset,
      resetOffset,
      closeMinichat,
    }),
    [
      open,
      minimized,
      companyId,
      context,
      selectedAgentId,
      offset,
      lastAgentByPage,
      openMinichat,
      toggleMinichat,
      updateContext,
      selectAgent,
      resetOffset,
      closeMinichat,
    ],
  );

  return <MinichatContext.Provider value={value}>{children}</MinichatContext.Provider>;
}

export function useOptionalMinichat(): MinichatContextValue | null {
  return useContext(MinichatContext);
}

export function useMinichat(): MinichatContextValue {
  const ctx = useContext(MinichatContext);
  if (!ctx) {
    throw new Error("useMinichat must be used within a MinichatProvider");
  }
  return ctx;
}
