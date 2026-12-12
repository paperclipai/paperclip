import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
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
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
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
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate } from "@/lib/router";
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
    queryFn: () => recordsApi.listDatabases(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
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
                    <th className="px-3.5 py-2.5 text-right font-medium">Updated</th>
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
                    const canArchive = db.effectivePermissions?.delete !== false;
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
                        <td className="px-3.5 py-2.5 text-right align-middle font-mono text-xs text-muted-foreground whitespace-nowrap">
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
                                className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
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
