import { ChevronDown, Eye, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export type DocumentTabMode = "viewing" | "editing";

export interface DocumentModePickerProps {
  mode: DocumentTabMode;
  onModeChange: (mode: DocumentTabMode) => void;
  canEdit: boolean;
  editDisabledReason?: string | null;
  disabled?: boolean;
  onPreloadEditor?: () => void;
}

export function DocumentModePicker({
  mode,
  onModeChange,
  canEdit,
  editDisabledReason,
  disabled = false,
  onPreloadEditor,
}: DocumentModePickerProps) {
  const isEditing = mode === "editing";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid="document-mode-trigger"
          data-mode={mode}
          aria-label={`Document mode: ${isEditing ? "Editing" : "Viewing"}`}
          onMouseEnter={() => {
            if (canEdit) onPreloadEditor?.();
          }}
          onFocus={() => {
            if (canEdit) onPreloadEditor?.();
          }}
          className={cn(
            "h-6 gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground",
            isEditing && "bg-selected text-foreground",
          )}
        >
          {isEditing ? (
            <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden />
          ) : (
            <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden />
          )}
          <span>{isEditing ? "Editing" : "Viewing"}</span>
          <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(value) => {
            if (value === "editing" || value === "viewing") {
              onModeChange(value);
            }
          }}
        >
          <DropdownMenuRadioItem
            value="editing"
            disabled={!canEdit}
            trailingCheck
            data-testid="document-mode-option-editing"
            className="items-start py-2"
          >
            <Pencil className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <div className="flex min-w-0 flex-col">
              <span className="font-medium leading-tight">Editing</span>
              <span className="mt-0.5 text-xs leading-snug text-muted-foreground">
                {canEdit
                  ? "Change the text directly"
                  : (editDisabledReason ?? "Editing unavailable")}
              </span>
            </div>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem
            value="viewing"
            trailingCheck
            data-testid="document-mode-option-viewing"
            className="items-start py-2"
          >
            <Eye className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <div className="flex min-w-0 flex-col">
              <span className="font-medium leading-tight">Viewing</span>
              <span className="mt-0.5 text-xs leading-snug text-muted-foreground">
                Read without editing
              </span>
            </div>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
