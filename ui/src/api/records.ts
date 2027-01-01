import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  BatchHydrateCompanyRecordsDto,
  BatchHydrateCompanyRecordsResponse,
  CompanyRecordDetail,
  CreateCompanyRecordDto,
  CreateRecordColumnDto,
  CreateRecordDatabaseDto,
  CreateRecordViewDto,
  ExportRecordDatabaseDto,
  IssueLinkedRecordSummary,
  LinkRecordIssueDto,
  ListCompanyRecordsQueryDto,
  ListRecordDatabasesResponse,
  ListRecordDocumentRevisionsResponse,
  ListRecordHistoryResponse,
  ModifyRecordRelationsDto,
  PutRecordDatabaseFolderPermissionsDto,
  PutRecordDatabasePermissionsDto,
  PutRecordDocumentBodyDto,
  PutRecordDocumentBodyResponse,
  QueryCompanyRecordsDto,
  QueryCompanyRecordsResponse,
  RecordAttachmentMetadata,
  RecordChangeActorType,
  RecordChangeEventKind,
  RecordColumn,
  RecordDatabaseDetail,
  RecordDatabaseFolderPermissionsResponse,
  RecordDatabasePermissionsResponse,
  RecordDocumentRevisionSummary,
  RecordHydratedAttachment,
  RecordIssueLinkRelationship,
  RecordView,
  RenameRecordDatabaseFolderDto,
  RenameRecordDatabaseFolderResponse,
  RestoreRecordDocumentRevisionDto,
  RestoreRecordDocumentRevisionResponse,
  UpdateCompanyRecordDto,
  UpdateRecordAttachmentMetadataDto,
  UpdateRecordAttachmentMetadataResponse,
  UpdateRecordColumnDto,
  UpdateRecordDatabaseDto,
  UpdateRecordViewDto,
  UploadRecordAttachmentResponse,
  UpsertCompanyRecordDto,
  UpsertCompanyRecordResponse,
} from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { ApiError, api, requestResponse, type RequestOptions } from "./client";
import { describeError } from "./errors";

export interface ListRecordDatabasesParams {
  prefix?: string;
  includeArchived?: boolean;
}

export interface GetRecordDatabaseParams {
  includeArchivedColumns?: boolean;
}

export interface AddRecordColumnResponse {
  column: RecordColumn;
  pairedColumn: RecordColumn | null;
  database: RecordDatabaseDetail;
}

export interface UpdateRecordColumnResponse {
  column: RecordColumn;
  database: RecordDatabaseDetail;
}

export interface ExportRecordDatabaseResponse {
  blob: Blob;
  filename: string;
  recordCount: number | null;
  skippedAttachments: number;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // fall through to ascii filename
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quotedMatch?.[1]) return quotedMatch[1];
  const bareMatch = /filename\s*=\s*([^;\s]+)/i.exec(header);
  return bareMatch?.[1] ?? null;
}

function buildQueryString(
  entries: ReadonlyArray<readonly [string, string | number | boolean | null | undefined]>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

function pickRequestOptions(options?: RequestOptions): RequestOptions | undefined {
  if (!options) return undefined;
  const picked: RequestOptions = {};
  if (options.fresh !== undefined) picked.fresh = options.fresh;
  if (options.timeoutMs !== undefined) picked.timeoutMs = options.timeoutMs;
  if (options.signal !== undefined) picked.signal = options.signal;
  if (options.headers !== undefined) picked.headers = options.headers;
  if (options.cache !== undefined) picked.cache = options.cache;
  return Object.keys(picked).length > 0 ? picked : undefined;
}

/**
 * REST client for Paperclip Record Databases & Records.
 * backend REST APIs remain active for agents even when the experimental UI toggle is off).
 * Always encodes `dbRef`, `colRef`, and `recordId` path segments so slash-path
 * database identifiers like `aeo/competitors` travel safely in URL segments.
 */
export const recordsApi = {
  listDatabases: (
    companyId: string,
    params?: ListRecordDatabasesParams & RequestOptions,
  ) => {
    const query = buildQueryString([
      ["prefix", params?.prefix],
      ["includeArchived", params?.includeArchived],
    ]);
    return api.get<ListRecordDatabasesResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases${query}`,
      pickRequestOptions(params),
    );
  },

  createDatabase: (companyId: string, body: CreateRecordDatabaseDto) =>
    api.post<RecordDatabaseDetail>(
      `/companies/${encodeURIComponent(companyId)}/record-databases`,
      body,
    ),

  renameFolder: (companyId: string, body: RenameRecordDatabaseFolderDto) =>
    api.post<RenameRecordDatabaseFolderResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/folders/rename`,
      body,
    ),

  getFolderPermissions: (companyId: string, prefix: string) =>
    api.get<RecordDatabaseFolderPermissionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/folders/permissions${buildQueryString([["prefix", prefix]])}`,
    ),

  putFolderPermissions: (
    companyId: string,
    body: PutRecordDatabaseFolderPermissionsDto,
  ) =>
    api.put<RecordDatabaseFolderPermissionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/folders/permissions`,
      body,
    ),

  getDatabase: (
    companyId: string,
    dbRef: string,
    params?: GetRecordDatabaseParams & RequestOptions,
  ) => {
    const query = buildQueryString([
      ["includeArchivedColumns", params?.includeArchivedColumns],
    ]);
    return api.get<RecordDatabaseDetail>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}${query}`,
      pickRequestOptions(params),
    );
  },

  updateDatabase: (companyId: string, dbRef: string, body: UpdateRecordDatabaseDto) =>
    api.patch<RecordDatabaseDetail>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}`,
      body,
    ),

  exportDatabase: async (
    companyId: string,
    dbRef: string,
    body: ExportRecordDatabaseDto,
    options?: Pick<RequestOptions, "signal">,
  ): Promise<ExportRecordDatabaseResponse> => {
    const res = await requestResponse(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/export`,
      {
        method: "POST",
        body: JSON.stringify(body),
        signal: options?.signal,
      },
    );
    const blob = await res.blob();
    const fallbackExt =
      body.format === "csv" ? "csv" : body.format === "json" ? "json" : "zip";
    const filename =
      parseContentDispositionFilename(res.headers.get("Content-Disposition")) ??
      `database.${fallbackExt}`;
    const rawCount = res.headers.get("X-Export-Record-Count");
    const rawSkipped = res.headers.get("X-Export-Skipped-Attachments");
    const parsedCount = rawCount !== null ? Number(rawCount) : Number.NaN;
    const parsedSkipped = rawSkipped !== null ? Number(rawSkipped) : 0;
    return {
      blob,
      filename,
      recordCount: Number.isFinite(parsedCount) ? parsedCount : null,
      skippedAttachments: Number.isFinite(parsedSkipped) ? parsedSkipped : 0,
    };
  },

  addColumn: (companyId: string, dbRef: string, body: CreateRecordColumnDto) =>
    api.post<AddRecordColumnResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/columns`,
      body,
    ),

  updateColumn: (
    companyId: string,
    dbRef: string,
    colRef: string,
    body: UpdateRecordColumnDto,
  ) =>
    api.patch<UpdateRecordColumnResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/columns/${encodeURIComponent(colRef)}`,
      body,
    ),

  listViews: (companyId: string, dbRef: string) =>
    api.get<{ views: RecordView[] }>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/views`,
    ),

  createView: (companyId: string, dbRef: string, body: CreateRecordViewDto) =>
    api.post<RecordView>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/views`,
      body,
    ),

  updateView: (
    companyId: string,
    dbRef: string,
    viewId: string,
    body: UpdateRecordViewDto,
  ) =>
    api.patch<RecordView>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/views/${encodeURIComponent(viewId)}`,
      body,
    ),

  deleteView: (companyId: string, dbRef: string, viewId: string) =>
    api.delete<{ deleted: boolean; id: string }>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/views/${encodeURIComponent(viewId)}`,
    ),

  getPermissions: (companyId: string, dbRef: string) =>
    api.get<RecordDatabasePermissionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/permissions`,
    ),

  putPermissions: (
    companyId: string,
    dbRef: string,
    body: PutRecordDatabasePermissionsDto,
  ) =>
    api.put<RecordDatabasePermissionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/permissions`,
      body,
    ),

  listRecords: (
    companyId: string,
    dbRef: string,
    params?: ListCompanyRecordsQueryDto & RequestOptions,
  ) => {
    const query = buildQueryString([
      ["q", params?.q],
      ["search", params?.search],
      ["status", params?.status],
      ["includeBody", params?.includeBody],
      ["includeArchived", params?.includeArchived],
      ["limit", params?.limit],
      ["cursor", params?.cursor],
    ]);
    return api.get<QueryCompanyRecordsResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/records${query}`,
      pickRequestOptions(params),
    );
  },

  queryRecords: (
    companyId: string,
    dbRef: string,
    body: QueryCompanyRecordsDto,
    options?: RequestOptions,
  ) =>
    api.post<QueryCompanyRecordsResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/records/query`,
      body,
      options,
    ),

  createRecord: (companyId: string, dbRef: string, body: CreateCompanyRecordDto) =>
    api.post<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/records`,
      body,
    ),

  upsertRecord: (companyId: string, dbRef: string, body: UpsertCompanyRecordDto) =>
    api.post<UpsertCompanyRecordResponse>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/records/upsert`,
      body,
    ),

  getRecordByRef: (
    companyId: string,
    dbRef: string,
    recordRef: string,
    opts?: { includeArchived?: boolean },
  ) => {
    const query = buildQueryString([["includeArchived", opts?.includeArchived]]);
    return api.get<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}/records/${encodeURIComponent(recordRef)}${query}`,
    );
  },

  getRecord: (
    companyId: string,
    recordId: string,
    opts?: { includeArchived?: boolean } & RequestOptions,
  ) => {
    const query = buildQueryString([
      ["includeArchived", opts?.includeArchived ?? true],
    ]);
    return api.get<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}${query}`,
      pickRequestOptions(opts),
    );
  },

  batchHydrate: (
    companyId: string,
    body: BatchHydrateCompanyRecordsDto,
    options?: RequestOptions,
  ) =>
    api.post<BatchHydrateCompanyRecordsResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/batch-hydrate`,
      body,
      options,
    ),

  updateRecord: (companyId: string, recordId: string, body: UpdateCompanyRecordDto) =>
    api.patch<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}`,
      body,
    ),

  putDocumentBody: (companyId: string, recordId: string, body: PutRecordDocumentBodyDto) =>
    api.put<PutRecordDocumentBodyResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/document`,
      body,
    ),

  listDocumentRevisions: (
    companyId: string,
    recordId: string,
    opts?: { includeBody?: boolean; limit?: number; cursor?: string } & RequestOptions,
  ) => {
    const query = buildQueryString([
      ["includeBody", opts?.includeBody],
      ["limit", opts?.limit],
      ["cursor", opts?.cursor],
    ]);
    return api.get<ListRecordDocumentRevisionsResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/document/revisions${query}`,
      pickRequestOptions(opts),
    );
  },

  getDocumentRevision: (
    companyId: string,
    recordId: string,
    revisionId: string,
    opts?: RequestOptions,
  ) =>
    api.get<RecordDocumentRevisionSummary>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/document/revisions/${encodeURIComponent(revisionId)}`,
      pickRequestOptions(opts),
    ),

  restoreDocumentRevision: (
    companyId: string,
    recordId: string,
    revisionId: string,
    body?: RestoreRecordDocumentRevisionDto,
  ) =>
    api.post<RestoreRecordDocumentRevisionResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/document/revisions/${encodeURIComponent(revisionId)}/restore`,
      body ?? {},
    ),

  listHistory: (
    companyId: string,
    recordId: string,
    opts?: {
      kind?: RecordChangeEventKind;
      columnId?: string;
      actorType?: RecordChangeActorType;
      limit?: number;
      cursor?: string;
    } & RequestOptions,
  ) => {
    const query = buildQueryString([
      ["kind", opts?.kind],
      ["columnId", opts?.columnId],
      ["actorType", opts?.actorType],
      ["limit", opts?.limit],
      ["cursor", opts?.cursor],
    ]);
    return api.get<ListRecordHistoryResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/history${query}`,
      pickRequestOptions(opts),
    );
  },

  linkRelations: (companyId: string, recordId: string, body: ModifyRecordRelationsDto) =>
    api.post<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/relations`,
      body,
    ),

  unlinkRelations: (companyId: string, recordId: string, body: ModifyRecordRelationsDto) =>
    api.deleteWithBody<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/relations`,
      body,
    ),

  linkTask: (companyId: string, recordId: string, body: LinkRecordIssueDto) =>
    api.post<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/issues`,
      body,
    ),

  unlinkTask: (companyId: string, recordId: string, issueId: string) =>
    api.delete<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/issues/${encodeURIComponent(issueId)}`,
    ),

  uploadAttachment: async (
    companyId: string,
    recordId: string,
    file: File,
    opts?: {
      column?: string;
      metadata?: RecordAttachmentMetadata;
      expectedGeneration?: number;
    },
  ) => {
    const buffer = await file.arrayBuffer();
    const safeFile = new File([buffer], file.name, { type: file.type });
    const form = new FormData();
    form.append("file", safeFile);
    if (opts?.column && opts.column.trim().length > 0) {
      form.append("column", opts.column.trim());
    }
    if (opts?.metadata !== undefined) {
      form.append("metadata", JSON.stringify(opts.metadata));
    }
    if (opts?.expectedGeneration !== undefined) {
      form.append("expectedGeneration", String(opts.expectedGeneration));
    }
    return api.postForm<UploadRecordAttachmentResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/attachments`,
      form,
    );
  },

  updateAttachmentMetadata: (
    companyId: string,
    recordId: string,
    attachmentId: string,
    body: UpdateRecordAttachmentMetadataDto,
  ) =>
    api.patch<UpdateRecordAttachmentMetadataResponse>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/attachments/${encodeURIComponent(attachmentId)}`,
      body,
    ),

  removeAttachment: (
    companyId: string,
    recordId: string,
    assetId: string,
    opts?: {
      column?: string;
      expectedGeneration?: number;
    },
  ) => {
    const query = buildQueryString([
      ["column", opts?.column],
      ["expectedGeneration", opts?.expectedGeneration],
    ]);
    return api.delete<CompanyRecordDetail>(
      `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}/attachments/${encodeURIComponent(assetId)}${query}`,
    );
  },

  listForTask: (issueId: string) =>
    api.get<{ records: IssueLinkedRecordSummary[] }>(
      `/issues/${encodeURIComponent(issueId)}/records`,
    ),
};

export function useRecordDetailMutations({
  companyId,
  record,
  onArchivedChange,
}: {
  companyId: string;
  record: CompanyRecordDetail | null | undefined;
  onArchivedChange?: (archived: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState(false);

  const syncUpdatedRecord = async (updated: CompanyRecordDetail) => {
    setError(null);
    setConflictError(false);
    queryClient.setQueryData(
      queryKeys.records.detail(companyId, updated.id),
      updated,
    );
    await queryClient.invalidateQueries({
      queryKey: queryKeys.records.all(companyId),
    });
  };

  const handleMutationError = (err: unknown) => {
    if (err instanceof ApiError && err.status === 409) {
      setConflictError(true);
      setError(
        "This record was updated by another user or agent. Reload the latest version before editing again.",
      );
      return;
    }
    setConflictError(false);
    setError(describeError(err).body);
  };

  const updateRecordMutation = useMutation({
    mutationFn: (patch: {
      title?: string;
      recordKey?: string | null;
      properties?: Record<string, unknown>;
      archived?: boolean;
    }) =>
      recordsApi.updateRecord(companyId, record!.id, {
        ...patch,
        expectedGeneration: record?.generation,
      }),
    onSuccess: async (updated, variables) => {
      await syncUpdatedRecord(updated);
      if (variables.archived !== undefined) {
        onArchivedChange?.(variables.archived);
      }
    },
    onError: handleMutationError,
  });

  const linkRelationMutation = useMutation({
    mutationFn: ({ column, targetId }: { column: string; targetId: string }) =>
      recordsApi.linkRelations(companyId, record!.id, {
        column,
        targetRecords: [targetId],
        expectedGeneration: record?.generation,
      }),
    onSuccess: syncUpdatedRecord,
    onError: handleMutationError,
  });

  const unlinkRelationMutation = useMutation({
    mutationFn: ({ column, targetId }: { column: string; targetId: string }) =>
      recordsApi.unlinkRelations(companyId, record!.id, {
        column,
        targetRecords: [targetId],
        expectedGeneration: record?.generation,
      }),
    onSuccess: syncUpdatedRecord,
    onError: handleMutationError,
  });

  const linkTaskMutation = useMutation({
    mutationFn: ({
      issueId,
      relationship,
    }: {
      issueId: string;
      relationship: RecordIssueLinkRelationship;
    }) =>
      recordsApi.linkTask(companyId, record!.id, {
        issueId,
        relationship,
      }),
    onSuccess: syncUpdatedRecord,
    onError: handleMutationError,
  });

  const unlinkTaskMutation = useMutation({
    mutationFn: (issueId: string) =>
      recordsApi.unlinkTask(companyId, record!.id, issueId),
    onSuccess: syncUpdatedRecord,
    onError: handleMutationError,
  });

  const putDocumentMutation = useMutation({
    mutationFn: ({
      body,
      changeSummary,
    }: {
      body: string;
      changeSummary: string | null;
    }) =>
      recordsApi.putDocumentBody(companyId, record!.id, {
        body,
        changeSummary,
        expectedGeneration: record?.generation,
      }),
    onSuccess: async (result) => {
      await syncUpdatedRecord(result.record);
    },
    onError: handleMutationError,
  });

  const restoreDocumentRevisionMutation = useMutation({
    mutationFn: (revisionId: string) =>
      recordsApi.restoreDocumentRevision(companyId, record!.id, revisionId, {
        expectedGeneration: record?.generation,
      }),
    onSuccess: async (result) => {
      await syncUpdatedRecord(result.record);
    },
    onError: handleMutationError,
  });

  const uploadPropertyFilesMutation = useMutation({
    mutationFn: async ({
      columnKey,
      files,
    }: {
      columnKey: string;
      files: File[];
    }) => {
      let currentGen = record?.generation;
      let latestRecord = record!;
      let uploadedAny = false;
      try {
        for (const file of files) {
          const res = await recordsApi.uploadAttachment(companyId, latestRecord.id, file, {
            column: columnKey,
            expectedGeneration: currentGen,
          });
          latestRecord = res.record;
          currentGen = latestRecord.generation;
          uploadedAny = true;
        }
        return latestRecord;
      } catch (err) {
        if (uploadedAny) {
          await syncUpdatedRecord(latestRecord);
        }
        throw err;
      }
    },
    onSuccess: syncUpdatedRecord,
    onError: handleMutationError,
  });

  const removeAttachmentMutation = useMutation({
    mutationFn: ({
      assetId,
      columnKey,
    }: {
      assetId: string;
      columnKey?: string;
    }) =>
      recordsApi.removeAttachment(companyId, record!.id, assetId, {
        column: columnKey,
        expectedGeneration: columnKey ? record?.generation : undefined,
      }),
    onSuccess: syncUpdatedRecord,
    onError: handleMutationError,
  });

  const updateAttachmentMetadataMutation = useMutation({
    mutationFn: ({
      attachmentId,
      columnKey,
      metadata,
      merge,
      expectedGeneration,
    }: {
      attachmentId: string;
      columnKey?: string;
      metadata: RecordAttachmentMetadata;
      merge?: boolean;
      expectedGeneration?: number;
    }) =>
      recordsApi.updateAttachmentMetadata(companyId, record!.id, attachmentId, {
        metadata,
        ...(merge !== undefined ? { merge } : {}),
        ...(columnKey ? { column: columnKey } : {}),
        expectedGeneration: expectedGeneration ?? record?.generation,
      }),
    onSuccess: async (result) => {
      await syncUpdatedRecord(result.record);
    },
    onError: handleMutationError,
  });

  const uploadInlineAttachmentMutation = useMutation({
    mutationFn: async (file: File): Promise<RecordHydratedAttachment> => {
      const res = await recordsApi.uploadAttachment(companyId, record!.id, file);
      await syncUpdatedRecord(res.record);
      return res.attachment;
    },
    onError: handleMutationError,
  });

  const reloadConflict = async () => {
    setError(null);
    setConflictError(false);
    if (!record) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.records.detail(companyId, record.id),
    });
    await queryClient.invalidateQueries({
      queryKey: queryKeys.records.all(companyId),
    });
  };

  const pending =
    updateRecordMutation.isPending ||
    linkRelationMutation.isPending ||
    unlinkRelationMutation.isPending ||
    linkTaskMutation.isPending ||
    unlinkTaskMutation.isPending ||
    putDocumentMutation.isPending ||
    restoreDocumentRevisionMutation.isPending ||
    uploadPropertyFilesMutation.isPending ||
    removeAttachmentMutation.isPending ||
    updateAttachmentMetadataMutation.isPending;

  return {
    pending,
    uploadingFiles:
      uploadPropertyFilesMutation.isPending || uploadInlineAttachmentMutation.isPending,
    error,
    conflictError,
    reloadConflict,
    updateTitle: (title: string) => updateRecordMutation.mutate({ title }),
    updateRecordKey: (recordKey: string | null) =>
      updateRecordMutation.mutate({ recordKey }),
    updateProperty: (columnKey: string, nextValue: unknown) =>
      updateRecordMutation.mutate({ properties: { [columnKey]: nextValue } }),
    uploadPropertyFiles: (columnKey: string, files: File[]) =>
      uploadPropertyFilesMutation.mutateAsync({ columnKey, files }).then(() => undefined),
    removePropertyAttachment: (columnKey: string, assetId: string) =>
      removeAttachmentMutation.mutateAsync({ columnKey, assetId }).then(() => undefined),
    updatePropertyAttachmentMetadata: (
      columnKey: string,
      attachmentId: string,
      metadata: RecordAttachmentMetadata,
      expectedGeneration?: number,
    ) =>
      updateAttachmentMetadataMutation
        .mutateAsync({ columnKey, attachmentId, metadata, expectedGeneration })
        .then(() => undefined),
    uploadInlineAttachment: (file: File) =>
      uploadInlineAttachmentMutation.mutateAsync(file),
    removeInlineAttachment: (assetId: string) =>
      removeAttachmentMutation.mutateAsync({ assetId }).then(() => undefined),
    linkRelation: (column: string, targetId: string) =>
      linkRelationMutation.mutate({ column, targetId }),
    unlinkRelation: (column: string, targetId: string) =>
      unlinkRelationMutation.mutate({ column, targetId }),
    linkTask: (issueId: string, relationship: RecordIssueLinkRelationship) =>
      linkTaskMutation.mutate({ issueId, relationship }),
    unlinkTask: (issueId: string) => unlinkTaskMutation.mutate(issueId),
    saveDocumentBody: (body: string, changeSummary: string | null) =>
      putDocumentMutation.mutateAsync({ body, changeSummary }).then(() => undefined),
    restoreDocumentRevision: (revisionId: string) =>
      restoreDocumentRevisionMutation.mutateAsync(revisionId).then(() => undefined),
    toggleArchive: (archived: boolean) =>
      updateRecordMutation.mutate({ archived }),
  };
}
