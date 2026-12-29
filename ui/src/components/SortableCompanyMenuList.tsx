import { useCallback, type ReactNode } from "react";
import { GripVertical } from "lucide-react";
import {
  DndContext,
  MouseSensor,
  TouchSensor,
  closestCenter,
  type DragEndEvent,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Company } from "@paperclipai/shared";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { TruncatedText } from "./TruncatedText";

function SortableCompanyItem({
  company,
  isSelected,
  rowClassName,
  renderIcon,
}: {
  company: Company;
  isSelected: boolean;
  rowClassName: string;
  renderIcon: (company: Company) => ReactNode;
}) {
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: company.id });

  return (
    <DropdownMenuItem
      ref={setNodeRef}
      data-selected={isSelected || undefined}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 10 : undefined,
      }}
      onSelect={(event) => {
        event.preventDefault();
      }}
      className={cn(
        rowClassName,
        "cursor-grab",
        isDragging && "opacity-80",
      )}
    >
      {renderIcon(company)}
      <span className="min-w-0 flex-1">
        <TruncatedText className="block truncate font-medium leading-(--organization-popover-name-line-height)">
          {company.name}
        </TruncatedText>
      </span>
      <button
        type="button"
        ref={setActivatorNodeRef}
        aria-label={`Reorder ${company.name}`}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-(length:--rad-2) focus-visible:ring-ring"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="size-4" aria-hidden="true" />
      </button>
    </DropdownMenuItem>
  );
}

export function SortableCompanyMenuList({
  orderedCompanies,
  selectedCompanyId,
  rowClassName,
  renderIcon,
  onPersistOrder,
}: {
  orderedCompanies: Company[];
  selectedCompanyId: string | null | undefined;
  rowClassName: string;
  renderIcon: (company: Company) => ReactNode;
  onPersistOrder: (orderedIds: string[]) => void;
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 180, tolerance: 6 },
    }),
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const ids = orderedCompanies.map((company) => company.id);
      const oldIndex = ids.indexOf(active.id as string);
      const newIndex = ids.indexOf(over.id as string);
      if (oldIndex === -1 || newIndex === -1) return;

      onPersistOrder(arrayMove(ids, oldIndex, newIndex));
    },
    [orderedCompanies, onPersistOrder],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={handleDragEnd}
    >
      <SortableContext
        items={orderedCompanies.map((company) => company.id)}
        strategy={verticalListSortingStrategy}
      >
        {orderedCompanies.map((company) => (
          <SortableCompanyItem
            key={company.id}
            company={company}
            isSelected={company.id === selectedCompanyId}
            rowClassName={rowClassName}
            renderIcon={renderIcon}
          />
        ))}
      </SortableContext>
    </DndContext>
  );
}
