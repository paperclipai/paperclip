import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { recordsApi, useRecordDetailMutations } from "@/api/records";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { Skeleton } from "@/components/ui/skeleton";
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import {
  recordAgentsDirectoryQueryOptions,
  recordDatabaseQueryOptions,
  recordMembersDirectoryQueryOptions,
} from "@/pages/records/records-queries";

export function TaskRecordPanel({
  companyId,
  recordId,
}: {
  companyId: string;
  recordId: string;
}) {
  const recordQuery = useQuery({
    queryKey: queryKeys.records.detail(companyId, recordId),
    queryFn: () => recordsApi.getRecord(companyId, recordId),
    enabled: Boolean(companyId && recordId),
  });
  const queryView = useQueryView(recordQuery);
  const record = recordQuery.data;

  const databaseRef = record?.databasePath ?? record?.databaseId ?? "";
  const databaseQuery = useQuery(
    recordDatabaseQueryOptions(companyId, databaseRef, {
      enabled: Boolean(companyId && databaseRef),
    }),
  );
  const databaseQueryView = useQueryView(databaseQuery);
  const agentsQuery = useQuery(recordAgentsDirectoryQueryOptions(companyId));
  const agentsQueryView = useQueryView(agentsQuery);
  const membersQuery = useQuery(recordMembersDirectoryQueryOptions(companyId));
  const membersQueryView = useQueryView(membersQuery);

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

  const mutations = useRecordDetailMutations({
    companyId,
    record,
  });

  if (recordQuery.isLoading || queryView.kind === "reconnecting") {
    return (
      <div className="space-y-4" role="status" aria-label="Loading record">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  if (queryView.kind === "error") {
    if (queryView.errorKind === "not_found") {
      return (
        <div className="py-8 text-sm text-muted-foreground" role="status">
          Record no longer available.
        </div>
      );
    }
    if (queryView.errorKind === "forbidden") {
      return (
        <div className="py-8 text-sm text-muted-foreground" role="alert">
          You do not have access to this record.
        </div>
      );
    }
    return (
      <div className="py-6">
        <QueryErrorState
          size="panel"
          error={recordQuery.error}
          action="load record details"
          onRetry={queryView.retry}
          retrying={queryView.isFetching}
        />
      </div>
    );
  }

  if (!record) {
    return (
      <div className="py-8 text-sm text-muted-foreground" role="status">
        Record no longer available.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {databaseQueryView.kind === "error" ? (
        <QueryErrorState
          size="inline"
          error={databaseQuery.error}
          action="load database fields"
          onRetry={databaseQueryView.retry}
          retrying={databaseQueryView.isFetching}
        />
      ) : null}
      {agentsQueryView.kind === "error" ? (
        <QueryErrorState
          size="inline"
          error={agentsQuery.error}
          action="load agents"
          onRetry={agentsQueryView.retry}
          retrying={agentsQueryView.isFetching}
        />
      ) : null}
      {membersQueryView.kind === "error" ? (
        <QueryErrorState
          size="inline"
          error={membersQuery.error}
          action="load company members"
          onRetry={membersQueryView.retry}
          retrying={membersQueryView.isFetching}
        />
      ) : null}
      <RecordDetailContent
        mode="drawer"
        companyId={companyId}
        record={record}
        database={databaseQuery.data ?? null}
        databaseLoading={databaseQuery.isLoading}
        columns={databaseQuery.data?.columns ?? []}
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
        onUpdatePropertyAttachmentMetadata={(_rec, colKey, attachmentId, metadata, expectedGeneration) =>
          mutations.updatePropertyAttachmentMetadata(colKey, attachmentId, metadata, expectedGeneration)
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
