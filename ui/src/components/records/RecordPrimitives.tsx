import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlignLeft,
  ArrowUpRight,
  Bot,
  Braces,
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  CircleChevronDown,
  CircleDashed,
  Database,
  Folder,
  FolderOpen,
  Globe,
  Hash,
  Link2,
  List,
  Lock,
  Mail,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Type,
  Users,
} from "lucide-react";
import type {
  RecordColumnKind,
  RecordDatabaseFolderNode,
} from "@paperclipai/shared";
import type { Breadcrumb } from "@/context/BreadcrumbContext";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Link } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  recordOptionChipStyle,
  type IndexedRecordOption,
} from "./record-utils";

export function RecordColumnIcon({
  kind,
  className,
}: {
  kind: RecordColumnKind | "title";
  className?: string;
}) {
  const cls = cn("size-3.5 shrink-0 text-muted-foreground", className);
  switch (kind) {
    case "title":
      return <Type className={cls} aria-hidden="true" />;
    case "text":
      return <AlignLeft className={cls} aria-hidden="true" />;
    case "number":
      return <Hash className={cls} aria-hidden="true" />;
    case "boolean":
      return <CheckSquare className={cls} aria-hidden="true" />;
    case "select":
      return <CircleChevronDown className={cls} aria-hidden="true" />;
    case "multi_select":
      return <List className={cls} aria-hidden="true" />;
    case "status":
      return <CircleDashed className={cls} aria-hidden="true" />;
    case "date":
      return <Calendar className={cls} aria-hidden="true" />;
    case "url":
      return <Link2 className={cls} aria-hidden="true" />;
    case "email":
      return <Mail className={cls} aria-hidden="true" />;
    case "user":
      return <Users className={cls} aria-hidden="true" />;
    case "agent":
      return <Bot className={cls} aria-hidden="true" />;
    case "relation":
      return <ArrowUpRight className={cls} aria-hidden="true" />;
    case "files":
      return <Paperclip className={cls} aria-hidden="true" />;
    case "json":
      return <Braces className={cls} aria-hidden="true" />;
  }
}

export function RecordOptionBadge({
  option,
  className,
}: {
  option: IndexedRecordOption;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "status-chip inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium leading-none whitespace-nowrap shrink-0",
        option.group === "cancelled" && "line-through",
        className,
      )}
      style={recordOptionChipStyle(option)}
    >
      {option.label}
    </span>
  );
}

/**
 * Shared dialog/form footer obeying `DESIGN.md` ("Form and wizard footers"):
 * subdued Cancel/Back action on the left, primary action on the right in one
 * shared vertically-centered row.
 */
export function RecordDialogFooter({
  cancelLabel = "Cancel",
  onCancel,
  submitLabel,
  onSubmit,
  submitType = "submit",
  disabled = false,
  pending = false,
  pendingLabel,
  destructive = false,
}: {
  cancelLabel?: string;
  onCancel: () => void;
  submitLabel: string;
  onSubmit?: () => void;
  submitType?: "submit" | "button";
  disabled?: boolean;
  pending?: boolean;
  pendingLabel?: string;
  destructive?: boolean;
}) {
  return (
    <DialogFooter className="flex-row items-center justify-between gap-3 border-t border-border pt-4 sm:flex-row sm:justify-between">
      <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
        {cancelLabel}
      </Button>
      <Button
        type={submitType}
        variant={destructive ? "destructive" : "default"}
        onClick={onSubmit}
        disabled={disabled || pending}
      >
        {pending ? (pendingLabel ?? submitLabel) : submitLabel}
      </Button>
    </DialogFooter>
  );
}

export function RecordBreadcrumbsNav({
  crumbs,
  trailing,
}: {
  crumbs: readonly Breadcrumb[];
  trailing?: ReactNode;
}) {
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2", ANALYTICS_WORK_CONTENT_CLASS)}>
      <nav aria-label="Database breadcrumb" className="flex flex-wrap items-center gap-1.5 text-sm">
        {crumbs.map((crumb, idx) => {
          const isLast = idx === crumbs.length - 1;
          const isFolderSegment = idx > 0 && crumb.href?.startsWith("/databases/") && !isLast;
          return (
            <span key={`${crumb.label}-${idx}`} className="inline-flex items-center gap-1.5">
              {idx > 0 ? (
                <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              ) : null}
              {crumb.href && !isLast ? (
                <Link
                  to={crumb.href}
                  className={cn(
                    "text-muted-foreground transition-colors hover:text-foreground",
                    isFolderSegment && "font-mono text-xs",
                  )}
                >
                  {crumb.label}
                </Link>
              ) : (
                <span
                  className={cn(
                    "font-medium text-foreground",
                    idx > 0 && !crumb.href && crumb.label === crumb.label.toLowerCase() && crumb.label.includes("-") && "font-mono",
                  )}
                >
                  {crumb.label}
                </span>
              )}
            </span>
          );
        })}
      </nav>
      {trailing ? <div className="flex items-center gap-2">{trailing}</div> : null}
    </div>
  );
}

/**
 * Horizontal scroll container that keeps the scrollbar completely hidden at rest
 * and on hover, revealing the thumb only while actively scrolling horizontally.
 */
export function RecordHorizontalScrollArea({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const lastScrollLeftRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleScroll = () => {
    const el = ref.current;
    if (!el) return;
    if (el.scrollLeft === lastScrollLeftRef.current) return;
    lastScrollLeftRef.current = el.scrollLeft;
    if (el.scrollWidth <= el.clientWidth) return;

    el.dataset.scrollActive = "true";
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      if (ref.current) {
        delete ref.current.dataset.scrollActive;
      }
      timerRef.current = null;
    }, 600);
  };

  return (
    <div
      ref={ref}
      onScroll={handleScroll}
      className={cn("scrollbar-while-scrolling overflow-x-auto overscroll-x-contain", className)}
    >
      {children}
    </div>
  );
}

const DEPTH_PADDING: Record<number, string> = {
  1: "pl-2",
  2: "pl-5",
  3: "pl-8",
  4: "pl-10",
};

interface RecordFolderTreeRailProps {
  folders: readonly RecordDatabaseFolderNode[];
  activeFolderPrefix: string | null;
  onSelectFolder?: (folderPrefix: string | null) => void;
  onRenameFolder?: (folderPrefix: string) => void;
  onShareFolder?: (node: RecordDatabaseFolderNode) => void;
  onToggleFolderPrivacy?: (node: RecordDatabaseFolderNode) => void;
}

export function RecordFolderTreeRail({
  folders,
  activeFolderPrefix,
  onSelectFolder,
  onRenameFolder,
  onShareFolder,
  onToggleFolderPrivacy,
}: RecordFolderTreeRailProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const root of folders) {
      initial.add(root.path);
    }
    if (activeFolderPrefix) {
      const parts = activeFolderPrefix.split("/");
      for (let i = 0; i < parts.length; i += 1) {
        initial.add(parts.slice(0, i + 1).join("/"));
      }
    }
    return initial;
  });

  useEffect(() => {
    if (!activeFolderPrefix) return;
    setExpanded((prev) => {
      const parts = activeFolderPrefix.split("/");
      let changed = false;
      const next = new Set(prev);
      for (let i = 0; i < parts.length; i += 1) {
        const prefix = parts.slice(0, i + 1).join("/");
        if (!next.has(prefix)) {
          next.add(prefix);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeFolderPrefix]);

  const toggleExpanded = (folderPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      return next;
    });
  };

  const renderFolderNode = (node: RecordDatabaseFolderNode) => {
    const isActive = activeFolderPrefix?.toLowerCase() === node.path.toLowerCase();
    const hasChildren = node.children.length > 0;
    const isOpen = expanded.has(node.path);
    const padClass = DEPTH_PADDING[node.depth] ?? "pl-8";

    return (
      <li key={node.path} className="space-y-0.5">
        <div
          className={cn(
            "group flex h-8 items-center justify-between gap-1 rounded-md pr-1.5 text-sm transition-colors",
            padClass,
            isActive
              ? "bg-accent font-medium text-accent-foreground"
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {hasChildren ? (
              <button
                type="button"
                aria-label={isOpen ? `Collapse folder ${node.name}` : `Expand folder ${node.name}`}
                onClick={() => toggleExpanded(node.path)}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {isOpen ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
              </button>
            ) : (
              <span className="inline-block size-5 shrink-0" aria-hidden="true" />
            )}

            <Link
              to={`/databases/${node.path}`}
              onClick={() => onSelectFolder?.(node.path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5"
            >
              {isActive || isOpen ? (
                <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <span className="truncate font-mono text-xs">{node.name}</span>
              {node.accessMode === "restricted" ? (
                <span
                  role="img"
                  aria-label="Private namespace"
                  className="inline-flex shrink-0 items-center text-muted-foreground"
                >
                  <Lock className="size-3" aria-hidden="true" />
                </span>
              ) : null}
            </Link>
          </div>

          {onRenameFolder || onShareFolder || onToggleFolderPrivacy ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Actions for folder ${node.path}`}
                  className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={ANALYTICS_WORK_CONTENT_CLASS}>
                {onShareFolder ? (
                  <DropdownMenuItem onClick={() => onShareFolder(node)}>
                    <Users className="size-3.5" />
                    {node.canManageAccess !== false ? "Share…" : "View access"}
                  </DropdownMenuItem>
                ) : null}
                {onToggleFolderPrivacy && node.canManageAccess !== false ? (
                  node.accessMode === "restricted" ? (
                    <DropdownMenuItem onClick={() => onToggleFolderPrivacy(node)}>
                      <Globe className="size-3.5" />
                      Open to company…
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onClick={() => onToggleFolderPrivacy(node)}>
                      <Lock className="size-3.5" />
                      Make private
                    </DropdownMenuItem>
                  )
                ) : null}
                {onRenameFolder ? (
                  <DropdownMenuItem onClick={() => onRenameFolder(node.path)}>
                    <Pencil className="size-3.5" />
                    Rename
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>

        {hasChildren && isOpen ? (
          <ul className="space-y-0.5">{node.children.map(renderFolderNode)}</ul>
        ) : null}
      </li>
    );
  };

  const isAllActive = !activeFolderPrefix;

  return (
    <aside
      aria-label="Database folders"
      className={cn("w-full shrink-0 md:w-(--sz-folder-rail)", ANALYTICS_WORK_CONTENT_CLASS)}
    >
      <ul className="space-y-0.5">
        <li>
          <Link
            to="/databases"
            onClick={() => onSelectFolder?.(null)}
            className={cn(
              "flex h-9 items-center gap-2 rounded-md px-2.5 text-sm transition-colors",
              isAllActive
                ? "bg-accent font-medium text-accent-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Database className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">All databases</span>
          </Link>
        </li>
        {folders.map(renderFolderNode)}
      </ul>
    </aside>
  );
}

export {
  RecordActiveFiltersRow,
  RecordFilterSortBar,
  RecordViewToolbarActions,
  type RecordFilterSortToolbarProps,
} from "./RecordFilterSortToolbar";
