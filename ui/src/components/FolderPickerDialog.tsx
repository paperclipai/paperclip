import { useEffect, useState, type FormEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowUp, ChevronRight, Folder, Home } from "lucide-react";
import { ApiError } from "@/api/client";
import { filesystemApi } from "@/api/filesystem";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const PAGE_SIZE = 100;

const PATH_PROBLEM_CODES = new Set([
  "folder_not_found",
  "not_a_directory",
  "path_not_absolute",
  "invalid_path",
  "folder_permission_denied",
  "folder_unreadable",
]);

function errorCode(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return null;
  const details = (error.body as { details?: unknown }).details;
  const code = details && typeof details === "object" ? (details as { code?: unknown }).code : null;
  return typeof code === "string" ? code : null;
}

function isPathProblem(error: unknown) {
  if (error instanceof ApiError && (error.status === 400 || error.status === 429)) return true;
  const code = errorCode(error);
  return code !== null && PATH_PROBLEM_CODES.has(code);
}

function breadcrumbSegments(fullPath: string): { label: string; path: string }[] {
  const unc = /^\\\\[^\\]+\\[^\\]+/.exec(fullPath);
  const drive = /^[A-Za-z]:\\/.exec(fullPath);
  if (!unc && !drive) {
    const parts = fullPath.split("/").filter(Boolean);
    return [
      { label: "/", path: "/" },
      ...parts.map((label, index) => ({ label, path: `/${parts.slice(0, index + 1).join("/")}` })),
    ];
  }
  const root = unc ? unc[0] : drive![0].slice(0, 2);
  const rest = fullPath.slice(root.length).split("\\").filter(Boolean);
  return [
    { label: root, path: unc ? root : `${root}\\` },
    ...rest.map((label, index) => ({ label, path: `${root}\\${rest.slice(0, index + 1).join("\\")}` })),
  ];
}

interface FolderPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialPath?: string;
  onSelect: (path: string) => void;
  onUnavailable: () => void;
}

export function FolderPickerDialog({ open, onOpenChange, initialPath, onSelect, onUnavailable }: FolderPickerDialogProps) {
  const initial = initialPath && initialPath.trim() ? initialPath : null;
  const [requested, setRequested] = useState<string | null>(initial);
  const [fallbackArmed, setFallbackArmed] = useState(initial !== null);
  const [showHidden, setShowHidden] = useState(false);
  const [typed, setTyped] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const listing = useQuery({
    queryKey: ["filesystem", "directories", requested, showHidden],
    queryFn: ({ signal }) => filesystemApi.listDirectories(requested, showHidden, { signal }),
    enabled: open,
    gcTime: 0,
    placeholderData: keepPreviousData,
  });

  const data = listing.data;
  const error = listing.error;
  const unavailable = Boolean(error) && !isPathProblem(error) && !data;

  const dataPath = data?.path;
  useEffect(() => {
    if (dataPath) setTyped(dataPath);
    setVisibleCount(PAGE_SIZE);
  }, [dataPath, showHidden]);

  useEffect(() => {
    if (!open || !unavailable) return;
    onOpenChange(false);
    onUnavailable();
  }, [open, unavailable, onOpenChange, onUnavailable]);

  const pathProblem = Boolean(error) && !unavailable && !data;
  const fallingBack = pathProblem && fallbackArmed && requested === initial;

  useEffect(() => {
    if (data) setFallbackArmed(false);
  }, [data]);

  useEffect(() => {
    if (!fallingBack) return;
    setFallbackArmed(false);
    setRequested(null);
  }, [fallingBack]);

  function submitTyped(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (typed.trim()) setRequested(typed);
  }

  const showError = (pathProblem && !fallingBack) || (Boolean(error) && Boolean(data));

  return (
    <Dialog open={open && !unavailable} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" aria-describedby="folder-picker-description">
        <DialogHeader>
          <DialogTitle className="text-base">Choose a folder</DialogTitle>
          <DialogDescription id="folder-picker-description">
            Browse folders on the computer that runs Paperclip, or type a full path.
          </DialogDescription>
        </DialogHeader>

        <form className="flex items-center gap-2" onSubmit={submitTyped}>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="Go to the parent folder"
            disabled={!data?.parent}
            onClick={() => data?.parent && setRequested(data.parent)}
          >
            <ArrowUp className="size-4" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="Go to the home folder"
            onClick={() => setRequested(null)}
          >
            <Home className="size-4" />
          </Button>
          <input
            aria-label="Folder path"
            className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 font-mono text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
            value={typed}
            spellCheck={false}
            onChange={(event) => setTyped(event.target.value)}
          />
        </form>

        {data && (
          <nav aria-label="Current folder path" className="min-w-0">
            <ol className="flex flex-wrap items-center gap-0.5 text-xs text-muted-foreground">
              {breadcrumbSegments(data.path).map((segment, index, all) => {
                const last = index === all.length - 1;
                return (
                  <li key={segment.path} className="flex items-center gap-0.5">
                    {index > 0 && <ChevronRight className="size-3" aria-hidden="true" />}
                    <button
                      type="button"
                      aria-current={last ? "page" : undefined}
                      className="rounded px-1 py-0.5 hover:bg-accent/50 aria-[current=page]:font-medium aria-[current=page]:text-foreground"
                      onClick={() => setRequested(segment.path)}
                    >
                      {segment.label}
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>
        )}

        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} />
          Show hidden folders
        </label>

        <div className="h-64 overflow-y-auto rounded-md border border-border">
          {(listing.isPending || fallingBack) && (
            <p role="status" className="p-3 text-sm text-muted-foreground">Loading folders…</p>
          )}
          {showError && (
            <p role="alert" className="p-3 text-sm text-destructive">
              {error instanceof Error ? error.message : "This folder cannot be opened."}
            </p>
          )}
          {data && data.entries.length === 0 && (
            <p className="p-3 text-sm text-muted-foreground">This folder has no subfolders.</p>
          )}
          {data && data.entries.length > 0 && (
            <ul aria-label="Subfolders">
              {data.entries.slice(0, visibleCount).map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                    onClick={() => setRequested(entry.path)}
                  >
                    <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {data && data.entries.length > visibleCount && (
            <div className="border-t border-border p-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>
                Show more folders
              </Button>
            </div>
          )}
          {data?.truncated && (
            <p className="border-t border-border p-3 text-xs text-muted-foreground">
              Only the first folders are shown. Type a path to go deeper.
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!data || listing.isPlaceholderData}
            onClick={() => {
              if (!data) return;
              onSelect(data.path);
              onOpenChange(false);
            }}
          >
            Select this folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
