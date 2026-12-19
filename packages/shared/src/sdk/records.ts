import { isRecordIdFilterField } from "../records-schema.js";
import type {
  CompanyRecord,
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
  RecordColumn,
  RecordColumnConfig,
  RecordColumnConfigInput,
  RecordDatabaseDetail,
  RecordDatabasePermissionsResponse,
  RecordFilterClause,
  RecordSelectOption,
  RecordStatusGroup,
  RecordStatusOption,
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
        if (opts.search !== undefined && opts.search.trim().length > 0) {
          params.set("search", opts.search.trim());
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

    async get(
      dbOrRecordId: string,
      recordRefOrOptions?: string | { includeArchived?: boolean },
      maybeOptions?: { includeArchived?: boolean },
    ) {
      const companyId = await resolveCompanyId();
      const recordRef =
        typeof recordRefOrOptions === "string" ? recordRefOrOptions : undefined;
      const options =
        typeof recordRefOrOptions === "object" && recordRefOrOptions !== null
          ? recordRefOrOptions
          : maybeOptions;
      const qs = options?.includeArchived ? "?includeArchived=true" : "";
      if (recordRef !== undefined) {
        return requestJson<CompanyRecordDetail>(
          `/api/companies/${encodeRef(companyId)}/record-databases/${encodeRef(dbOrRecordId)}/records/${encodeRef(recordRef)}${qs}`,
          { method: "GET" },
        );
      }
      return requestJson<CompanyRecordDetail>(
        `/api/companies/${encodeRef(companyId)}/records/${encodeRef(dbOrRecordId)}${qs}`,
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

export function matchesMemoryRecordClause(
  rec: CompanyRecord,
  dbCols: readonly RecordColumn[],
  clause: RecordFilterClause,
): boolean {
  const { field, operator, value } = clause;
  const col = dbCols.find((c) => c.key === field || c.id === field);

  if (isRecordIdFilterField(field, dbCols)) {
    const actualId = rec.id.trim().toLowerCase();
    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    switch (operator) {
      case "is_empty":
        return false;
      case "is_not_empty":
        return true;
      case "eq": {
        if (value === null) return false;
        const target = String(value ?? "").trim().toLowerCase();
        return uuidRe.test(target) && actualId === target;
      }
      case "neq": {
        if (value === null) return true;
        const target = String(value ?? "").trim().toLowerCase();
        return !uuidRe.test(target) || actualId !== target;
      }
      case "in":
        return (
          Array.isArray(value) &&
          value.some((v) => {
            const target = String(v ?? "").trim().toLowerCase();
            return uuidRe.test(target) && actualId === target;
          })
        );
      case "not_in":
        return (
          !Array.isArray(value) ||
          !value.some((v) => {
            const target = String(v ?? "").trim().toLowerCase();
            return uuidRe.test(target) && actualId === target;
          })
        );
      default:
        return false;
    }
  }

  let actual: unknown;
  if (field === "title") actual = rec.title;
  else if (field === "recordKey") actual = rec.recordKey;
  else if (field === "createdAt") actual = rec.createdAt;
  else if (field === "updatedAt") actual = rec.updatedAt;
  else if (field === "hasLinkedTasks") actual = (rec.linkedIssueCount ?? 0) > 0;
  else if (col) {
    if (col.kind === "relation") {
      const items = rec.relationsByColumnId?.[col.id] ?? [];
      const tokens = items.flatMap((it) =>
        [it.id, it.recordKey, it.title].filter((x): x is string => Boolean(x)),
      );
      if (operator === "is_empty") return items.length === 0;
      if (operator === "is_not_empty") return items.length > 0;
      const needle = String(value ?? "").toLowerCase();
      const exactMatch = tokens.some((t) => t.toLowerCase() === needle);
      const substrMatch = tokens.some((t) => t.toLowerCase().includes(needle));
      if (operator === "eq") return exactMatch;
      if (operator === "neq") return !exactMatch;
      if (operator === "contains") return substrMatch;
      if (operator === "not_contains") return !substrMatch;
      if (operator === "in" && Array.isArray(value)) {
        return value.some((v) => tokens.some((t) => t.toLowerCase() === String(v).toLowerCase()));
      }
      if (operator === "not_in" && Array.isArray(value)) {
        return !value.some((v) => tokens.some((t) => t.toLowerCase() === String(v).toLowerCase()));
      }
      return false;
    }
    actual = rec.properties[col.key];
  } else {
    actual = rec.properties[field];
  }

  const isEmpty =
    actual === null ||
    actual === undefined ||
    actual === "" ||
    (Array.isArray(actual) && actual.length === 0);
  if (operator === "is_empty") return isEmpty;
  if (operator === "is_not_empty") return !isEmpty;

  if (Array.isArray(actual)) {
    const lowerItems = actual.map((v) => String(v).toLowerCase());
    const needle = String(value ?? "").toLowerCase();
    if (operator === "contains" || operator === "eq") return lowerItems.includes(needle);
    if (operator === "not_contains" || operator === "neq") return !lowerItems.includes(needle);
    if (operator === "in" && Array.isArray(value)) {
      return value.some((v) => lowerItems.includes(String(v).toLowerCase()));
    }
    if (operator === "not_in" && Array.isArray(value)) {
      return !value.some((v) => lowerItems.includes(String(v).toLowerCase()));
    }
    return false;
  }

  const eqMatch = () => {
    if (actual === value) return true;
    if (actual === null || actual === undefined || value === null || value === undefined) return false;
    if (col && (col.kind === "select" || col.kind === "status")) {
      const opt = (col.config.options ?? []).find((o) => o.id === rec.rawValues[col.id]);
      const needle = String(value).toLowerCase();
      if (opt) {
        return (
          opt.id.toLowerCase() === needle ||
          opt.key.toLowerCase() === needle ||
          opt.label.toLowerCase() === needle
        );
      }
    }
    return String(actual).toLowerCase() === String(value).toLowerCase();
  };

  switch (operator) {
    case "eq":
      return eqMatch();
    case "neq":
      return !eqMatch();
    case "contains":
      return actual != null && String(actual).toLowerCase().includes(String(value ?? "").toLowerCase());
    case "not_contains":
      return actual == null || !String(actual).toLowerCase().includes(String(value ?? "").toLowerCase());
    case "in":
      return (
        Array.isArray(value) &&
        actual != null &&
        value.some((item) => String(actual).toLowerCase() === String(item).toLowerCase())
      );
    case "not_in":
      return (
        Array.isArray(value) &&
        (actual == null ||
          !value.some((item) => String(actual).toLowerCase() === String(item).toLowerCase()))
      );
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (actual == null || value == null) return false;
      const aNum = typeof actual === "number" ? actual : Number(actual);
      const bNum = typeof value === "number" ? value : Number(value);
      const cmp =
        Number.isFinite(aNum) && Number.isFinite(bNum)
          ? aNum - bNum
          : String(actual).localeCompare(String(value));
      if (operator === "gt") return cmp > 0;
      if (operator === "gte") return cmp >= 0;
      if (operator === "lt") return cmp < 0;
      return cmp <= 0;
    }
  }
}

export function buildMemoryRecordColumnConfig(params: {
  kind: RecordColumn["kind"];
  inputCfg: RecordColumnConfigInput | undefined;
  existingCfg?: RecordColumnConfig;
  nextUuid: () => string;
  slugifyOptionKey: (label: string) => string;
  inferStatusGroup: (key: string, idx: number) => RecordStatusGroup;
}): RecordColumnConfig {
  const { kind, inputCfg, existingCfg, nextUuid, slugifyOptionKey, inferStatusGroup } = params;
  const cfg: RecordColumnConfig = { ...(existingCfg ?? {}) };
  if (!inputCfg) {
    if (kind === "relation" && !cfg.cardinality) cfg.cardinality = "many";
    return cfg;
  }
  if (inputCfg.multiline !== undefined) cfg.multiline = inputCfg.multiline;
  if (inputCfg.format !== undefined) cfg.format = inputCfg.format;
  if (inputCfg.currencyCode !== undefined) cfg.currencyCode = inputCfg.currencyCode;
  if (inputCfg.precision !== undefined) cfg.precision = inputCfg.precision;
  if (inputCfg.includeTime !== undefined) cfg.includeTime = inputCfg.includeTime;
  if (inputCfg.multiple !== undefined) cfg.multiple = inputCfg.multiple;
  if (inputCfg.accept !== undefined) cfg.accept = inputCfg.accept;
  if (inputCfg.cardinality !== undefined) cfg.cardinality = inputCfg.cardinality;
  if (kind === "relation" && !cfg.cardinality) cfg.cardinality = "many";

  if (inputCfg.options !== undefined) {
    const prevOptions = existingCfg?.options ?? [];
    cfg.options = inputCfg.options.map((opt, idx) => {
      const optKey = opt.key ?? slugifyOptionKey(opt.label);
      const prev = prevOptions.find(
        (p) => (opt.id && p.id === opt.id) || p.key.toLowerCase() === optKey.toLowerCase(),
      );
      const id = opt.id ?? prev?.id ?? nextUuid();
      if (kind === "status") {
        const prevGroup = prev && "group" in prev ? prev.group : undefined;
        const statusOpt: RecordStatusOption = {
          id,
          key: optKey,
          label: opt.label.trim(),
          group: opt.group ?? prevGroup ?? inferStatusGroup(optKey, idx),
          ...(opt.tone ? { tone: opt.tone } : prev?.tone ? { tone: prev.tone } : {}),
        };
        return statusOpt;
      }
      const selOpt: RecordSelectOption = {
        id,
        key: optKey,
        label: opt.label.trim(),
        ...(opt.tone ? { tone: opt.tone } : prev?.tone ? { tone: prev.tone } : {}),
      };
      return selOpt;
    });
  }

  if (kind === "status") {
    const opts = cfg.options ?? [];
    if (inputCfg.defaultOptionId === null || inputCfg.defaultOptionKey === null) {
      cfg.defaultOptionId = null;
    } else if (inputCfg.defaultOptionId || inputCfg.defaultOptionKey) {
      const needle = (inputCfg.defaultOptionId ?? inputCfg.defaultOptionKey ?? "").toLowerCase();
      const found = opts.find((o) => o.id.toLowerCase() === needle || o.key.toLowerCase() === needle);
      cfg.defaultOptionId = found?.id ?? opts[0]?.id ?? null;
    } else if (cfg.defaultOptionId === undefined && opts[0]) {
      cfg.defaultOptionId = opts[0].id;
    }
  }
  return cfg;
}
