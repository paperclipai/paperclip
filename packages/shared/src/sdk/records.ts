import type {
  CompanyRecordDetail,
  CreateCompanyRecordDto,
  CreateRecordColumnDto,
  CreateRecordDatabaseDto,
  CreateRecordViewDto,
  IssueLinkedRecordSummary,
  LinkRecordIssueDto,
  ListCompanyRecordsQueryDto,
  ListRecordDatabasesResponse,
  ModifyRecordRelationsDto,
  PutRecordDatabasePermissionsDto,
  PutRecordDocumentBodyDto,
  PutRecordDocumentBodyResponse,
  QueryCompanyRecordsDto,
  QueryCompanyRecordsResponse,
  RecordDatabaseDetail,
  RecordDatabasePermissionsResponse,
  RecordView,
  RenameRecordDatabaseFolderDto,
  RenameRecordDatabaseFolderResponse,
  UpdateCompanyRecordDto,
  UpdateRecordColumnDto,
  UpdateRecordDatabaseDto,
  UpdateRecordViewDto,
  UploadRecordAttachmentResponse,
  UpsertCompanyRecordDto,
  UpsertCompanyRecordResponse,
} from "../types/records.js";
import type {
  AddRecordColumnResponse,
  ListRecordDatabasesSdkOptions,
  PaperclipRecordsHandle,
  UpdateRecordColumnResponse,
} from "./types.js";

export interface RecordsClientDeps {
  resolveCompanyId: () => Promise<string>;
  requestJson: <T>(path: string, init?: RequestInit) => Promise<T>;
}

function encodeRef(ref: string): string {
  return encodeURIComponent(ref.trim());
}

export function createRecordsClient(deps: RecordsClientDeps): PaperclipRecordsHandle {
  const { resolveCompanyId, requestJson } = deps;

  return {
    databases: {
      async list(prefixOrOpts?: string | ListRecordDatabasesSdkOptions) {
        const companyId = await resolveCompanyId();
        const opts: ListRecordDatabasesSdkOptions =
          typeof prefixOrOpts === "string"
            ? { prefix: prefixOrOpts }
            : (prefixOrOpts ?? {});
        const params = new URLSearchParams();
        if (opts.prefix !== undefined && opts.prefix.trim().length > 0) {
          params.set("prefix", opts.prefix.trim());
        }
        if (opts.includeArchived !== undefined) {
          params.set("includeArchived", String(opts.includeArchived));
        }
        const qs = params.toString();
        return requestJson<ListRecordDatabasesResponse>(
          `/api/companies/${encodeRef(companyId)}/record-databases${qs ? `?${qs}` : ""}`,
          { method: "GET" },
        );
      },

      async create(input: CreateRecordDatabaseDto) {
        const companyId = await resolveCompanyId();
        return requestJson<RecordDatabaseDetail>(
          `/api/companies/${encodeRef(companyId)}/record-databases`,
          {
            method: "POST",
            body: JSON.stringify(input),
          },
        );
      },

      async get(dbRef: string, opts?: { includeArchivedColumns?: boolean }) {
        const companyId = await resolveCompanyId();
        const params = new URLSearchParams();
        if (opts?.includeArchivedColumns !== undefined) {
          params.set("includeArchivedColumns", String(opts.includeArchivedColumns));
        }
        const qs = params.toString();
        return requestJson<RecordDatabaseDetail>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}${qs ? `?${qs}` : ""}`,
          { method: "GET" },
        );
      },

      async update(dbRef: string, input: UpdateRecordDatabaseDto) {
        const companyId = await resolveCompanyId();
        return requestJson<RecordDatabaseDetail>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}`,
          {
            method: "PATCH",
            body: JSON.stringify(input),
          },
        );
      },

      async renameFolder(
        fromPrefixOrInput: string | RenameRecordDatabaseFolderDto,
        toPrefix?: string,
      ) {
        const companyId = await resolveCompanyId();
        const payload: RenameRecordDatabaseFolderDto =
          typeof fromPrefixOrInput === "string"
            ? { fromPrefix: fromPrefixOrInput, toPrefix: toPrefix ?? "" }
            : fromPrefixOrInput;
        return requestJson<RenameRecordDatabaseFolderResponse>(
          `/api/companies/${encodeRef(companyId)}/record-databases/folders/rename`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        );
      },

      async addColumn(dbRef: string, input: CreateRecordColumnDto) {
        const companyId = await resolveCompanyId();
        return requestJson<AddRecordColumnResponse>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/columns`,
          {
            method: "POST",
            body: JSON.stringify(input),
          },
        );
      },

      async updateColumn(dbRef: string, colRef: string, input: UpdateRecordColumnDto) {
        const companyId = await resolveCompanyId();
        return requestJson<UpdateRecordColumnResponse>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/columns/${encodeRef(colRef)}`,
          {
            method: "PATCH",
            body: JSON.stringify(input),
          },
        );
      },

      async listViews(dbRef: string) {
        const companyId = await resolveCompanyId();
        const res = await requestJson<{ views: RecordView[] } | RecordView[]>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/views`,
          { method: "GET" },
        );
        return Array.isArray(res) ? res : res.views;
      },

      async createView(dbRef: string, input: CreateRecordViewDto) {
        const companyId = await resolveCompanyId();
        return requestJson<RecordView>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/views`,
          {
            method: "POST",
            body: JSON.stringify(input),
          },
        );
      },

      async updateView(dbRef: string, viewId: string, input: UpdateRecordViewDto) {
        const companyId = await resolveCompanyId();
        return requestJson<RecordView>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/views/${encodeRef(viewId)}`,
          {
            method: "PATCH",
            body: JSON.stringify(input),
          },
        );
      },

      async deleteView(dbRef: string, viewId: string) {
        const companyId = await resolveCompanyId();
        return requestJson<{ deleted: boolean; id: string }>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/views/${encodeRef(viewId)}`,
          { method: "DELETE" },
        );
      },

      async getPermissions(dbRef: string) {
        const companyId = await resolveCompanyId();
        return requestJson<RecordDatabasePermissionsResponse>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/permissions`,
          { method: "GET" },
        );
      },

      async setPermissions(dbRef: string, input: PutRecordDatabasePermissionsDto) {
        const companyId = await resolveCompanyId();
        return requestJson<RecordDatabasePermissionsResponse>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/permissions`,
          {
            method: "PUT",
            body: JSON.stringify(input),
          },
        );
      },
    },

    async list(dbRef: string, query?: ListCompanyRecordsQueryDto) {
      const companyId = await resolveCompanyId();
      const params = new URLSearchParams();
      if (query?.q !== undefined && query.q.length > 0) params.set("q", query.q);
      if (query?.search !== undefined && query.search.length > 0) {
        params.set("search", query.search);
      }
      if (query?.status !== undefined && query.status.length > 0) {
        params.set("status", query.status);
      }
      if (query?.includeBody !== undefined) {
        params.set("includeBody", String(query.includeBody));
      }
      if (query?.includeArchived !== undefined) {
        params.set("includeArchived", String(query.includeArchived));
      }
      if (query?.limit !== undefined) {
        params.set("limit", String(query.limit));
      }
      if (query?.cursor !== undefined && query.cursor.length > 0) {
        params.set("cursor", query.cursor);
      }
      const qs = params.toString();
      return requestJson<QueryCompanyRecordsResponse>(
        `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/records${qs ? `?${qs}` : ""}`,
        { method: "GET" },
      );
    },

    async query(dbRef: string, input?: QueryCompanyRecordsDto) {
      const companyId = await resolveCompanyId();
      return requestJson<QueryCompanyRecordsResponse>(
        `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/records/query`,
        {
          method: "POST",
          body: JSON.stringify(input ?? {}),
        },
      );
    },

    async get(dbOrRecordId: string, recordRef?: string) {
      const companyId = await resolveCompanyId();
      if (recordRef !== undefined) {
        return requestJson<CompanyRecordDetail>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbOrRecordId)}/records/${encodeRef(recordRef)}`,
          { method: "GET" },
        );
      }
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(dbOrRecordId)}`,
        { method: "GET" },
      );
    },

    async create(dbRef: string, input: CreateCompanyRecordDto) {
      const companyId = await resolveCompanyId();
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/records`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },

    async upsert(dbRef: string, input: UpsertCompanyRecordDto) {
      const companyId = await resolveCompanyId();
      return requestJson<UpsertCompanyRecordResponse>(
        `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbRef)}/records/upsert`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },

    async update(recordId: string, input: UpdateCompanyRecordDto) {
      const companyId = await resolveCompanyId();
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}`,
        {
          method: "PATCH",
          body: JSON.stringify(input),
        },
      );
    },

    async setBody(
      recordId: string,
      bodyOrInput: string | PutRecordDocumentBodyDto,
      opts?: Omit<PutRecordDocumentBodyDto, "body">,
    ) {
      const companyId = await resolveCompanyId();
      const payload: PutRecordDocumentBodyDto =
        typeof bodyOrInput === "string"
          ? { ...(opts ?? {}), body: bodyOrInput }
          : bodyOrInput;
      return requestJson<PutRecordDocumentBodyResponse>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/document`,
        {
          method: "PUT",
          body: JSON.stringify(payload),
        },
      );
    },

    async linkRelations(recordId: string, input: ModifyRecordRelationsDto) {
      const companyId = await resolveCompanyId();
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/relations`,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },

    async unlinkRelations(recordId: string, input: ModifyRecordRelationsDto) {
      const companyId = await resolveCompanyId();
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/relations`,
        {
          method: "DELETE",
          body: JSON.stringify(input),
        },
      );
    },

    async linkTask(
      recordId: string,
      issueOrInput: string | LinkRecordIssueDto,
      opts?: Omit<LinkRecordIssueDto, "issueId">,
    ) {
      const companyId = await resolveCompanyId();
      const payload: LinkRecordIssueDto =
        typeof issueOrInput === "string"
          ? { ...(opts ?? {}), issueId: issueOrInput }
          : issueOrInput;
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/issues`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
      );
    },

    async unlinkTask(recordId: string, issueId: string) {
      const companyId = await resolveCompanyId();
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/issues/${encodeRef(issueId)}`,
        { method: "DELETE" },
      );
    },

    async uploadAttachment(
      recordId: string,
      file: Blob | Uint8Array | ArrayBuffer,
      opts?: {
        filename?: string;
        contentType?: string;
        column?: string;
        expectedGeneration?: number;
      },
    ) {
      const companyId = await resolveCompanyId();
      const form = new FormData();
      const contentType =
        opts?.contentType ??
        (typeof Blob !== "undefined" && file instanceof Blob && file.type
          ? file.type
          : "application/octet-stream");
      const filename =
        opts?.filename ??
        (typeof File !== "undefined" && file instanceof File && file.name
          ? file.name
          : "attachment");
      const blob =
        typeof Blob !== "undefined" && file instanceof Blob
          ? opts?.contentType && file.type !== opts.contentType
            ? new Blob([file], { type: contentType })
            : file
          : new Blob([file as BlobPart], { type: contentType });
      form.append("file", blob, filename);
      if (opts?.column && opts.column.trim().length > 0) {
        form.append("column", opts.column.trim());
      }
      if (opts?.expectedGeneration !== undefined) {
        form.append("expectedGeneration", String(opts.expectedGeneration));
      }
      return requestJson<UploadRecordAttachmentResponse>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/attachments`,
        {
          method: "POST",
          body: form,
        },
      );
    },

    async removeAttachment(
      recordId: string,
      assetId: string,
      opts?: {
        column?: string;
        expectedGeneration?: number;
      },
    ) {
      const companyId = await resolveCompanyId();
      const params = new URLSearchParams();
      if (opts?.column && opts.column.trim().length > 0) {
        params.set("column", opts.column.trim());
      }
      if (opts?.expectedGeneration !== undefined) {
        params.set("expectedGeneration", String(opts.expectedGeneration));
      }
      const qs = params.toString();
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(recordId)}/attachments/${encodeRef(assetId)}${qs ? `?${qs}` : ""}`,
        { method: "DELETE" },
      );
    },

    async listForTask(issueId: string) {
      const res = await requestJson<
        { records: IssueLinkedRecordSummary[] } | IssueLinkedRecordSummary[]
      >(`/api/issues/${encodeRef(issueId)}/records`, {
        method: "GET",
      });
      return Array.isArray(res) ? res : res.records;
    },
  };
}
