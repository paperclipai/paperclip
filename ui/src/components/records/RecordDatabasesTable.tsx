import { Fragment } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Folder,
  FolderOpen,
  Globe,
  Lock,
  MoreHorizontal,
  Pencil,
  Trash2,
  Users,
} from "lucide-react";
import {
  matchesRecordDatabasePrefix,
  type RecordDatabase,
  type RecordDatabaseFolderNode,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { Link } from "@/lib/router";
import { cn, formatNumber, relativeTime } from "@/lib/utils";
import { RecordHorizontalScrollArea } from "./RecordPrimitives";

export type RecordDatabaseListSort = "name" | "updated" | "created";

export const RECORD_DATABASE_LIST_SORT_OPTIONS: readonly {
  value: RecordDatabaseListSort;
  label: string;
}[] = [
  { value: "name", label: "Name (A–Z)" },
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Recently created" },
];

export const UNGROUPED_COLLAPSE_KEY = "__ungrouped__";

export interface RecordDatabaseTableGroup {
  folderPath: string | null;
  label: string | null;
  folderNode: RecordDatabaseFolderNode | null;
  databases: RecordDatabase[];
  indented: boolean;
}

function getDatabaseFolderPath(rawPath: string): string | null {
  const normalized = rawPath.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) return null;
  return normalized.slice(0, lastSlash);
}

export function buildRecordDatabaseTableGroups({
  databases,
  flatFolders,
  normalizedFolder,
  search,
  sortBy,
}: {
  databases: readonly RecordDatabase[];
  flatFolders: readonly RecordDatabaseFolderNode[];
  normalizedFolder: string | null;
  search: string;
  sortBy: RecordDatabaseListSort;
}): RecordDatabaseTableGroup[] {
  const query = search.trim().toLowerCase();
  const subtreeFilter = normalizedFolder ? `${normalizedFolder}/` : null;

  const matched = databases.filter((db) => {
    if (subtreeFilter && !matchesRecordDatabasePrefix(db.path, subtreeFilter)) {
      return false;
    }
    if (!query) return true;
    return (
      db.name.toLowerCase().includes(query) ||
      db.path.toLowerCase().includes(query) ||
      (db.description?.toLowerCase().includes(query) ?? false)
    );
  });

  if (matched.length === 0) return [];

  const folderByPath = new Map<string, RecordDatabaseFolderNode>();
  for (const folder of flatFolders) {
    folderByPath.set(folder.path.toLowerCase(), folder);
  }

  const useTimestampSort = sortBy === "updated" || sortBy === "created";
  const decorated = matched.map((db) => ({
    db,
    timestamp: useTimestampSort
      ? Date.parse(sortBy === "updated" ? db.updatedAt : db.createdAt)
      : Number.NaN,
  }));

  const compareEntries = (
    a: { db: RecordDatabase; timestamp: number },
    b: { db: RecordDatabase; timestamp: number },
  ): number => {
    if (useTimestampSort) {
      const diff = b.timestamp - a.timestamp;
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return a.db.path.localeCompare(b.db.path);
    }
    const nameDiff = a.db.name.localeCompare(b.db.name, undefined, { sensitivity: "base" });
    if (nameDiff !== 0) return nameDiff;
    return a.db.path.localeCompare(b.db.path);
  };

  const buckets = new Map<string, Array<{ db: RecordDatabase; timestamp: number }>>();
  let hasNamedFolderBucket = false;

  for (const entry of decorated) {
    const dbFolder = getDatabaseFolderPath(entry.db.path);
    let bucketKey: string;
    if (normalizedFolder) {
      bucketKey = dbFolder && dbFolder !== normalizedFolder ? dbFolder : "";
    } else {
      bucketKey = dbFolder ?? "";
    }
    if (bucketKey !== "") {
      hasNamedFolderBucket = true;
    }
    const existing = buckets.get(bucketKey);
    if (existing) {
      existing.push(entry);
    } else {
      buckets.set(bucketKey, [entry]);
    }
  }

  if (!hasNamedFolderBucket) {
    decorated.sort(compareEntries);
    return [
      {
        folderPath: null,
        label: null,
        folderNode: null,
        databases: decorated.map((entry) => entry.db),
        indented: false,
      },
    ];
  }

  const namedGroups: Array<{
    group: RecordDatabaseTableGroup;
    latestTimestamp: number;
  }> = [];

  for (const [bucketKey, entries] of buckets) {
    if (bucketKey === "") continue;
    entries.sort(compareEntries);
    const folderNode = folderByPath.get(bucketKey) ?? null;
    const displayPath = folderNode?.path ?? bucketKey;
    const relativeLabel =
      normalizedFolder && displayPath.toLowerCase().startsWith(`${normalizedFolder}/`)
        ? displayPath.slice(normalizedFolder.length + 1)
        : displayPath;

    namedGroups.push({
      group: {
        folderPath: displayPath,
        label: relativeLabel,
        folderNode,
        databases: entries.map((entry) => entry.db),
        indented: true,
      },
      latestTimestamp: entries[0]?.timestamp ?? Number.NaN,
    });
  }

  namedGroups.sort((a, b) => {
    if (useTimestampSort) {
      const diff = b.latestTimestamp - a.latestTimestamp;
      if (Number.isFinite(diff) && diff !== 0) return diff;
    }
    return (a.group.folderPath ?? "").localeCompare(b.group.folderPath ?? "");
  });

  const groups = namedGroups.map((item) => item.group);
  const directOrUngrouped = buckets.get("");
  if (directOrUngrouped && directOrUngrouped.length > 0) {
    directOrUngrouped.sort(compareEntries);
    const dbs = directOrUngrouped.map((entry) => entry.db);
    if (normalizedFolder) {
      groups.unshift({
        folderPath: null,
        label: null,
        folderNode: null,
        databases: dbs,
        indented: false,
      });
    } else {
      groups.push({
        folderPath: null,
        label: "Ungrouped",
        folderNode: null,
        databases: dbs,
        indented: true,
      });
    }
  }

  return groups;
}

export interface RecordDatabasesTableProps {
  groups: readonly RecordDatabaseTableGroup[];
  collapsedGroups: ReadonlySet<string>;
  searchActive: boolean;
  onToggleGroup: (groupKey: string) => void;
  onExportDatabase: (db: RecordDatabase) => void;
  onShareDatabase: (db: RecordDatabase) => void;
  onRequestOpenDatabase: (db: RecordDatabase) => void;
  onMakeDatabasePrivate: (db: RecordDatabase) => void;
  onEditDatabase: (db: RecordDatabase) => void;
  onArchiveDatabase: (db: RecordDatabase) => void;
}

export function RecordDatabasesTable({
  groups,
  collapsedGroups,
  searchActive,
  onToggleGroup,
  onExportDatabase,
  onShareDatabase,
  onRequestOpenDatabase,
  onMakeDatabasePrivate,
  onEditDatabase,
  onArchiveDatabase,
}: RecordDatabasesTableProps) {
  return (
    <RecordHorizontalScrollArea className="rounded-lg border border-border bg-card">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
            <th className="px-3.5 py-2.5 font-medium">Database</th>
            <th className="px-3.5 py-2.5 text-right font-medium">Records</th>
            <th className="hidden px-3.5 py-2.5 text-right font-medium sm:table-cell">Updated</th>
            <th className="w-10 px-2 py-2.5 text-right font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {groups.map((group) => {
            const groupKey = group.folderPath ?? UNGROUPED_COLLAPSE_KEY;
            const hasHeader = group.label !== null;
            const isCollapsed = hasHeader && !searchActive && collapsedGroups.has(groupKey);
            const isRestrictedFolder = group.folderNode?.accessMode === "restricted";

            return (
              <Fragment key={`group:${groupKey}`}>
                {hasHeader ? (
                  <tr
                    data-row-kind="folder-group"
                    data-folder-path={group.folderPath ?? ""}
                    className={cn(
                      "bg-muted/25 transition-colors",
                      !searchActive && "hover:bg-muted/45",
                    )}
                    onClick={
                      searchActive
                        ? undefined
                        : (event) => {
                            const target = event.target as HTMLElement | null;
                            if (target?.closest("a, button")) return;
                            onToggleGroup(groupKey);
                          }
                    }
                  >
                    <td colSpan={4} className="px-3 py-1.5 align-middle">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={searchActive}
                          aria-expanded={!isCollapsed}
                          aria-label={
                            isCollapsed
                              ? `Expand ${group.label} group`
                              : `Collapse ${group.label} group`
                          }
                          onClick={() => {
                            if (!searchActive) onToggleGroup(groupKey);
                          }}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="size-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="size-3.5" aria-hidden="true" />
                          )}
                        </button>
                        {group.folderPath ? (
                          <Link
                            to={`/databases/${group.folderPath}`}
                            className="inline-flex min-w-0 items-center gap-1.5 text-foreground transition-colors hover:underline"
                          >
                            {isCollapsed ? (
                              <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            ) : (
                              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            )}
                            <span className="truncate font-mono text-xs font-medium">
                              {group.label}
                            </span>
                          </Link>
                        ) : (
                          <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
                            <Database className="size-3.5 shrink-0" aria-hidden="true" />
                            <span className="truncate text-xs font-medium">
                              {group.label}
                            </span>
                          </span>
                        )}
                        {isRestrictedFolder ? (
                          <span
                            role="img"
                            aria-label="Private namespace"
                            className="inline-flex shrink-0 items-center text-muted-foreground"
                          >
                            <Lock className="size-3 shrink-0" aria-hidden="true" />
                          </span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ) : null}
                {!isCollapsed
                  ? group.databases.map((db) => {
                      const recCount = db.recordCount ?? 0;
                      const isPrivate = db.accessMode === "restricted";
                      const canManage = db.effectivePermissions?.manage_schema !== false;
                      const canArchive = canManage;
                      return (
                        <tr
                          key={db.id}
                          data-row-kind="database"
                          className="group transition-colors hover:bg-muted/40"
                        >
                          <td
                            className={cn(
                              "py-2.5 pr-3.5 align-middle",
                              group.indented ? "pl-10" : "pl-3.5",
                            )}
                          >
                            <div className="inline-flex items-center gap-1.5">
                              <Link
                                to={`/databases/${db.path}`}
                                className="font-medium text-foreground hover:underline"
                              >
                                {db.name}
                              </Link>
                              {isPrivate ? (
                                <span
                                  role="img"
                                  aria-label="Private database"
                                  className="inline-flex items-center text-muted-foreground"
                                >
                                  <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                                </span>
                              ) : null}
                            </div>
                            {db.description ? (
                              <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                                {db.description}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-3.5 py-2.5 text-right align-middle font-mono text-xs text-foreground">
                            {formatNumber(recCount)}
                          </td>
                          <td className="hidden px-3.5 py-2.5 text-right align-middle font-mono text-xs text-muted-foreground whitespace-nowrap sm:table-cell">
                            {relativeTime(db.updatedAt)}
                          </td>
                          <td className="px-2 py-2 text-right align-middle">
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={`Actions for ${db.name}`}
                                  className="opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                                >
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className={ANALYTICS_WORK_CONTENT_CLASS}>
                                <DropdownMenuItem onClick={() => onExportDatabase(db)}>
                                  <Download className="size-3.5" />
                                  Export…
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => onShareDatabase(db)}>
                                  <Users className="size-3.5" />
                                  {canManage ? "Share…" : "View access"}
                                </DropdownMenuItem>
                                {canManage ? (
                                  isPrivate ? (
                                    <DropdownMenuItem onClick={() => onRequestOpenDatabase(db)}>
                                      <Globe className="size-3.5" />
                                      Open to company…
                                    </DropdownMenuItem>
                                  ) : (
                                    <DropdownMenuItem onClick={() => onMakeDatabasePrivate(db)}>
                                      <Lock className="size-3.5" />
                                      Make private
                                    </DropdownMenuItem>
                                  )
                                ) : null}
                                {canManage ? (
                                  <DropdownMenuItem onClick={() => onEditDatabase(db)}>
                                    <Pencil className="size-3.5" />
                                    Edit database
                                  </DropdownMenuItem>
                                ) : null}
                                {canArchive ? (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      variant="destructive"
                                      onClick={() => onArchiveDatabase(db)}
                                    >
                                      <Trash2 className="size-3.5" />
                                      Archive database
                                    </DropdownMenuItem>
                                  </>
                                ) : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </td>
                        </tr>
                      );
                    })
                  : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </RecordHorizontalScrollArea>
  );
}
