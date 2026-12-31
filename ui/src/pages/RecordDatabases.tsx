import { Fragment, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpDown,
  Check,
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
  deriveRecordDatabaseFolders,
  flattenRecordDatabaseFolders,
  matchesRecordDatabasePrefix,
  type RecordDatabase,
  type RecordDatabaseAccessMode,
  type RecordDatabaseFolderNode,
  type UpdateRecordDatabaseDto,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { recordsApi, useRecordDetailMutations } from "@/api/records";
import { EmptyState } from "@/components/EmptyState";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "@/components/QueryView";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToastActions } from "@/context/ToastContext";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { Link, Navigate, useNavigate, useParams } from "@/lib/router";
import { cn, formatNumber, relativeTime } from "@/lib/utils";
import {
  DatabaseShareDialog,
  OpenDatabaseConfirmDialog,
  permissionRowToGrantDto,
} from "@/components/records/DatabaseShareDialog";
import { NamespaceShareDialog } from "@/components/records/NamespaceShareDialog";
import { ExportDatabaseDialog } from "@/components/records/ExportDatabaseDialog";
import { EditDatabaseDialog, RenameFolderDialog } from "@/components/records/RecordDatabaseDialogs";
import {
  RecordFolderTreeRail,
  RecordHorizontalScrollArea,
} from "@/components/records/RecordPrimitives";
import { buildRecordBreadcrumbs } from "@/components/records/record-utils";
import { RecordDatabaseDetail } from "./RecordDatabaseDetail";
import {
  recordAgentsDirectoryQueryOptions,
  recordDatabaseQueryOptions,
  recordDetailQueryOptions,
  recordMembersDirectoryQueryOptions,
  recordsDatabasesQueryOptions,
} from "./records/records-queries";

export interface RecordDatabasesProps {
  folderPrefix?: string | null;
}

type RecordDatabaseListSort = "name" | "updated" | "created";

const RECORD_DATABASE_LIST_SORT_OPTIONS: readonly {
  value: RecordDatabaseListSort;
  label: string;
}[] = [
  { value: "name", label: "Name (A–Z)" },
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Recently created" },
];

const UNGROUPED_COLLAPSE_KEY = "__ungrouped__";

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

export function RecordDatabases({ folderPrefix = null }: RecordDatabasesProps) {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<RecordDatabaseListSort>("name");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
  const [sharingFolder, setSharingFolder] = useState<{
    prefix: string;
    accessMode: RecordDatabaseAccessMode;
  } | null>(null);
  const [confirmOpenFolder, setConfirmOpenFolder] = useState<string | null>(null);
  const [editingDatabase, setEditingDatabase] = useState<RecordDatabase | null>(null);
  const [sharingDatabase, setSharingDatabase] = useState<RecordDatabase | null>(null);
  const [exportingDatabase, setExportingDatabase] = useState<RecordDatabase | null>(null);
  const [confirmOpenDatabase, setConfirmOpenDatabase] = useState<RecordDatabase | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const normalizedFolder = folderPrefix
    ? folderPrefix.trim().toLowerCase().replace(/^\/+|\/+$/g, "")
    : null;

  const breadcrumbs = useMemo(
    () => buildRecordBreadcrumbs({ folderPrefix: normalizedFolder }),
    [normalizedFolder],
  );

  useEffect(() => {
    setBreadcrumbs(breadcrumbs);
  }, [breadcrumbs, setBreadcrumbs]);

  const databasesQuery = useQuery(
    recordsDatabasesQueryOptions(selectedCompanyId),
  );
  const queryView = useQueryView(databasesQuery);
  usePageContentReady(
    isQueryViewSettled(queryView.kind),
    null,
    { enabled: Boolean(selectedCompanyId) },
  );

  const allDatabases = databasesQuery.data?.databases ?? [];

  const folderTree = useMemo(() => {
    const serverFolders = databasesQuery.data?.folders ?? [];
    if (serverFolders.length > 0) return serverFolders;
    return deriveRecordDatabaseFolders(allDatabases);
  }, [allDatabases, databasesQuery.data?.folders]);

  const flatFolders = useMemo(
    () => flattenRecordDatabaseFolders(folderTree),
    [folderTree],
  );

  const activeFolderNode = useMemo<RecordDatabaseFolderNode | null>(() => {
    if (!normalizedFolder) return null;
    return (
      flatFolders.find(
        (folder) => folder.path.toLowerCase() === normalizedFolder.toLowerCase(),
      ) ?? null
    );
  }, [flatFolders, normalizedFolder]);

  const existingPaths = useMemo(
    () => allDatabases.map((db) => db.path),
    [allDatabases],
  );

  const groupedDatabases = useMemo(
    () =>
      buildRecordDatabaseTableGroups({
        databases: allDatabases,
        flatFolders,
        normalizedFolder,
        search,
        sortBy,
      }),
    [allDatabases, flatFolders, normalizedFolder, search, sortBy],
  );

  const toggleGroupCollapsed = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const invalidateAllRecords = async () => {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.records.all(selectedCompanyId),
    });
  };

  const renameFolderMutation = useMutation({
    mutationFn: ({ fromPrefix, toPrefix }: { fromPrefix: string; toPrefix: string }) =>
      recordsApi.renameFolder(selectedCompanyId!, { fromPrefix, toPrefix }),
    onSuccess: async (result) => {
      setMutationError(null);
      setRenamingFolder(null);
      await invalidateAllRecords();
      if (normalizedFolder) {
        if (normalizedFolder === result.fromPrefix) {
          navigate(`/records/${result.toPrefix}`);
        } else if (normalizedFolder.startsWith(`${result.fromPrefix}/`)) {
          const suffix = normalizedFolder.slice(result.fromPrefix.length);
          navigate(`/records/${result.toPrefix}${suffix}`);
        }
      }
    },
    onError: (err) => {
      setMutationError(describeError(err).body);
    },
  });

  const updateDatabaseMutation = useMutation({
    mutationFn: ({ dbRef, dto }: { dbRef: string; dto: UpdateRecordDatabaseDto }) =>
      recordsApi.updateDatabase(selectedCompanyId!, dbRef, dto),
    onSuccess: async () => {
      setMutationError(null);
      setEditingDatabase(null);
      await invalidateAllRecords();
    },
    onError: (err) => {
      setMutationError(describeError(err).body);
    },
  });

  const changeAccessModeMutation = useMutation({
    mutationFn: async ({
      db,
      accessMode,
    }: {
      db: RecordDatabase;
      accessMode: RecordDatabaseAccessMode;
    }) => {
      const current = await recordsApi.getPermissions(selectedCompanyId!, db.id);
      return recordsApi.putPermissions(selectedCompanyId!, db.id, {
        accessMode,
        permissions: current.permissions.map(permissionRowToGrantDto),
      });
    },
    onSuccess: async (_result, { db, accessMode }) => {
      setMutationError(null);
      setConfirmOpenDatabase(null);
      await invalidateAllRecords();
      pushToast({
        title:
          accessMode === "restricted"
            ? `${db.name} is now private`
            : `${db.name} is now open to the company`,
        tone: "success",
      });
    },
    onError: (err) => {
      setMutationError(describeError(err).body);
    },
  });

  const changeFolderAccessModeMutation = useMutation({
    mutationFn: async ({
      prefix,
      accessMode,
    }: {
      prefix: string;
      accessMode: RecordDatabaseAccessMode;
    }) => {
      const current = await recordsApi.getFolderPermissions(selectedCompanyId!, prefix);
      return recordsApi.putFolderPermissions(selectedCompanyId!, {
        prefix,
        accessMode,
        permissions: current.permissions.map(permissionRowToGrantDto),
      });
    },
    onSuccess: async (_result, { prefix, accessMode }) => {
      setMutationError(null);
      setConfirmOpenFolder(null);
      await invalidateAllRecords();
      pushToast({
        title:
          accessMode === "restricted"
            ? `${prefix} is now private`
            : `${prefix} is now open to the company`,
        tone: "success",
      });
    },
    onError: (err) => {
      setMutationError(describeError(err).body);
    },
  });

  if (databasesQuery.isLoading || queryView.kind === "reconnecting") {
    return (
      <div className="space-y-4">
        <Skeleton className="h-7 w-48" />
        <div className="flex flex-col gap-6 md:flex-row">
          <Skeleton className="h-64 w-full md:w-(--sz-folder-rail)" />
          <Skeleton className="h-64 flex-1" />
        </div>
      </div>
    );
  }

  if (queryView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={databasesQuery.error}
        action="load record databases"
        onRetry={queryView.retry}
        retrying={queryView.isFetching}
      />
    );
  }

  return (
    <div className={cn("space-y-5 pb-16 md:pb-8", ANALYTICS_WORK_CONTENT_CLASS)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-xl font-semibold text-foreground">
            {normalizedFolder ? normalizedFolder.split("/").pop() : "Databases"}
          </h1>
          {normalizedFolder && activeFolderNode?.accessMode === "restricted" ? (
            <span
              role="img"
              aria-label="Private namespace"
              className="inline-flex shrink-0 items-center text-muted-foreground"
            >
              <Lock className="size-4" aria-hidden="true" />
            </span>
          ) : null}
        </div>
        {normalizedFolder && activeFolderNode ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setMutationError(null);
              setSharingFolder({
                prefix: activeFolderNode.path,
                accessMode: activeFolderNode.accessMode ?? "company_open",
              });
            }}
            className="shrink-0 gap-1.5 text-xs"
          >
            {activeFolderNode.accessMode === "restricted" ? (
              <Lock className="size-3.5 text-muted-foreground" aria-hidden="true" />
            ) : (
              <Users className="size-3.5 text-muted-foreground" aria-hidden="true" />
            )}
            <span>{activeFolderNode.canManageAccess !== false ? "Share" : "View access"}</span>
          </Button>
        ) : null}
      </div>

      {mutationError && !renamingFolder && !editingDatabase ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {mutationError}
        </div>
      ) : null}

      <div className="flex flex-col gap-6 md:flex-row md:items-start">
        <RecordFolderTreeRail
          folders={folderTree}
          activeFolderPrefix={normalizedFolder}
          onRenameFolder={(prefix) => {
            setMutationError(null);
            setRenamingFolder(prefix);
          }}
          onShareFolder={(node) => {
            setMutationError(null);
            setSharingFolder({
              prefix: node.path,
              accessMode: node.accessMode ?? "company_open",
            });
          }}
          onToggleFolderPrivacy={(node) => {
            setMutationError(null);
            if (node.accessMode === "restricted") {
              setConfirmOpenFolder(node.path);
            } else {
              changeFolderAccessModeMutation.mutate({
                prefix: node.path,
                accessMode: "restricted",
              });
            }
          }}
        />

        <div className="min-w-0 flex-1 space-y-3">
          <div data-canonical-toolbar="record-databases" role="toolbar" aria-label="Databases controls" className="flex flex-wrap items-center justify-end gap-2">
            <ToolbarSearch
              expandable
              query={search}
              onQueryChange={setSearch}
              label="Search databases"
              placeholder={
                normalizedFolder
                  ? `Search in ${normalizedFolder}…`
                  : "Search databases…"
              }
            />

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Sort databases"
                  title={`Sort: ${RECORD_DATABASE_LIST_SORT_OPTIONS.find((opt) => opt.value === sortBy)?.label ?? "Sort"}`}
                  data-active={sortBy !== "name" || undefined}
                  className="shrink-0"
                >
                  <ArrowUpDown className="size-3.5" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={ANALYTICS_WORK_CONTENT_CLASS}>
                {RECORD_DATABASE_LIST_SORT_OPTIONS.map((opt) => (
                  <DropdownMenuItem
                    key={opt.value}
                    onClick={() => setSortBy(opt.value)}
                    className="justify-between gap-3"
                  >
                    <span>{opt.label}</span>
                    {sortBy === opt.value ? (
                      <Check className="size-3.5 text-foreground" aria-hidden="true" />
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {allDatabases.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-8">
              <EmptyState
                icon={Database}
                title="No databases yet"
                message="Databases appear here when agents create them."
              />
            </div>
          ) : groupedDatabases.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-8">
              <EmptyState
                icon={Database}
                title="No matching databases"
                message={
                  search.trim()
                    ? `No databases match "${search.trim()}".`
                    : `No active databases under "${normalizedFolder}/".`
                }
                action={search.trim() ? "Clear search" : "All databases"}
                hideActionIcon
                onAction={() => {
                  if (search.trim()) {
                    setSearch("");
                  } else {
                    navigate("/records");
                  }
                }}
              />
            </div>
          ) : (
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
                  {groupedDatabases.map((group) => {
                    const groupKey = group.folderPath ?? UNGROUPED_COLLAPSE_KEY;
                    const hasHeader = group.label !== null;
                    const isCollapsed =
                      hasHeader &&
                      search.trim().length === 0 &&
                      collapsedGroups.has(groupKey);
                    const isRestrictedFolder = group.folderNode?.accessMode === "restricted";

                    return (
                      <Fragment key={`group:${groupKey}`}>
                        {hasHeader ? (
                          <tr
                            data-row-kind="folder-group"
                            data-folder-path={group.folderPath ?? ""}
                            className="bg-muted/25 transition-colors hover:bg-muted/45"
                            onClick={(event) => {
                              const target = event.target as HTMLElement | null;
                              if (target?.closest("a, button")) return;
                              toggleGroupCollapsed(groupKey);
                            }}
                          >
                            <td colSpan={4} className="px-3 py-1.5 align-middle">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  aria-expanded={!isCollapsed}
                                  aria-label={
                                    isCollapsed
                                      ? `Expand ${group.label} group`
                                      : `Collapse ${group.label} group`
                                  }
                                  onClick={() => toggleGroupCollapsed(groupKey)}
                                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                >
                                  {isCollapsed ? (
                                    <ChevronRight className="size-3.5" aria-hidden="true" />
                                  ) : (
                                    <ChevronDown className="size-3.5" aria-hidden="true" />
                                  )}
                                </button>
                                {group.folderPath ? (
                                  <Link
                                    to={`/records/${group.folderPath}`}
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
                                        to={`/records/${db.path}`}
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
                                        <DropdownMenuItem
                                          onClick={() => {
                                            setMutationError(null);
                                            setExportingDatabase(db);
                                          }}
                                        >
                                          <Download className="size-3.5" />
                                          Export…
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                          onClick={() => {
                                            setMutationError(null);
                                            setSharingDatabase(db);
                                          }}
                                        >
                                          <Users className="size-3.5" />
                                          {canManage ? "Share…" : "View access"}
                                        </DropdownMenuItem>
                                        {canManage ? (
                                          isPrivate ? (
                                            <DropdownMenuItem
                                              onClick={() => {
                                                setMutationError(null);
                                                setConfirmOpenDatabase(db);
                                              }}
                                            >
                                              <Globe className="size-3.5" />
                                              Open to company…
                                            </DropdownMenuItem>
                                          ) : (
                                            <DropdownMenuItem
                                              onClick={() => {
                                                setMutationError(null);
                                                changeAccessModeMutation.mutate({
                                                  db,
                                                  accessMode: "restricted",
                                                });
                                              }}
                                            >
                                              <Lock className="size-3.5" />
                                              Make private
                                            </DropdownMenuItem>
                                          )
                                        ) : null}
                                        {canManage ? (
                                          <DropdownMenuItem
                                            onClick={() => {
                                              setMutationError(null);
                                              setEditingDatabase(db);
                                            }}
                                          >
                                            <Pencil className="size-3.5" />
                                            Edit database
                                          </DropdownMenuItem>
                                        ) : null}
                                        {canArchive ? (
                                          <>
                                            <DropdownMenuSeparator />
                                            <DropdownMenuItem
                                              variant="destructive"
                                              onClick={() => {
                                                setMutationError(null);
                                                updateDatabaseMutation.mutate({
                                                  dbRef: db.id,
                                                  dto: { archived: true },
                                                });
                                              }}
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
          )}
        </div>
      </div>

      <RenameFolderDialog
        folderPrefix={renamingFolder}
        open={Boolean(renamingFolder)}
        onOpenChange={(open) => {
          if (!open) {
            setRenamingFolder(null);
            setMutationError(null);
          }
        }}
        pending={renameFolderMutation.isPending}
        error={renamingFolder ? mutationError : null}
        onSubmit={(fromPrefix, toPrefix) =>
          renameFolderMutation.mutate({ fromPrefix, toPrefix })
        }
      />

      <EditDatabaseDialog
        database={editingDatabase}
        open={Boolean(editingDatabase)}
        onOpenChange={(open) => {
          if (!open) {
            setEditingDatabase(null);
            setMutationError(null);
          }
        }}
        existingPaths={existingPaths}
        flatFolders={flatFolders}
        pending={updateDatabaseMutation.isPending}
        error={editingDatabase ? mutationError : null}
        onSubmit={(db, dto) =>
          updateDatabaseMutation.mutate({ dbRef: db.id, dto })
        }
      />

      <DatabaseShareDialog
        companyId={selectedCompanyId ?? ""}
        database={sharingDatabase}
        open={Boolean(sharingDatabase)}
        onOpenChange={(open) => {
          if (!open) setSharingDatabase(null);
        }}
      />

      <NamespaceShareDialog
        companyId={selectedCompanyId ?? ""}
        folderPrefix={sharingFolder?.prefix ?? null}
        initialAccessMode={sharingFolder?.accessMode ?? "company_open"}
        open={Boolean(sharingFolder)}
        onOpenChange={(open) => {
          if (!open) setSharingFolder(null);
        }}
      />

      <OpenDatabaseConfirmDialog
        databaseName={confirmOpenFolder ?? "namespace"}
        title={`Open ${confirmOpenFolder ?? "namespace"} to the company?`}
        description={`Everyone in the company and its agents will be able to browse and edit databases in ${confirmOpenFolder ?? "this namespace"}.`}
        open={Boolean(confirmOpenFolder)}
        pending={changeFolderAccessModeMutation.isPending}
        onOpenChange={(open) => {
          if (!open) setConfirmOpenFolder(null);
        }}
        onConfirm={() => {
          if (!confirmOpenFolder) return;
          changeFolderAccessModeMutation.mutate({
            prefix: confirmOpenFolder,
            accessMode: "company_open",
          });
        }}
      />

      <ExportDatabaseDialog
        companyId={selectedCompanyId ?? ""}
        database={exportingDatabase}
        open={Boolean(exportingDatabase)}
        onOpenChange={(open) => {
          if (!open) setExportingDatabase(null);
        }}
      />

      <OpenDatabaseConfirmDialog
        databaseName={confirmOpenDatabase?.name ?? "database"}
        open={Boolean(confirmOpenDatabase)}
        pending={changeAccessModeMutation.isPending}
        onOpenChange={(open) => {
          if (!open) setConfirmOpenDatabase(null);
        }}
        onConfirm={() => {
          if (!confirmOpenDatabase) return;
          changeAccessModeMutation.mutate({
            db: confirmOpenDatabase,
            accessMode: "company_open",
          });
        }}
      />
    </div>
  );
}

export function RecordDetail() {
  const { recordId } = useParams<{ recordId?: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  const recordQuery = useQuery(
    recordDetailQueryOptions(selectedCompanyId, recordId),
  );
  const recordView = useQueryView(recordQuery);

  const dbRef = recordQuery.data?.databasePath ?? recordQuery.data?.databaseId ?? "";
  const databaseQuery = useQuery(
    recordDatabaseQueryOptions(selectedCompanyId, dbRef),
  );

  const agentsQuery = useQuery(
    recordAgentsDirectoryQueryOptions(selectedCompanyId),
  );

  const membersQuery = useQuery(
    recordMembersDirectoryQueryOptions(selectedCompanyId),
  );

  const agentLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agentsQuery.data ?? []) {
      map.set(agent.id, agent.name);
    }
    return map;
  }, [agentsQuery.data]);

  const userLabels = useMemo(
    () => buildCompanyUserLabelMap(membersQuery.data?.users ?? []),
    [membersQuery.data?.users],
  );

  const mentions = useMemo(
    () =>
      buildMarkdownMentionOptions({
        agents: agentsQuery.data,
        members: membersQuery.data?.users,
      }),
    [agentsQuery.data, membersQuery.data?.users],
  );

  const breadcrumbs = useMemo(
    () =>
      buildRecordBreadcrumbs({
        database: databaseQuery.data
          ? { path: databaseQuery.data.path, name: databaseQuery.data.name }
          : recordQuery.data?.databasePath
            ? { path: recordQuery.data.databasePath, name: recordQuery.data.databasePath }
            : null,
        recordTitle: recordQuery.data?.title ?? "Record",
      }),
    [databaseQuery.data, recordQuery.data?.databasePath, recordQuery.data?.title],
  );

  useEffect(() => {
    setBreadcrumbs(breadcrumbs);
  }, [breadcrumbs, setBreadcrumbs]);

  const mutations = useRecordDetailMutations({
    companyId: selectedCompanyId ?? "",
    record: recordQuery.data,
  });

  if (recordQuery.isLoading || recordView.kind === "reconnecting") {
    return (
      <div className="mx-auto w-full max-w-(--page-shell-max-w) space-y-4">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-9 w-2/3" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (recordView.kind === "error" || !recordQuery.data) {
    return (
      <QueryErrorState
        size="page"
        error={recordQuery.error}
        action="load record"
        onRetry={recordView.retry}
        retrying={recordView.isFetching}
      />
    );
  }

  const record = recordQuery.data;
  const database = databaseQuery.data ?? null;

  return (
    <div className={cn("pb-20 md:pb-10", ANALYTICS_WORK_CONTENT_CLASS)}>
      <RecordDetailContent
        mode="page"
        companyId={selectedCompanyId!}
        record={record}
        database={database}
        databaseLoading={Boolean(dbRef) && databaseQuery.isPending}
        columns={database?.columns ?? []}
        userLabels={userLabels}
        agentLabels={agentLabels}
        mentions={mentions}
        pending={mutations.pending}
        uploadingFiles={mutations.uploadingFiles}
        error={mutations.error}
        conflictError={mutations.conflictError}
        onReloadConflict={mutations.reloadConflict}
        onUpdateTitle={mutations.updateTitle}
        onUpdateRecordKey={mutations.updateRecordKey}
        onUpdateProperty={(_rec, colKey, val) =>
          mutations.updateProperty(colKey, val)
        }
        onUploadPropertyFiles={(_rec, colKey, files) =>
          mutations.uploadPropertyFiles(colKey, files)
        }
        onRemovePropertyAttachment={(_rec, colKey, assetId) =>
          mutations.removePropertyAttachment(colKey, assetId)
        }
        onUploadInlineAttachment={mutations.uploadInlineAttachment}
        onRemoveInlineAttachment={mutations.removeInlineAttachment}
        onLinkRelation={mutations.linkRelation}
        onUnlinkRelation={mutations.unlinkRelation}
        onLinkTask={mutations.linkTask}
        onUnlinkTask={mutations.unlinkTask}
        onSaveDocumentBody={mutations.saveDocumentBody}
        onRestoreDocumentRevision={mutations.restoreDocumentRevision}
        onToggleArchive={mutations.toggleArchive}
      />
    </div>
  );
}

export function RecordPathRoute() {
  const params = useParams();
  const rawSplat = (params["*"] ?? "").replace(/^\/+|\/+$/g, "").trim();
  const normalizedSplat = rawSplat.toLowerCase();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  const databasesQuery = useQuery(
    recordsDatabasesQueryOptions(selectedCompanyId, {
      enabled: Boolean(normalizedSplat),
    }),
  );
  const queryView = useQueryView(databasesQuery);

  const resolution = useMemo(() => {
    if (!databasesQuery.data || !normalizedSplat) return null;
    const databases = databasesQuery.data.databases;
    const dbByLowerPath = new Map<string, string>();
    for (const db of databases) {
      dbByLowerPath.set(db.path.trim().toLowerCase(), db.path);
    }

    const matchedDatabasePath = dbByLowerPath.get(normalizedSplat);
    if (matchedDatabasePath) {
      return { kind: "database" as const, path: matchedDatabasePath };
    }

    const folderTree =
      databasesQuery.data.folders.length > 0
        ? databasesQuery.data.folders
        : deriveRecordDatabaseFolders(databases);
    const flatFolders = flattenRecordDatabaseFolders(folderTree);
    for (const folder of flatFolders) {
      if (folder.path.trim().toLowerCase() === normalizedSplat) {
        return { kind: "folder" as const, prefix: folder.path };
      }
    }

    return { kind: "not_found" as const };
  }, [databasesQuery.data, normalizedSplat]);

  usePageContentReady(
    isQueryViewSettled(queryView.kind),
    null,
    {
      enabled: Boolean(
        selectedCompanyId
        && normalizedSplat
        && resolution?.kind !== "database"
        && resolution?.kind !== "folder",
      ),
    },
  );

  useEffect(() => {
    if (resolution?.kind === "not_found") {
      setBreadcrumbs([
        { label: "Databases", href: "/records" },
        { label: normalizedSplat },
      ]);
    }
  }, [normalizedSplat, resolution?.kind, setBreadcrumbs]);

  if (!normalizedSplat) {
    return <Navigate to="/records" replace />;
  }

  if (databasesQuery.isLoading || queryView.kind === "reconnecting") {
    return (
      <div className="space-y-4">
        <Skeleton className="h-7 w-56" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  if (queryView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={databasesQuery.error}
        action="resolve record database path"
        onRetry={queryView.retry}
        retrying={queryView.isFetching}
      />
    );
  }

  if (resolution?.kind === "database") {
    return <RecordDatabaseDetail key={resolution.path} databasePath={resolution.path} />;
  }

  if (resolution?.kind === "folder") {
    return <RecordDatabases folderPrefix={resolution.prefix} />;
  }

  return (
    <div className={cn("space-y-4 py-8", ANALYTICS_WORK_CONTENT_CLASS)}>
      <EmptyState
        icon={Database}
        title="Database or folder not found"
        message={`No active record database or folder exists at "${normalizedSplat}".`}
        description="Check the slash-path or return to Databases to browse folders and create a new database."
      />
      <div className="flex justify-center">
        <Button asChild variant="outline">
          <Link to="/records">
            <ArrowLeft className="size-4" />
            Back to Databases
          </Link>
        </Button>
      </div>
    </div>
  );
}
