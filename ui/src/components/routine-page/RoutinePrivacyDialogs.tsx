import type { ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ResourceShareDialog } from "@/components/teams/ResourceAccessAudiencePicker";
import type {
  ResourceAccessCandidate,
  ResourceAccessEntity,
  ResourceAccessValue,
  ResourceEntityType,
} from "@/components/teams/types";

export function MakeRoutinePublicAlertDialog({
  open,
  onOpenChange,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Make this routine public?</AlertDialogTitle>
          <AlertDialogDescription>
            Everyone in the company will be able to see this routine, its instructions, and future
            runs. Existing private tasks created by this routine keep their privacy.{" "}
            <span className="font-semibold text-foreground">
              Content already seen by others cannot be taken back.
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep private</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {pending ? "Making public…" : "Make public"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function RoutineShareDialog({
  open,
  onOpenChange,
  routineTitle,
  visibility,
  entities,
  candidates,
  canManage,
  disabled = false,
  error,
  onAddEntity,
  onRemoveEntity,
  onRequestMakePublic,
  onMakePrivate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  routineTitle: string;
  visibility: "open" | "private";
  entities: ResourceAccessEntity[];
  candidates: ResourceAccessCandidate[];
  canManage: boolean;
  disabled?: boolean;
  error?: ReactNode;
  onAddEntity: (entity: { entityType: ResourceEntityType; entityId: string }) => void;
  onRemoveEntity: (entity: ResourceAccessEntity) => void;
  onRequestMakePublic: () => void;
  onMakePrivate: () => void;
}) {
  const currentValue: ResourceAccessValue = {
    visibility: visibility === "private" ? "private" : "company_open",
    entities,
  };

  const handleChange = (next: ResourceAccessValue) => {
    if (next.visibility !== currentValue.visibility) {
      if (next.visibility === "company_open") {
        onRequestMakePublic();
      } else {
        onMakePrivate();
      }
      return;
    }

    const prevIds = new Set(entities.map((entity) => entity.id));
    const nextIds = new Set(next.entities.map((entity) => entity.id));

    for (const entity of next.entities) {
      if (!prevIds.has(entity.id)) {
        onAddEntity({ entityType: entity.entityType, entityId: entity.entityId });
        return;
      }
    }

    for (const entity of entities) {
      if (!nextIds.has(entity.id)) {
        onRemoveEntity(entity);
        return;
      }
    }
  };

  return (
    <ResourceShareDialog
      open={open}
      onOpenChange={onOpenChange}
      resourceName={routineTitle}
      headerContent={error}
      candidates={candidates}
      value={currentValue}
      onChange={handleChange}
      showAccessLevels={false}
      canManage={canManage}
      disabled={disabled}
    />
  );
}
