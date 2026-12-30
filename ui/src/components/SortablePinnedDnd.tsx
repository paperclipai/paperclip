import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, PinOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTouchLongPress } from "@/hooks/useTouchLongPress";
import { RecentTaskNavItem } from "./RecentTaskNavItem";
import { SidebarNavItem } from "./SidebarNavItem";
import { SidebarShortcutHint, useSidebarShortcutNumber } from "./SidebarNumberShortcuts";

export type PinnedNavigationQuickAction = {
  ariaLabel: string;
  title: string;
  icon: ReactNode;
  onClick: () => void;
};

export type PinnedNavigationItem = {
  key: string;
  label: string;
  to: string;
  icon: ReactNode;
  end?: boolean;
  active?: boolean;
  task?: { id: string; identifier: string | null; isUnreadForMe?: boolean };
  quickAction?: PinnedNavigationQuickAction;
  /** One of Paperclip's own pages, such as Routines, rather than the person's content. */
  builtIn?: boolean;
};

export type SortablePinnedRowProps = Omit<ComponentPropsWithoutRef<"div">, "id" | "children"> & {
  id: string;
  label: string;
  disabled?: boolean;
  handleClassName: string;
  handleIconClassName: string;
  children: ReactNode | ((handle: ReactNode) => ReactNode);
};

export function SortablePinnedDndRow({
  id,
  label,
  disabled = false,
  className,
  handleClassName,
  handleIconClassName,
  children,
  ...props
}: SortablePinnedRowProps) {
  const sortable = useSortable({ id, disabled, transition: null });
  const handle = !disabled && (
    <button
      ref={sortable.setActivatorNodeRef}
      type="button"
      data-sortable-handle-id={id}
      {...sortable.attributes}
      {...sortable.listeners}
      aria-label={`Reorder pinned ${label}`}
      title={`Drag to reorder ${label}`}
      className={cn(
        "absolute top-1/2 flex -translate-y-1/2 touch-none cursor-grab items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity active:cursor-grabbing hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        handleClassName,
      )}
    >
      <GripVertical aria-hidden className={handleIconClassName} />
    </button>
  );
  return (
    <div
      {...props}
      ref={sortable.setNodeRef}
      style={{ transform: CSS.Transform.toString(sortable.transform) }}
      className={cn(
        className,
        !disabled && "select-none",
        !sortable.isDragging && "motion-safe:transition-transform",
        sortable.isDragging && "z-10 opacity-80",
      )}
      onDragStart={disabled ? undefined : (event) => event.preventDefault()}
    >
      {typeof children === "function" ? children(handle) : <>{children}{handle}</>}
    </div>
  );
}

export function SortablePinnedDndList({
  keys,
  onReorder,
  children,
}: {
  keys: string[];
  onReorder?: (keys: string[]) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  function move({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const from = keys.indexOf(String(active.id));
    const to = keys.indexOf(String(over.id));
    if (from >= 0 && to >= 0) onReorder?.(arrayMove(keys, from, to));
  }
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={move}>
      <SortableContext items={keys} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

function PinnedItem({
  item,
  onUnpin,
  editMode = false,
  touchMode = false,
  onEnterEditMode,
}: {
  item: PinnedNavigationItem;
  onUnpin: (key: string) => void;
  editMode?: boolean;
  touchMode?: boolean;
  onEnterEditMode?: () => void;
}) {
  const rowClassName = "design-sidebar-item design-sidebar-pinned-item";
  const shortcutNumber = useSidebarShortcutNumber(item.key);
  const link = {
    to: item.to,
    label: item.label,
    iconNode: item.icon,
    className: rowClassName,
    shortcutNumber,
    trailing: <SidebarShortcutHint number={shortcutNumber} />,
    end: item.end,
    active: item.active,
  };
  const disableDrag = touchMode && !editMode;
  const longPress = useTouchLongPress({
    enabled: Boolean(touchMode && !editMode && onEnterEditMode),
    onLongPress: () => onEnterEditMode?.(),
  });
  return <SortablePinnedDndRow
    id={item.key}
    label={item.label}
    disabled={disableDrag}
    className="relative"
    handleClassName={cn("right-3 size-7", touchMode && editMode && "opacity-100 pointer-events-auto")}
    handleIconClassName="size-3.5"
  >
    {handle => <div
      className={cn("design-sidebar-pinned-row relative", touchMode && !editMode && "touch-no-callout")}
      data-has-quick-action={item.quickAction ? "true" : undefined}
      onPointerDown={longPress.onPointerDown}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onContextMenu={longPress.onContextMenu}
      onClickCapture={(event) => {
        if (longPress.consumeLongPressClick()) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {item.task ? <RecentTaskNavItem {...link} task={item.task} /> : <SidebarNavItem {...link} />}
      {item.quickAction && <button
        type="button"
        data-sidebar-quick-action="true"
        aria-label={item.quickAction.ariaLabel}
        title={item.quickAction.title}
        onPointerDown={event => event.stopPropagation()}
        onMouseDown={event => event.stopPropagation()}
        onClick={item.quickAction.onClick}
        className={cn(
          "absolute top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          touchMode && !editMode
            ? "right-3 opacity-100 pointer-events-auto"
            : touchMode && editMode
              ? "right-17 opacity-100 pointer-events-auto"
              : "right-17 opacity-0 pointer-coarse:opacity-100",
        )}
      >{item.quickAction.icon}</button>}
      <button
        type="button"
        aria-label={`Unpin ${item.label}`}
        title={`Unpin ${item.label}`}
        tabIndex={touchMode && !editMode ? -1 : undefined}
        onPointerDown={event => event.stopPropagation()}
        onMouseDown={event => event.stopPropagation()}
        onClick={() => onUnpin(item.key)}
        className={cn(
          "absolute right-10 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          touchMode
            ? editMode
              ? "opacity-100 pointer-events-auto"
              : "opacity-0 pointer-events-none"
            : "opacity-0",
        )}
      ><PinOff className="size-3.5" /></button>
      {handle}
    </div>}
  </SortablePinnedDndRow>;
}

/** Mounted inside the already-lazy CoordinatorSidebar so rows never remount on hover/focus. */
export function PinnedNavigationList({
  items,
  onReorder,
  onUnpin,
  editMode = false,
  touchMode = false,
  onEnterEditMode,
}: {
  items: PinnedNavigationItem[];
  onReorder: (keys: string[]) => void;
  onUnpin: (key: string) => void;
  editMode?: boolean;
  touchMode?: boolean;
  onEnterEditMode?: () => void;
}) {
  return <SortablePinnedDndList keys={items.map(item => item.key)} onReorder={onReorder}>
    {items.map(item => <PinnedItem
      key={item.key}
      item={item}
      onUnpin={onUnpin}
      editMode={editMode}
      touchMode={touchMode}
      onEnterEditMode={onEnterEditMode}
    />)}
  </SortablePinnedDndList>;
}
