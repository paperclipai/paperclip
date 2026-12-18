import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { SidePanelContentMode } from "@/components/side-panel";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";

const STORAGE_KEY = DEVICE_STORAGE_KEYS.panelVisible;
const COORDINATOR_TASK_STORAGE_KEY = DEVICE_STORAGE_KEYS.coordinatorTaskPanelVisible;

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
  restoreCoordinatorPanel: (onTaskDetail: boolean) => void;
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

function readPreference(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "true";
  } catch {
    return fallback;
  }
}

function writePreference(key: string, visible: boolean) {
  try {
    localStorage.setItem(key, String(visible));
  } catch {
    // Ignore storage failures.
  }
}

export function PanelProvider({ children }: { children: ReactNode }) {
  const [panelContent, setPanelContent] = useState<ReactNode | null>(null);
  const [panelContentMode, setPanelContentMode] = useState<SidePanelContentMode>("padded");
  const [panelShowsArtifact, setPanelShowsArtifact] = useState(false);
  const [classicPanelVisible, setPanelVisibleState] = useState(() => readPreference(STORAGE_KEY, true));
  const [coordinatorPanelVisible, setCoordinatorPanelVisible] = useState(false);
  const { enabled: coordinatorWorkspaceEnabled, userId } = useCoordinatorWorkspaceEnabled();
  // The experiment has an on-demand panel. Its visibility never overwrites
  // the classic workspace preference, including when the experiment is off.
  const panelVisible = coordinatorWorkspaceEnabled ? coordinatorPanelVisible : classicPanelVisible;
  // Layout's route effect runs before this one, so re-read the saved choice here instead of closing.
  const coordinatorOnTaskDetailRef = useRef(false);
  useLayoutEffect(() => {
    setCoordinatorPanelVisible(coordinatorOnTaskDetailRef.current && readPreference(COORDINATOR_TASK_STORAGE_KEY, false));
  }, [coordinatorWorkspaceEnabled, userId]);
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

  const setPanelVisible = useCallback((visible: boolean) => {
    if (coordinatorWorkspaceEnabled) { setCoordinatorPanelVisible(visible); writePreference(COORDINATOR_TASK_STORAGE_KEY, visible); }
    else { setPanelVisibleState(visible); writePreference(STORAGE_KEY, visible); }
  }, [coordinatorWorkspaceEnabled]);

  const togglePanelVisible = useCallback(() => {
    if (coordinatorWorkspaceEnabled) {
      setCoordinatorPanelVisible((previous) => {
        const next = !previous;
        writePreference(COORDINATOR_TASK_STORAGE_KEY, next);
        return next;
      });
      return;
    }
    setPanelVisibleState((prev) => {
      const next = !prev;
      writePreference(STORAGE_KEY, next);
      return next;
    });
  }, [coordinatorWorkspaceEnabled]);

  const restoreCoordinatorPanel = useCallback((onTaskDetail: boolean) => {
    coordinatorOnTaskDetailRef.current = onTaskDetail;
    setCoordinatorPanelVisible(onTaskDetail && readPreference(COORDINATOR_TASK_STORAGE_KEY, false));
  }, []);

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
        restoreCoordinatorPanel,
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
