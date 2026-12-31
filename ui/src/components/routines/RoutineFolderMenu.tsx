import { MoreHorizontal } from "lucide-react";
import type { FolderListItem } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** Folder actions beside its heading in the routines list. */
export function RoutineFolderMenu({
  folder,
  onCreateRoutine,
  onEdit,
  onDelete,
}: {
  folder: FolderListItem;
  onCreateRoutine: (folder: FolderListItem) => void;
  onEdit: (folder: FolderListItem) => void;
  onDelete: (folder: FolderListItem) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          aria-label={`Folder actions for ${folder.name}`}
        >
          <MoreHorizontal aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => onCreateRoutine(folder)}>New routine here</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onEdit(folder)}>Edit folder</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={() => onDelete(folder)}>
          Delete folder
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
