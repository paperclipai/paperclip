import { useEffect, useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Database } from "lucide-react";
import {
  deriveRecordDatabaseFolders,
  flattenRecordDatabaseFolders,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { recordsApi, useRecordDetailMutations } from "@/api/records";
import { CompanyHomeRedirect } from "@/components/CompanyHomeRedirect";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { buildRecordBreadcrumbs } from "@/components/records/record-utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { Link, Navigate, Outlet, useParams } from "@/lib/router";
import { RecordDatabaseDetail } from "./RecordDatabaseDetail";
import { RecordDatabases } from "./RecordDatabases";

export function RecordsExperimentalGate({ children }: { children?: ReactNode }) {
  const { data: experimentalSettings, isFetched } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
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
    queryFn: () => recordsApi.getRecord(selectedCompanyId!, recordId!),
    enabled: Boolean(selectedCompanyId && recordId),
  });
  const recordView = useQueryView(recordQuery);

  const dbRef = recordQuery.data?.databasePath ?? recordQuery.data?.databaseId ?? "";
  const databaseQuery = useQuery({
    queryKey: queryKeys.records.database(selectedCompanyId ?? "", dbRef),
    queryFn: () => recordsApi.getDatabase(selectedCompanyId!, dbRef),
    enabled: Boolean(selectedCompanyId && dbRef),
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? "__none__"),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const membersQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId ?? "__none__"),
    queryFn: () => accessApi.listUserDirectory(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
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
      <div className="mx-auto max-w-3xl space-y-4">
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
    <div className="mx-auto max-w-3xl space-y-5 pb-20 md:pb-10">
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
    queryFn: () => recordsApi.listDatabases(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId && normalizedSplat),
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
