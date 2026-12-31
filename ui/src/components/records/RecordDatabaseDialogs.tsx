import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Kanban, Plus, Table2 } from "lucide-react";
import {
  findRecordDatabasePathCollision,
  normalizeRecordDatabasePath,
  normalizeRecordDatabasePrefix,
  RECORD_DATABASE_MAX_PATH_SEGMENTS,
  type CreateRecordViewDto,
  type RecordColumn,
  type RecordDatabase,
  type RecordDatabaseFolderNode,
  type RecordView,
  type RecordViewLayout,
  type UpdateRecordDatabaseDto,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { RecordDialogFooter } from "./RecordPrimitives";
import { slugifyPathSegment, splitDatabaseFolderAndLeaf } from "./record-utils";

interface RenameFolderDialogProps {
  folderPrefix: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending?: boolean;
  error?: string | null;
  onSubmit: (fromPrefix: string, toPrefix: string) => void;
}

export function RenameFolderDialog({
  folderPrefix,
  open,
  onOpenChange,
  pending = false,
  error = null,
  onSubmit,
}: RenameFolderDialogProps) {
  const [toPrefix, setToPrefix] = useState(folderPrefix ?? "");

  useEffect(() => {
    if (open && folderPrefix) {
      setToPrefix(folderPrefix);
    }
  }, [folderPrefix, open]);

  const validation = useMemo(() => {
    if (!folderPrefix) return { validPrefix: null as string | null, message: null };
    const trimmed = toPrefix.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
    if (!trimmed) return { validPrefix: null, message: "Enter a folder name." };
    try {
      const normalized = normalizeRecordDatabasePrefix(trimmed, {
        maxSegments: RECORD_DATABASE_MAX_PATH_SEGMENTS - 1,
      });
      if (normalized.path === folderPrefix.toLowerCase()) {
        return { validPrefix: null, message: null };
      }
      return { validPrefix: normalized.path, message: null };
    } catch (err) {
      return {
        validPrefix: null,
        message: err instanceof Error ? err.message : "Invalid folder name",
      };
    }
  }, [folderPrefix, toPrefix]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!folderPrefix || !validation.validPrefix) return;
    onSubmit(folderPrefix, validation.validPrefix);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className={cn("sm:max-w-sm", ANALYTICS_WORK_CONTENT_CLASS)}>
        <DialogHeader>
          <DialogTitle>Rename folder</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="rename-record-folder-input">Folder</Label>
            <Input
              id="rename-record-folder-input"
              value={toPrefix}
              onChange={(e) => setToPrefix(e.target.value)}
              placeholder="growth"
              autoFocus
            />
            {validation.message ? (
              <p className="text-xs text-destructive">{validation.message}</p>
            ) : null}
          </div>

          {error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <RecordDialogFooter
            onCancel={() => onOpenChange(false)}
            submitLabel="Save"
            pendingLabel="Saving…"
            pending={pending}
            disabled={!validation.validPrefix}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface EditDatabaseDialogProps {
  database: RecordDatabase | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existingPaths: readonly string[];
  flatFolders: readonly RecordDatabaseFolderNode[];
  pending?: boolean;
  error?: string | null;
  onSubmit: (database: RecordDatabase, dto: UpdateRecordDatabaseDto) => void;
}

export function EditDatabaseDialog({
  database,
  open,
  onOpenChange,
  existingPaths,
  flatFolders,
  pending = false,
  error = null,
  onSubmit,
}: EditDatabaseDialogProps) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");

  useEffect(() => {
    if (!open || !database) return;
    const parts = splitDatabaseFolderAndLeaf(database.path);
    setName(database.name);
    setFolder(parts.folder);
    setDescription(database.description ?? "");
    setInstructions(database.instructions ?? "");
  }, [database, open]);

  const normalizedFolder = folder.trim().toLowerCase().replace(/^\/+|\/+$/g, "");

  const candidatePath = useMemo(() => {
    if (!database) return "";
    const parts = splitDatabaseFolderAndLeaf(database.path);
    const cleanLeaf = parts.leaf || slugifyPathSegment(name);
    if (!cleanLeaf) return "";
    return normalizedFolder ? `${normalizedFolder}/${cleanLeaf}` : cleanLeaf;
  }, [database, name, normalizedFolder]);

  const pathValidation = useMemo(() => {
    if (!database) return { validPath: null as string | null, message: null };
    if (!candidatePath) {
      return { validPath: null, message: "Enter a valid folder name." };
    }
    try {
      const normalized = normalizeRecordDatabasePath(candidatePath, {
        allowSubtreePrefix: false,
        maxSegments: RECORD_DATABASE_MAX_PATH_SEGMENTS,
      });
      const collision = findRecordDatabasePathCollision(existingPaths, normalized.path, {
        ignorePath: database.path,
      });
      if (collision) {
        return {
          validPath: null,
          message: `Conflicts with existing database "${collision}".`,
        };
      }
      return { validPath: normalized.path, message: null };
    } catch (err) {
      return {
        validPath: null,
        message: err instanceof Error ? err.message : "Invalid folder name",
      };
    }
  }, [candidatePath, database, existingPaths]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!database || !pathValidation.validPath || !name.trim()) return;
    onSubmit(database, {
      name: name.trim(),
      path: pathValidation.validPath,
      description: description.trim() ? description.trim() : null,
      instructions: instructions.trim() ? instructions.trim() : null,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className={cn("sm:max-w-md", ANALYTICS_WORK_CONTENT_CLASS)}>
        <DialogHeader>
          <DialogTitle>Edit database</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="edit-record-db-name">Name</Label>
            <Input
              id="edit-record-db-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-record-db-folder">Folder</Label>
            <Input
              id="edit-record-db-folder"
              list="edit-record-db-folders"
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder="Optional (e.g. aeo)"
            />
            <datalist id="edit-record-db-folders">
              {flatFolders.map((item) => (
                <option key={item.path} value={item.path} />
              ))}
            </datalist>
            {flatFolders.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {normalizedFolder ? (
                  <button
                    type="button"
                    onClick={() => setFolder("")}
                    className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    None
                  </button>
                ) : null}
                {flatFolders.slice(0, 6).map((item) => {
                  const isSelected = normalizedFolder === item.path.toLowerCase();
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => setFolder(isSelected ? "" : item.path)}
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-xs transition-colors",
                        isSelected
                          ? "border-primary bg-accent text-foreground font-medium"
                          : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      {item.path}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {pathValidation.message ? (
              <p className="text-xs text-destructive">{pathValidation.message}</p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-record-db-description">Description</Label>
            <Input
              id="edit-record-db-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional summary"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-record-db-instructions">Agent instructions</Label>
            <Textarea
              id="edit-record-db-instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              rows={3}
              placeholder="Optional guidance for agents"
            />
          </div>

          {error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <RecordDialogFooter
            onCancel={() => onOpenChange(false)}
            submitLabel="Save"
            pendingLabel="Saving…"
            pending={pending}
            disabled={!pathValidation.validPath || !name.trim()}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface AddViewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groupableColumns: readonly RecordColumn[];
  pending?: boolean;
  error?: string | null;
  onSubmit: (dto: CreateRecordViewDto) => void;
}

export function AddViewDialog({
  open,
  onOpenChange,
  groupableColumns,
  pending = false,
  error = null,
  onSubmit,
}: AddViewDialogProps) {
  const [name, setName] = useState("");
  const [layout, setLayout] = useState<RecordViewLayout>("table");
  const [groupByColumnId, setGroupByColumnId] = useState<string>("");
  const [isDefault, setIsDefault] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setLayout("table");
    setGroupByColumnId(groupableColumns[0]?.id ?? "");
    setIsDefault(false);
  }, [groupableColumns, open]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    onSubmit({
      name: name.trim(),
      layout,
      ...(layout === "board" && groupByColumnId ? { groupByColumnId } : {}),
      isDefault,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className={cn("sm:max-w-sm", ANALYTICS_WORK_CONTENT_CLASS)}>
        <DialogHeader>
          <DialogTitle>New view</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="new-record-view-name">Name</Label>
            <Input
              id="new-record-view-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Active pipeline"
              required
              autoFocus
            />
          </div>

          <div className="space-y-1.5">
            <span className="block text-sm font-medium text-foreground">Layout</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setLayout("table")}
                className={cn(
                  "flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-xs font-medium transition-colors",
                  layout === "table"
                    ? "border-primary bg-accent/60 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <Table2 className="size-3.5" />
                <span>Table</span>
              </button>

              <button
                type="button"
                onClick={() => setLayout("board")}
                className={cn(
                  "flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-xs font-medium transition-colors",
                  layout === "board"
                    ? "border-primary bg-accent/60 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <Kanban className="size-3.5" />
                <span>Board</span>
              </button>
            </div>
          </div>

          {layout === "board" ? (
            <div className="space-y-1.5">
              <Label htmlFor="new-record-view-group">Group by</Label>
              {groupableColumns.length === 0 ? (
                <p className="text-xs text-destructive">
                  This database has no Status or Select property to group a board.
                </p>
              ) : (
                <NativeSelect
                  id="new-record-view-group"
                  value={groupByColumnId}
                  onChange={(e) => setGroupByColumnId(e.target.value)}
                >
                  {groupableColumns.map((col) => (
                    <option key={col.id} value={col.id}>
                      {col.name}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </div>
          ) : null}

          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={isDefault}
              onCheckedChange={(c) => setIsDefault(c === true)}
            />
            <span>Set as default view</span>
          </label>

          {error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <RecordDialogFooter
            onCancel={() => onOpenChange(false)}
            submitLabel="Create view"
            pendingLabel="Creating…"
            pending={pending}
            disabled={!name.trim() || (layout === "board" && groupableColumns.length === 0)}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RecordDatabaseViewTabs({
  savedViews,
  activeSavedView,
  currentLayout,
  canManageSchema,
  onSelectSavedView,
  onSelectFallbackLayout,
  onAddView,
}: {
  savedViews: readonly RecordView[];
  activeSavedView: RecordView | null;
  currentLayout: RecordViewLayout;
  canManageSchema: boolean;
  onSelectSavedView: (view: RecordView) => void;
  onSelectFallbackLayout: (layout: RecordViewLayout) => void;
  onAddView: () => void;
}) {
  return (
    <div
      className={cn("flex flex-wrap items-center gap-1", ANALYTICS_WORK_CONTENT_CLASS)}
      role="tablist"
      aria-label="Database views"
    >
      {savedViews.length > 0 ? (
        savedViews.map((view) => {
          const isActive = activeSavedView?.id === view.id;
          return (
            <button
              key={view.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => onSelectSavedView(view)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                isActive
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {view.layout === "board" ? (
                <Kanban className="size-3.5" />
              ) : (
                <Table2 className="size-3.5" />
              )}
              <span>{view.name}</span>
            </button>
          );
        })
      ) : (
        <>
          <button
            type="button"
            role="tab"
            aria-selected={currentLayout === "table"}
            onClick={() => onSelectFallbackLayout("table")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
              currentLayout === "table"
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Table2 className="size-3.5" />
            Table
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={currentLayout === "board"}
            onClick={() => onSelectFallbackLayout("board")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
              currentLayout === "board"
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Kanban className="size-3.5" />
            Board
          </button>
        </>
      )}

      {savedViews.length > 0 && !savedViews.some((v) => v.layout === "board") ? (
        <button
          type="button"
          role="tab"
          aria-selected={!activeSavedView && currentLayout === "board"}
          onClick={() => onSelectFallbackLayout("board")}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
            !activeSavedView && currentLayout === "board"
              ? "bg-accent text-accent-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <Kanban className="size-3.5" />
          Board
        </button>
      ) : null}

      {canManageSchema ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Add view"
          title="Add view"
          onClick={onAddView}
          className="text-muted-foreground hover:text-foreground"
        >
          <Plus className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}
