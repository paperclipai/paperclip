import { lazy, Suspense, useCallback, useMemo } from "react";
import { cn } from "@/lib/utils";
import type {
  EmbeddedTaskPanelHost,
  EmbeddedTaskSubPanelContext,
  RightTaskSubView,
} from "./right-task-types";

const LazyTaskDetailSurface = lazy(() =>
  import("@/pages/IssueDetail").then((module) => ({ default: module.TaskDetailSurface })),
);

export interface EmbeddedTaskSlotProps {
  taskRef: string;
  targetHash?: string | null;
  targetHashKey?: number;
  documentHashHandled?: boolean;
  attachmentHashHandled?: boolean;
  active: boolean;
  activePluginPanelId: string | null;
  onOpenPanelView: (ownerTaskRef: string, view: RightTaskSubView) => void;
  onDocumentHashHandled: (ownerTaskRef: string, hashKey: number) => void;
  onAttachmentHashHandled: (ownerTaskRef: string, hashKey: number) => void;
  onClosePluginPanel: (ownerTaskRef: string, panelId: string) => void;
  onTaskHidden: (taskRef: string) => void;
  onSubPanelContextChange: (taskRef: string, context: EmbeddedTaskSubPanelContext | null) => void;
  opensTasksOnClick: boolean;
}

export function EmbeddedTaskSlot({
  taskRef,
  targetHash,
  targetHashKey,
  documentHashHandled = false,
  attachmentHashHandled = false,
  active,
  activePluginPanelId,
  onOpenPanelView,
  onDocumentHashHandled,
  onAttachmentHashHandled,
  onClosePluginPanel,
  onTaskHidden,
  onSubPanelContextChange,
  opensTasksOnClick,
}: EmbeddedTaskSlotProps) {
  const handleOpen = useCallback(
    (view: RightTaskSubView) => onOpenPanelView(taskRef, view),
    [onOpenPanelView, taskRef],
  );
  const handleDocumentHashHandled = useCallback(
    (hashKey: number) => onDocumentHashHandled(taskRef, hashKey),
    [onDocumentHashHandled, taskRef],
  );
  const handleAttachmentHashHandled = useCallback(
    (hashKey: number) => onAttachmentHashHandled(taskRef, hashKey),
    [onAttachmentHashHandled, taskRef],
  );
  const handleClosePlugin = useCallback(
    (panelId: string) => onClosePluginPanel(taskRef, panelId),
    [onClosePluginPanel, taskRef],
  );
  const handleTaskHidden = useCallback(
    () => onTaskHidden(taskRef),
    [onTaskHidden, taskRef],
  );
  const handleContext = useCallback(
    (ctx: EmbeddedTaskSubPanelContext | null) => onSubPanelContextChange(taskRef, ctx),
    [onSubPanelContextChange, taskRef],
  );
  const embeddedPanel = useMemo<EmbeddedTaskPanelHost>(
    () => ({
      taskRef,
      targetHash: targetHash ?? null,
      targetHashKey: targetHashKey ?? 0,
      documentHashHandled,
      onDocumentHashHandled: handleDocumentHashHandled,
      attachmentHashHandled,
      onAttachmentHashHandled: handleAttachmentHashHandled,
      onOpenPanelView: handleOpen,
      onSubPanelContextChange: handleContext,
      activePluginPanelId,
      onClosePluginPanel: handleClosePlugin,
      onTaskHidden: handleTaskHidden,
      opensTasksOnClick,
    }),
    [
      taskRef,
      targetHash,
      targetHashKey,
      documentHashHandled,
      handleDocumentHashHandled,
      attachmentHashHandled,
      handleAttachmentHashHandled,
      handleOpen,
      handleContext,
      activePluginPanelId,
      handleClosePlugin,
      handleTaskHidden,
      opensTasksOnClick,
    ],
  );

  return (
    <div
      data-right-task-surface={taskRef}
      hidden={!active}
      aria-hidden={!active || undefined}
      inert={!active}
      className={cn(
        "flex h-full min-h-0 flex-col px-4 pb-4 pt-0 md:px-6 md:pb-6",
        !active && "hidden",
      )}
    >
      <Suspense fallback={<p role="status" className="py-6 text-sm text-muted-foreground">Loading task…</p>}>
        <LazyTaskDetailSurface embeddedPanel={embeddedPanel} />
      </Suspense>
    </div>
  );
}
