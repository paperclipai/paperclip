import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { GripVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SortablePinnedRowProps } from "./SortablePinnedDnd";

type SortablePinnedDndModule = typeof import("./SortablePinnedDnd");

let cachedDndModule: SortablePinnedDndModule | null = null;
let loadingDndModule: Promise<SortablePinnedDndModule> | null = null;

function loadSortablePinnedDnd(): Promise<SortablePinnedDndModule> {
  if (cachedDndModule) return Promise.resolve(cachedDndModule);
  if (!loadingDndModule) {
    loadingDndModule = import("./SortablePinnedDnd").then((mod) => {
      cachedDndModule = mod;
      return mod;
    });
  }
  return loadingDndModule;
}

export function resetSortablePinnedDndForTests() {
  cachedDndModule = null;
  loadingDndModule = null;
}

interface SortablePinnedContextValue {
  dndModule: SortablePinnedDndModule | null;
  activateFromHandle: (handleId: string, preserveFocus: boolean) => void;
}

const SortablePinnedContext = createContext<SortablePinnedContextValue>({
  dndModule: null,
  activateFromHandle: () => {},
});

/** Keep this row mounted when a pin is toggled so its controls retain focus. */
export function SortablePinnedRow({ id, label, disabled = false, className, handleClassName, handleIconClassName, children, ...props }: Omit<ComponentPropsWithoutRef<"div">, "id" | "children"> & {
  id: string; label: string; disabled?: boolean; handleClassName: string; handleIconClassName: string;
  children: ReactNode | ((handle: ReactNode) => ReactNode);
}) {
  const { dndModule, activateFromHandle } = useContext(SortablePinnedContext);
  if (dndModule) {
    const DndRow = dndModule.SortablePinnedDndRow;
    const rowProps: SortablePinnedRowProps = {
      id,
      label,
      disabled,
      className,
      handleClassName,
      handleIconClassName,
      children,
      ...props,
    };
    return <DndRow {...rowProps} />;
  }
  const handle = !disabled && <button
    type="button"
    data-sortable-handle-id={id}
    aria-label={`Reorder pinned ${label}`}
    title={`Drag to reorder ${label}`}
    onPointerEnter={() => activateFromHandle(id, false)}
    onPointerDown={() => activateFromHandle(id, false)}
    onFocus={() => activateFromHandle(id, true)}
    className={cn("absolute top-1/2 flex -translate-y-1/2 touch-none cursor-grab items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity active:cursor-grabbing hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:opacity-100", handleClassName)}>
    <GripVertical aria-hidden className={handleIconClassName} />
  </button>;
  return <div {...props}
    className={cn(className, !disabled && "select-none", "motion-safe:transition-transform")}
    onDragStart={disabled ? undefined : event => event.preventDefault()}>
    {typeof children === "function" ? children(handle) : <>{children}{handle}</>}
  </div>;
}

export function SortablePinnedList({ keys, onReorder, children }: {
  keys: string[]; onReorder?: (keys: string[]) => void; children: ReactNode;
}) {
  const [dndModule, setDndModule] = useState<SortablePinnedDndModule | null>(() => cachedDndModule);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusHandleIdRef = useRef<string | null>(null);

  const activateFromHandle = useCallback((handleId: string, preserveFocus: boolean) => {
    if (dndModule || !onReorder || keys.length <= 1) return;
    if (preserveFocus) {
      pendingFocusHandleIdRef.current = handleId;
    }
    void loadSortablePinnedDnd().then((mod) => setDndModule(mod));
  }, [dndModule, keys.length, onReorder]);

  useLayoutEffect(() => {
    if (!dndModule) return;
    const handleId = pendingFocusHandleIdRef.current;
    pendingFocusHandleIdRef.current = null;
    if (!handleId) return;
    const container = listRef.current;
    if (!container) return;
    const target = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-sortable-handle-id]"))
      .find((el) => el.dataset.sortableHandleId === handleId);
    target?.focus();
  }, [dndModule]);

  const contextValue = { dndModule, activateFromHandle };

  return (
    <div ref={listRef} className="contents">
      <SortablePinnedContext.Provider value={contextValue}>
        {dndModule ? (
          <dndModule.SortablePinnedDndList keys={keys} onReorder={onReorder}>
            {children}
          </dndModule.SortablePinnedDndList>
        ) : (
          children
        )}
      </SortablePinnedContext.Provider>
    </div>
  );
}
