import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  NOCODB_API_URL,
  NOCODB_METHOD,
  NOCODB_TOOLS,
  isCurrentNocoDbCatalogEntry,
  nocodbOperation,
  nocodbRisk,
} from "./catalog.js";

export { NOCODB_API_URL, NOCODB_METHOD, NOCODB_TOOLS, isCurrentNocoDbCatalogEntry, nocodbRisk };

type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isConnectorFailure(err: unknown): err is HttpError {
  return err instanceof HttpError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function extractToken(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "xc-token" && value.trim()) {
      return value.trim();
    }
    if (lower === "authorization" && value.trim()) {
      const trimmed = value.trim();
      return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
    }
  }
  throw failure(401, "nocodb_missing_token", "NocoDB API token is required.");
}

function redactTokenInValue(value: unknown, token: string): unknown {
  if (!token) return value;
  const redactStr = (s: string): string => s.split(token).join("[redacted]");
  if (typeof value === "string") return redactStr(value);
  if (Array.isArray(value)) return value.map((item) => redactTokenInValue(item, token));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactTokenInValue(v, token);
    }
    return out;
  }
  return value;
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "nocodb_invalid_response", `NocoDB returned an invalid ${label} payload.`);
  }
  return value;
}

function expectObjectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "nocodb_invalid_response", `NocoDB returned an invalid ${label} list.`);
  }
  const out: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw failure(502, "nocodb_invalid_response", `NocoDB returned a non-object entry in ${label} list.`);
    }
    out.push(item);
  }
  return out;
}

function extractRecordId(record: Record<string, unknown>): string | number | null {
  if (typeof record.Id === "number" || typeof record.Id === "string") return record.Id;
  if (typeof record.id === "number" || typeof record.id === "string") return record.id;
  return null;
}

export function isNocoDbConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config;
  if (!cfg || typeof cfg !== "object") return false;
  const rawUrl = typeof cfg.url === "string"
    ? cfg.url.trim().replace(/\/+$/, "")
    : typeof cfg.serverUrl === "string"
      ? cfg.serverUrl.trim().replace(/\/+$/, "")
      : "";
  const template = typeof cfg.sourceTemplateKey === "string" ? cfg.sourceTemplateKey : "";
  const method = typeof cfg.connectionMethodKey === "string"
    ? cfg.connectionMethodKey
    : typeof cfg.methodKey === "string"
      ? cfg.methodKey
      : "";
  if (rawUrl !== NOCODB_API_URL) return false;
  if (template && template !== "nocodb") return false;
  if (method && method !== NOCODB_METHOD) return false;
  return true;
}

export function nocodbClient(
  headers: Record<string, string>,
  request: FetchRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const token = extractToken(headers);
  let activeWriteDispatched = false;

  const wrappedRequest: FetchRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    reqHeaders.delete("Authorization");
    reqHeaders.set("xc-token", token);
    reqHeaders.set("Accept", "application/json");
    if (init.method && init.method !== "GET" && init.method !== "HEAD") {
      activeWriteDispatched = true;
    }
    return request(url, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: NOCODB_API_URL,
    headers: { Authorization: `Bearer ${token}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: { code: "nocodb_missing_token", message: "NocoDB API token is required." },
      invalidEndpoint: { code: "nocodb_invalid_endpoint", message: "NocoDB request URL is outside the allowed origin." },
      deadlineExceeded: { code: "nocodb_deadline_exceeded", message: "NocoDB request timed out." },
      inputLimit: { code: "nocodb_input_limit", message: "NocoDB request payload exceeds the size limit." },
      outputLimit: { code: "nocodb_output_limit", message: "NocoDB response exceeds the 4 MiB size limit." },
      outcomeUnknown: {
        code: "nocodb_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "NocoDB write failed with an uncertain outcome; inspect the table before retrying."
            : "NocoDB request failed due to a transport error.",
        serverErrorMessage: "NocoDB write returned a server error with an uncertain outcome.",
        interruptedMessage: "NocoDB write was interrupted after dispatch; inspect the table before retrying.",
        unparseableWriteMessage: "NocoDB write returned an unparseable response; inspect the table before retrying.",
      },
      invalidResponse: { code: "nocodb_invalid_response", message: "NocoDB returned an invalid response payload." },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "nocodb_auth_failed", `NocoDB rejected the API token (HTTP ${status}).`);
        }
        if (status === 404) {
          return failure(404, "nocodb_not_found", "NocoDB resource was not found.");
        }
        if (status === 429) {
          return failure(429, "nocodb_rate_limited", "NocoDB rate limit exceeded.");
        }
        return failure(status >= 500 ? 502 : status, "nocodb_http_error", `NocoDB returned HTTP ${status}.`);
      },
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactTokenInValue(value, token)) as T;
  }

  function mapError(err: unknown): never {
    if (isConnectorFailure(err)) {
      const code = typeof (err.details as { code?: unknown } | undefined)?.code === "string"
        ? (err.details as { code: string }).code
        : "nocodb_request_failed";
      const msg = redactTokenInValue(err.message, token) as string;
      throw failure(err.status, code, msg);
    }
    if (err instanceof Error) {
      throw failure(502, "nocodb_request_failed", redactTokenInValue(err.message, token) as string);
    }
    throw failure(502, "nocodb_request_failed", "NocoDB request failed.");
  }

  async function sendRead(path: string): Promise<unknown> {
    try {
      const res = await transport.send({ method: "GET", path });
      return res.body;
    } catch (err) {
      mapError(err);
    }
  }

  async function sendWrite(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    jsonBody: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    activeWriteDispatched = false;
    try {
      const res = await transport.send({ method, path, jsonBody });
      const body = res.body;
      if (!isPlainObject(body) || extractRecordId(body) === null) {
        throw failure(
          502,
          "nocodb_outcome_unknown",
          "NocoDB write returned an unexpected payload without a record ID; inspect the table before retrying.",
        );
      }
      return body;
    } catch (err) {
      if (isConnectorFailure(err)) {
        if (err.status === 504 && activeWriteDispatched) {
          throw failure(
            504,
            "nocodb_outcome_unknown",
            "NocoDB write timed out after dispatch; inspect the table before retrying.",
          );
        }
        mapError(err);
      }
      mapError(err);
    }
  }

  return {
    async probe() {
      const body = expectObject(await sendRead("/api/v1/workspaces"), "workspaces");
      const list = expectObjectArray(body.list, "workspaces");
      return sanitize({
        ok: true,
        workspaceCount: list.length,
        sampleWorkspace: list[0] ? optionalString(list[0].title) : null,
      });
    },

    async invoke(name: string, parameters: unknown) {
      const op = nocodbOperation(name);
      if (!op) {
        throw failure(404, "nocodb_unknown_tool", `Unknown NocoDB tool: ${name}`);
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw failure(422, "nocodb_invalid_arguments", msg);
      }
      const args = parsed.data as Record<string, unknown>;

      switch (op.name) {
        case "nocodb_list_workspaces": {
          const body = expectObject(await sendRead("/api/v1/workspaces"), "workspaces");
          const list = expectObjectArray(body.list, "workspaces").map((ws) => ({
            id: optionalString(ws.id),
            title: optionalString(ws.title),
            description: optionalString(ws.description),
            plan: optionalString(ws.plan),
            role: optionalString(ws.role),
          }));
          return sanitize({ count: list.length, workspaces: list });
        }

        case "nocodb_list_bases": {
          const workspaceId = args.workspaceId as string;
          const body = expectObject(
            await sendRead(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/bases`),
            "bases",
          );
          const list = expectObjectArray(body.list, "bases").map((b) => ({
            id: optionalString(b.id),
            title: optionalString(b.title),
            description: optionalString(b.description),
            createdAt: optionalString(b.created_at),
            updatedAt: optionalString(b.updated_at),
          }));
          return sanitize({ workspaceId, count: list.length, bases: list });
        }

        case "nocodb_list_tables": {
          const baseId = args.baseId as string;
          const body = expectObject(
            await sendRead(`/api/v2/meta/bases/${encodeURIComponent(baseId)}/tables`),
            "tables",
          );
          const list = expectObjectArray(body.list, "tables").map((t) => ({
            id: optionalString(t.id),
            title: optionalString(t.title),
            tableName: optionalString(t.table_name),
            type: optionalString(t.type),
            enabled: optionalBoolean(t.enabled),
            createdAt: optionalString(t.created_at),
            updatedAt: optionalString(t.updated_at),
          }));
          return sanitize({ baseId, count: list.length, tables: list });
        }

        case "nocodb_list_records": {
          const tableId = args.tableId as string;
          const limit = (args.limit as number | undefined) ?? 25;
          const offset = (args.offset as number | undefined) ?? 0;
          const params = new URLSearchParams({
            limit: String(limit),
            offset: String(offset),
          });
          if (typeof args.viewId === "string") params.set("viewId", args.viewId);
          if (Array.isArray(args.fields) && args.fields.length > 0) {
            params.set("fields", (args.fields as string[]).join(","));
          }
          if (typeof args.where === "string") params.set("where", args.where);
          if (typeof args.sort === "string") params.set("sort", args.sort);

          const body = expectObject(
            await sendRead(`/api/v2/tables/${encodeURIComponent(tableId)}/records?${params.toString()}`),
            "records",
          );
          const list = expectObjectArray(body.list, "records");
          const pageInfo = isPlainObject(body.pageInfo)
            ? {
                totalRows: optionalNumber(body.pageInfo.totalRows),
                page: optionalNumber(body.pageInfo.page),
                pageSize: optionalNumber(body.pageInfo.pageSize),
                isFirstPage: optionalBoolean(body.pageInfo.isFirstPage),
                isLastPage: optionalBoolean(body.pageInfo.isLastPage),
              }
            : null;
          return sanitize({ tableId, count: list.length, pageInfo, records: list });
        }

        case "nocodb_get_record": {
          const tableId = args.tableId as string;
          const recordId = String(args.recordId);
          const params = new URLSearchParams();
          if (Array.isArray(args.fields) && args.fields.length > 0) {
            params.set("fields", (args.fields as string[]).join(","));
          }
          const qs = params.toString();
          const path = `/api/v2/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}${qs ? `?${qs}` : ""}`;
          const record = expectObject(await sendRead(path), "record");
          return sanitize({ tableId, recordId, record });
        }

        case "nocodb_create_record": {
          const tableId = args.tableId as string;
          const fields = args.fields as Record<string, unknown>;
          const created = await sendWrite(
            "POST",
            `/api/v2/tables/${encodeURIComponent(tableId)}/records`,
            fields,
          );
          return sanitize({ tableId, id: extractRecordId(created), record: created });
        }

        case "nocodb_update_record": {
          const tableId = args.tableId as string;
          const recordId = args.recordId as string | number;
          const fields = args.fields as Record<string, unknown>;
          const updated = await sendWrite(
            "PATCH",
            `/api/v2/tables/${encodeURIComponent(tableId)}/records`,
            { ...fields, Id: recordId },
          );
          return sanitize({ tableId, id: extractRecordId(updated), record: updated });
        }

        case "nocodb_delete_record": {
          const tableId = args.tableId as string;
          const recordId = args.recordId as string | number;
          const deleted = await sendWrite(
            "DELETE",
            `/api/v2/tables/${encodeURIComponent(tableId)}/records`,
            { Id: recordId },
          );
          return sanitize({ tableId, id: extractRecordId(deleted), deleted: true });
        }
      }
    },
  };
}
