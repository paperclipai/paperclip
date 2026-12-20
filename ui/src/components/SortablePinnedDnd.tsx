import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical } from "lucide-react";
import { cn } from "@/lib/utils";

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
      {...sortable.attributes}
      {...sortable.listeners}
      aria-label={`Reorder pinned ${label}`}
      title={`Drag to reorder ${label}`}
      className={cn(
        "absolute top-1/2 flex -translate-y-1/2 touch-none cursor-grab items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity active:cursor-grabbing hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:opacity-100",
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
