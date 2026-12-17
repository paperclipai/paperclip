import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Database,
  Globe,
  Lock,
  MoreHorizontal,
  Pencil,
  Search,
  Trash2,
  Users,
} from "lucide-react";
import {
  deriveRecordDatabaseFolders,
  flattenRecordDatabaseFolders,
  matchesRecordDatabasePrefix,
  type RecordDatabase,
  type RecordDatabaseAccessMode,
  type UpdateRecordDatabaseDto,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { recordsApi, useRecordDetailMutations } from "@/api/records";
import { CompanyHomeRedirect } from "@/components/CompanyHomeRedirect";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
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
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { Link, Navigate, Outlet, useNavigate, useParams } from "@/lib/router";
import { formatNumber, relativeTime } from "@/lib/utils";
import {
  DatabaseShareDialog,
  OpenDatabaseConfirmDialog,
  permissionRowToGrantDto,
} from "@/components/records/DatabaseShareDialog";
import { EditDatabaseDialog, RenameFolderDialog } from "@/components/records/RecordDatabaseDialogs";
import {
  RecordFolderTreeRail,
  RecordHorizontalScrollArea,
} from "@/components/records/RecordPrimitives";
import { buildRecordBreadcrumbs } from "@/components/records/record-utils";
import { RecordDatabaseDetail } from "./RecordDatabaseDetail";

const RECORD_DATABASES_STALE_TIME_MS = 60_000;
const RECORD_DETAIL_STALE_TIME_MS = 30_000;
const EXPERIMENTAL_SETTINGS_STALE_TIME_MS = 60_000;

export interface RecordDatabasesProps {
  folderPrefix?: string | null;
}

export function RecordDatabases({ folderPrefix = null }: RecordDatabasesProps) {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState("");
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
  const [editingDatabase, setEditingDatabase] = useState<RecordDatabase | null>(null);
  const [sharingDatabase, setSharingDatabase] = useState<RecordDatabase | null>(null);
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

  const databasesQuery = useQuery({
    queryKey: queryKeys.records.databases(selectedCompanyId ?? ""),
    queryFn: ({ signal }) => recordsApi.listDatabases(selectedCompanyId!, undefined, { signal }),
    enabled: Boolean(selectedCompanyId),
    staleTime: RECORD_DATABASES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const queryView = useQueryView(databasesQuery);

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

  const existingPaths = useMemo(
    () => allDatabases.map((db) => db.path),
    [allDatabases],
  );

  const filteredDatabases = useMemo(() => {
    const query = search.trim().toLowerCase();
    const subtreeFilter = normalizedFolder ? `${normalizedFolder}/` : null;

    return allDatabases
      .filter((db) => {
        if (subtreeFilter && !matchesRecordDatabasePrefix(db.path, subtreeFilter)) {
          return false;
        }
        if (!query) return true;
        return (
          db.name.toLowerCase().includes(query) ||
          db.path.toLowerCase().includes(query) ||
          (db.description?.toLowerCase().includes(query) ?? false)
        );
      })
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [allDatabases, normalizedFolder, search]);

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
    <div className="space-y-5 pb-16 md:pb-8">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold text-foreground">
          {normalizedFolder ? normalizedFolder.split("/").pop() : "Databases"}
        </h1>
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
        />

        <div className="min-w-0 flex-1 space-y-3">
          <div className="relative min-w-0 sm:max-w-sm">
            <Search
              className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                normalizedFolder
                  ? `Search in ${normalizedFolder}…`
                  : "Search databases…"
              }
              aria-label="Search databases"
              className="pl-8"
            />
          </div>

          {allDatabases.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-8">
              <EmptyState
                icon={Database}
                title="No databases yet"
                message="Databases appear here when agents create them."
              />
            </div>
          ) : filteredDatabases.length === 0 ? (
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
                  {filteredDatabases.map((db) => {
                    const recCount = db.recordCount ?? 0;
                    const isPrivate = db.accessMode === "restricted";
                    const canManage = db.effectivePermissions?.manage_schema !== false;
                    const canArchive = canManage;
                    return (
                      <tr
                        key={db.id}
                        className="group transition-colors hover:bg-muted/40"
                      >
                        <td className="px-3.5 py-2.5 align-middle">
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
                            <DropdownMenuContent align="end">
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

export function RecordsExperimentalGate({ children }: { children?: ReactNode }) {
  const { data: experimentalSettings, isFetched } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: ({ signal }) => instanceSettingsApi.getExperimental({ signal }),
    staleTime: EXPERIMENTAL_SETTINGS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  if (!isFetched) return null;
  if (experimentalSettings?.enableRecords !== true) {
    return <CompanyHomeRedirect />;
  }
  return children !== undefined ? <>{children}</> : <Outlet />;
}

export function RecordDetail() {
  const { recordId } = useParams<{ recordId?: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  const recordQuery = useQuery({
    queryKey: queryKeys.records.detail(selectedCompanyId ?? "", recordId ?? ""),
    queryFn: ({ signal }) =>
      recordsApi.getRecord(selectedCompanyId!, recordId!, undefined, { signal }),
    enabled: Boolean(selectedCompanyId && recordId),
    staleTime: RECORD_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const recordView = useQueryView(recordQuery);

  const dbRef = recordQuery.data?.databasePath ?? recordQuery.data?.databaseId ?? "";
  const databaseQuery = useQuery({
    queryKey: queryKeys.records.database(selectedCompanyId ?? "", dbRef),
    queryFn: ({ signal }) =>
      recordsApi.getDatabase(selectedCompanyId!, dbRef, undefined, { signal }),
    enabled: Boolean(selectedCompanyId && dbRef),
    staleTime: RECORD_DATABASES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? "__none__"),
    queryFn: ({ signal }) => agentsApi.list(selectedCompanyId!, { signal }),
    enabled: Boolean(selectedCompanyId),
    staleTime: RECORD_DATABASES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const membersQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId ?? "__none__"),
    queryFn: ({ signal }) => accessApi.listUserDirectory(selectedCompanyId!, { signal }),
    enabled: Boolean(selectedCompanyId),
    staleTime: RECORD_DATABASES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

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
    <div className="pb-20 md:pb-10">
      <RecordDetailContent
        mode="page"
        companyId={selectedCompanyId!}
        record={record}
        database={database}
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

  const databasesQuery = useQuery({
    queryKey: queryKeys.records.databases(selectedCompanyId ?? ""),
    queryFn: ({ signal }) => recordsApi.listDatabases(selectedCompanyId!, undefined, { signal }),
    enabled: Boolean(selectedCompanyId && normalizedSplat),
    staleTime: RECORD_DATABASES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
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
    return <RecordDatabaseDetail databasePath={resolution.path} />;
  }

  if (resolution?.kind === "folder") {
    return <RecordDatabases folderPrefix={resolution.prefix} />;
  }

  return (
    <div className="space-y-4 py-8">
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
