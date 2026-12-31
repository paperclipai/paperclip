import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { SidePanelContentMode } from "@/components/side-panel";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";

const STORAGE_KEY = DEVICE_STORAGE_KEYS.panelVisible;

export interface PanelVisibilityScope {
  /** Stable identifier for this scope (e.g. `agent-chat:<companyId>:<user>:<agentId>`). */
  key: string;
  /** Read persisted visibility for this scope, or null to fall back to the workspace default. */
  read: () => boolean | null;
  /** Persist visibility for this scope when the user explicitly opens or closes the panel. */
  write: (visible: boolean) => void;
}

interface PanelContextValue {
  panelContent: ReactNode | null;
  panelContentMode: SidePanelContentMode;
  panelVisible: boolean;
  panelShowsArtifact: boolean;
  setPanelShowsArtifact: (showsArtifact: boolean) => void;
  openPanel: (content: ReactNode, options?: { contentMode?: SidePanelContentMode }) => void;
  closePanel: () => void;
  setPanelVisible: (visible: boolean) => void;
  togglePanelVisible: () => void;
  /** Reset unscoped Coordinator workspace panel visibility on route change without touching scoped chat state. */
  resetCoordinatorPanel?: () => void;
  /** Bind a route/surface-owned visibility scope (such as an agent chat) that persists independently. */
  setPanelVisibilityScope?: (scope: PanelVisibilityScope | null) => void;
  /** Release the active visibility scope if it still matches `key`. */
  clearPanelVisibilityScope?: (key: string) => void;
  /**
   * One-shot maximize request (LOOA-2181): deep links with `viewer=full` ask
   * the resizable panel host to open maximized. The request stays pending
   * until the host consumes it (the panel may not be mounted yet when the
   * deep link routes), so consumers must clear it after acting.
   */
  panelMaximizeRequested: boolean;
  requestPanelMaximize: () => void;
  clearPanelMaximizeRequest: () => void;
}

const PanelContext = createContext<PanelContextValue | null>(null);

function readPreference(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === null ? true : raw === "true";
  } catch {
    return true;
  }
}

function writePreference(visible: boolean) {
  try {
    localStorage.setItem(STORAGE_KEY, String(visible));
  } catch {
    // Ignore storage failures.
  }
}

export function PanelProvider({ children }: { children: ReactNode }) {
  const [panelContent, setPanelContent] = useState<ReactNode | null>(null);
  const [panelContentMode, setPanelContentMode] = useState<SidePanelContentMode>("padded");
  const [panelShowsArtifact, setPanelShowsArtifact] = useState(false);
  const [classicPanelVisible, setPanelVisibleState] = useState(readPreference);
  const [coordinatorPanelVisible, setCoordinatorPanelVisible] = useState(false);
  const [visibilityScope, setVisibilityScopeState] = useState<PanelVisibilityScope | null>(null);
  const [scopedVisibility, setScopedVisibility] = useState<{ key: string; visible: boolean } | null>(null);
  const visibilityScopeRef = useRef<PanelVisibilityScope | null>(null);
  const { enabled: coordinatorWorkspaceEnabled, userId } = useCoordinatorWorkspaceEnabled();
  // The experiment has an on-demand panel. Its visibility never overwrites
  // the classic workspace preference, including when the experiment is off.
  const defaultPanelVisible = coordinatorWorkspaceEnabled ? coordinatorPanelVisible : classicPanelVisible;
  const panelVisible =
    visibilityScope !== null && scopedVisibility?.key === visibilityScope.key
      ? scopedVisibility.visible
      : defaultPanelVisible;
  const panelVisibleRef = useRef(panelVisible);
  panelVisibleRef.current = panelVisible;
  useLayoutEffect(() => setCoordinatorPanelVisible(false), [coordinatorWorkspaceEnabled, userId]);
  const [panelMaximizeRequested, setPanelMaximizeRequested] = useState(false);

  const requestPanelMaximize = useCallback(() => {
    setPanelMaximizeRequested(true);
  }, []);

  const clearPanelMaximizeRequest = useCallback(() => {
    setPanelMaximizeRequested(false);
  }, []);

  const openPanel = useCallback((content: ReactNode, options?: { contentMode?: SidePanelContentMode }) => {
    setPanelContent(content);
    setPanelContentMode(options?.contentMode ?? "padded");
  }, []);

  const closePanel = useCallback(() => {
    setPanelContent(null);
    setPanelContentMode("padded");
  }, []);

  const resetCoordinatorPanel = useCallback(() => {
    setCoordinatorPanelVisible(false);
  }, []);

  const setPanelVisibilityScope = useCallback((scope: PanelVisibilityScope | null) => {
    visibilityScopeRef.current = scope;
    setVisibilityScopeState(scope);
    if (!scope) {
      setScopedVisibility(null);
      return;
    }
    const saved = scope.read();
    setScopedVisibility(saved === null ? null : { key: scope.key, visible: saved });
  }, []);

  const clearPanelVisibilityScope = useCallback((key: string) => {
    if (visibilityScopeRef.current?.key !== key) return;
    visibilityScopeRef.current = null;
    setVisibilityScopeState(null);
    setScopedVisibility(null);
  }, []);

  const setPanelVisible = useCallback((visible: boolean) => {
    const scope = visibilityScopeRef.current;
    if (scope) {
      scope.write(visible);
      setScopedVisibility({ key: scope.key, visible });
      return;
    }
    if (coordinatorWorkspaceEnabled) setCoordinatorPanelVisible(visible);
    else { setPanelVisibleState(visible); writePreference(visible); }
  }, [coordinatorWorkspaceEnabled]);

  const togglePanelVisible = useCallback(() => {
    const scope = visibilityScopeRef.current;
    if (scope) {
      const next = !panelVisibleRef.current;
      scope.write(next);
      setScopedVisibility({ key: scope.key, visible: next });
      return;
    }
    if (coordinatorWorkspaceEnabled) {
      setCoordinatorPanelVisible(previous => !previous);
      return;
    }
    setPanelVisibleState((prev) => {
      const next = !prev;
      writePreference(next);
      return next;
    });
  }, [coordinatorWorkspaceEnabled]);

  return (
    <PanelContext.Provider
      value={{
        panelContent,
        panelContentMode,
        panelVisible,
        panelShowsArtifact,
        setPanelShowsArtifact,
        openPanel,
        closePanel,
        setPanelVisible,
        togglePanelVisible,
        resetCoordinatorPanel,
        setPanelVisibilityScope,
        clearPanelVisibilityScope,
        panelMaximizeRequested,
        requestPanelMaximize,
        clearPanelMaximizeRequest,
      }}
    >
      {children}
    </PanelContext.Provider>
  );
}

export function usePanel() {
  const ctx = useContext(PanelContext);
  if (!ctx) {
    throw new Error("usePanel must be used within PanelProvider");
  }
  return ctx;
}
