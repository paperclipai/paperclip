import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import {
  BASEROW_API_URL,
  BASEROW_TOOLS,
  baserowOperations,
  baserowRisk,
  isBaserowConnection,
  isCurrentBaserowCatalogEntry,
} from "./catalog.js";

export {
  BASEROW_API_URL,
  BASEROW_METHOD,
  BASEROW_TOOLS,
  baserowOperations,
  baserowRisk,
  isBaserowConnection,
  isCurrentBaserowCatalogEntry,
} from "./catalog.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const WRITE_ID_HEADER = "x-paperclip-baserow-write-id";

function failure(status: number, code: string, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...details });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function summarizeField(raw: Record<string, unknown>): Record<string, unknown> {
  const selectOptions = Array.isArray(raw.select_options)
    ? raw.select_options
      .map((opt) => {
        const o = record(opt);
        if (!o || typeof o.id !== "number" || typeof o.value !== "string") return null;
        return { id: o.id, value: o.value, color: typeof o.color === "string" ? o.color : null };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    : undefined;
  return {
    id: raw.id,
    name: raw.name,
    type: raw.type,
    primary: Boolean(raw.primary),
    readOnly: Boolean(raw.read_only),
    description: typeof raw.description === "string" ? raw.description : null,
    ...(selectOptions ? { selectOptions } : {}),
  };
}

function requireRowRecord(value: unknown, message: string): Record<string, unknown> {
  const obj = record(value);
  if (!obj || typeof obj.id !== "number" || !Number.isFinite(obj.id)) {
    throw failure(502, "baserow_invalid_response", message);
  }
  return obj;
}

function requireRowList(value: unknown, message: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw failure(502, "baserow_invalid_response", message);
  return value.map((item) => requireRowRecord(item, message));
}

function requireFieldList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "baserow_invalid_response", "Baserow returned an unexpected fields payload.");
  }
  return value.map((item) => {
    const obj = record(item);
    if (!obj || typeof obj.id !== "number" || typeof obj.name !== "string" || typeof obj.type !== "string") {
      throw failure(502, "baserow_invalid_response", "Baserow returned an invalid field entry.");
    }
    return summarizeField(obj);
  });
}

function extractBaserowToken(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const tokenMatch = /^\s*Token\s+([^\r\n\s]+)\s*$/i.exec(value);
      if (tokenMatch?.[1]) return tokenMatch[1];
    }
  }
  return extractBearerAuthorization(headers, {
    code: "baserow_credential_missing",
    message: "Baserow database token is missing or invalid.",
  }).token;
}

function redactToken(text: string, token: string): string {
  if (!token) return text;
  let out = text.split(token).join("[REDACTED]");
  out = out.replace(/Token\s+[A-Za-z0-9._-]+/gi, "Token [REDACTED]");
  return out;
}

export function baserowClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const token = extractBaserowToken(headers);
  const dispatchedWrites = new Set<string>();

  const wireRequest = (url: string, init: RequestInit): Promise<Response> => {
    const outHeaders = new Headers(init.headers);
    const writeId = outHeaders.get(WRITE_ID_HEADER);
    if (writeId) {
      outHeaders.delete(WRITE_ID_HEADER);
      dispatchedWrites.add(writeId);
    }
    outHeaders.set("Authorization", `Token ${token}`);
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: BASEROW_API_URL,
    headers: { Authorization: `Bearer ${token}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: wireRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "baserow_credential_missing",
        message: "Baserow database token is missing or invalid.",
      },
      invalidEndpoint: {
        code: "baserow_invalid_endpoint",
        message: "Baserow request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "baserow_deadline_exceeded",
        message: "Baserow request timed out before completing.",
      },
      inputLimit: {
        code: "baserow_input_limit",
        message: "Baserow request body exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "baserow_output_limit",
        message: "Baserow response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "baserow_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Baserow write request failed after dispatch; inspect table rows before retrying."
            : "Baserow request failed due to a network error.",
        serverErrorMessage: "Baserow returned a server error after dispatch; inspect table rows before retrying.",
        interruptedMessage: "Baserow write response was interrupted; inspect table rows before retrying.",
        unparseableWriteMessage: "Baserow returned an unparseable response for a write request.",
      },
      invalidResponse: {
        code: "baserow_invalid_response",
        message: "Baserow returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401) return failure(401, "baserow_unauthorized", "Baserow rejected the database token.");
        if (status === 403) return failure(403, "baserow_forbidden", "Baserow denied access to this table or action.");
        if (status === 404) return failure(404, "baserow_not_found", "Baserow resource not found.");
        if (status === 400 || status === 422) return failure(422, "baserow_arguments_invalid", "Baserow rejected the request arguments.");
        if (status === 429) return failure(429, "baserow_rate_limited", "Baserow rate limit exceeded.");
        return failure(502, "baserow_request_failed", `Baserow request failed (${status}).`);
      },
    },
  });

  async function requestJson(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    query?: Record<string, unknown>,
    jsonBody?: Record<string, unknown>,
  ): Promise<unknown> {
    const isWrite = method !== "GET";
    const writeId = isWrite ? randomUUID() : undefined;
    try {
      const response = await transport.send({
        path,
        method,
        ...(query ? { query } : {}),
        ...(jsonBody !== undefined ? { jsonBody } : {}),
        ...(writeId ? { headers: { [WRITE_ID_HEADER]: writeId } } : {}),
      });
      return response.body;
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "baserow_request_failed";
        if (writeId && error.status === 504 && code === "baserow_deadline_exceeded" && dispatchedWrites.has(writeId)) {
          throw failure(
            504,
            "baserow_outcome_unknown",
            "Baserow write request timed out after dispatch; inspect table rows before retrying to avoid duplicate changes.",
          );
        }
        const safeMessage = String(transport.sanitize(redactToken(error.message, token)));
        throw failure(error.status, code, safeMessage);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "baserow_request_failed", String(transport.sanitize(redactToken(rawMessage, token))));
    }
  }

  async function probe() {
    const data = record(await requestJson("GET", "/api/database/tokens/check/"));
    if (!data || data.token !== "OK") {
      throw failure(502, "baserow_invalid_response", "Baserow token check returned an unexpected payload.");
    }
    return { ok: true, token: data.token };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = baserowOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "baserow_tool_not_found", `Unknown Baserow tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "baserow_arguments_invalid", "Invalid Baserow action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "baserow_list_fields": {
        const tableId = args.tableId as number;
        const data = await requestJson("GET", `/api/database/fields/table/${tableId}/`);
        return { tableId, fields: requireFieldList(data) };
      }

      case "baserow_list_rows": {
        const tableId = args.tableId as number;
        const query: Record<string, unknown> = {
          user_field_names: "true",
          page: args.page ?? 1,
          size: args.size ?? 20,
        };
        if (args.search) query.search = args.search;
        if (args.orderBy) query.order_by = args.orderBy;
        const data = record(await requestJson("GET", `/api/database/rows/table/${tableId}/`, query));
        if (!data || typeof data.count !== "number" || !Array.isArray(data.results)) {
          throw failure(502, "baserow_invalid_response", "Baserow returned an unexpected rows list payload.");
        }
        return {
          tableId,
          count: data.count,
          next: typeof data.next === "string" ? data.next : null,
          previous: typeof data.previous === "string" ? data.previous : null,
          results: requireRowList(data.results, "Baserow returned an invalid row entry."),
        };
      }

      case "baserow_get_row": {
        const tableId = args.tableId as number;
        const rowId = args.rowId as number;
        const data = await requestJson("GET", `/api/database/rows/table/${tableId}/${rowId}/`, {
          user_field_names: "true",
        });
        return requireRowRecord(data, "Baserow returned an unexpected row payload.");
      }

      case "baserow_create_row": {
        const tableId = args.tableId as number;
        const fields = record(args.fields) ?? {};
        const data = await requestJson(
          "POST",
          `/api/database/rows/table/${tableId}/`,
          { user_field_names: "true" },
          fields,
        );
        return requireRowRecord(data, "Baserow returned an unexpected created row payload.");
      }

      case "baserow_update_row": {
        const tableId = args.tableId as number;
        const rowId = args.rowId as number;
        const fields = record(args.fields) ?? {};
        const data = await requestJson(
          "PATCH",
          `/api/database/rows/table/${tableId}/${rowId}/`,
          { user_field_names: "true" },
          fields,
        );
        return requireRowRecord(data, "Baserow returned an unexpected updated row payload.");
      }

      case "baserow_delete_row": {
        const tableId = args.tableId as number;
        const rowId = args.rowId as number;
        await requestJson("DELETE", `/api/database/rows/table/${tableId}/${rowId}/`);
        return { deleted: true, tableId, rowId };
      }

      default:
        throw failure(404, "baserow_tool_not_found", `Unknown Baserow tool: ${name}`);
    }
  }

  return { probe, invoke };
}
