import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  REFINER_API_URL,
  REFINER_METHOD,
  REFINER_TOOLS,
  isCurrentRefinerCatalogEntry,
  refinerOperations,
  refinerRisk,
} from "./catalog.js";

export { REFINER_API_URL, REFINER_METHOD, REFINER_TOOLS, isCurrentRefinerCatalogEntry, refinerRisk };

export type RefinerRequest = GovernedRestRequest;

const REFINER_BY_NAME = new Map(refinerOperations.map((op) => [op.name, op]));

export function isRefinerConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const cfg = connection.config ?? {};
  return (
    connection.transport === "rest_api" &&
    cfg.sourceTemplateKey === "refiner" &&
    cfg.connectionMethodKey === REFINER_METHOD &&
    (cfg.url === undefined || cfg.url === REFINER_API_URL || cfg.url === `${REFINER_API_URL}/`)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function refinerHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Refiner rejected the API key. Reconnect Refiner with a valid API key.", {
      code: "refiner_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Refiner denied access to this resource.", { code: "refiner_forbidden" });
  }
  if (status === 404) {
    return new HttpError(404, "Refiner resource not found.", { code: "refiner_not_found" });
  }
  if (status === 429) {
    return new HttpError(429, "Refiner rate limit exceeded; retry shortly.", { code: "refiner_rate_limited" });
  }
  return new HttpError(502, `Refiner API request failed with HTTP ${status}.`, { code: "refiner_upstream_error" });
}

export function refinerClient(
  headers: Record<string, string>,
  request: RefinerRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1] ?? "";
  const token = rawAuth.replace(/^Bearer\s+/i, "").trim();
  const normalizedHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const transport = createGovernedRestTransport({
    headers: normalizedHeaders,
    request,
    baseUrl: REFINER_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "refiner_unauthorized",
        message: "Missing Refiner API key. Reconnect Refiner with a valid API key.",
      },
      invalidEndpoint: {
        code: "refiner_invalid_endpoint",
        message: "Refiner request URL must stay on https://api.refiner.io/v1.",
      },
      deadlineExceeded: {
        code: "refiner_deadline_exceeded",
        message: "Refiner request exceeded deadline.",
      },
      inputLimit: {
        code: "refiner_input_limit",
        message: "Refiner request body exceeded size limit.",
      },
      outputLimit: {
        code: "refiner_output_limit",
        message: "Refiner response exceeded the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "refiner_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Refiner write request failed in transit; inspect the contact state before retrying."
            : "Refiner request failed in transit.",
        serverErrorMessage: "Refiner returned a server error during a write; inspect the contact state before retrying.",
        interruptedMessage: "Refiner write response was interrupted; inspect the contact state before retrying.",
        unparseableWriteMessage:
          "Refiner returned an unparseable write response; inspect the contact state before retrying.",
      },
      invalidResponse: {
        code: "refiner_bad_response",
        message: "Refiner returned an invalid JSON response.",
      },
      httpError: refinerHttpError,
    },
  });

  async function sendSanitized(
    method: "GET" | "POST",
    path: string,
    query?: Record<string, unknown>,
    jsonBody?: Record<string, unknown>,
  ) {
    const res = await transport.send({
      method,
      path,
      ...(query !== undefined ? { query } : {}),
      ...(jsonBody !== undefined ? { jsonBody } : {}),
    });
    return { status: res.status, body: transport.sanitize(res.body) };
  }

  function expectPagedList(body: unknown, label: string): { items: unknown[]; pagination?: Record<string, unknown> } {
    const rec = asRecord(body);
    if (!rec || !Array.isArray(rec.items)) {
      throw new HttpError(502, `Refiner returned an unexpected ${label} payload.`, {
        code: "refiner_bad_response",
      });
    }
    const pagination = asRecord(rec.pagination) ?? undefined;
    return { items: rec.items, ...(pagination ? { pagination } : {}) };
  }

  function expectConfirmedWrite(body: unknown, action: string): Record<string, unknown> {
    const rec = asRecord(body);
    const confirmed =
      rec &&
      (rec.status === "success" ||
        rec.success === true ||
        (typeof rec.uuid === "string" && rec.uuid.trim().length > 0) ||
        (typeof rec.id === "string" && rec.id.trim().length > 0));
    if (!confirmed) {
      throw new HttpError(
        502,
        `Refiner returned an incomplete ${action} response; inspect the contact state before retrying.`,
        { code: "refiner_outcome_unknown" },
      );
    }
    return rec;
  }

  return {
    async probe() {
      const res = await sendSanitized("GET", "/");
      const rec = asRecord(res.body);
      if (!rec || typeof rec.project_uuid !== "string") {
        throw new HttpError(502, "Refiner returned an unexpected project payload.", {
          code: "refiner_bad_response",
        });
      }
      return {
        ok: true,
        projectUuid: rec.project_uuid,
        projectName: rec.project_name,
        message: rec.message,
      };
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = REFINER_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Refiner tool: ${toolName}`, { code: "refiner_unknown_tool" });
      }
      const parsed = (op.schema as z.ZodType).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new HttpError(422, `Invalid Refiner arguments (${path}${issue?.message ?? "validation failed"}).`, {
          code: "refiner_invalid_arguments",
        });
      }
      const args = parsed.data;

      switch (toolName) {
        case "refiner_get_project": {
          const res = await sendSanitized("GET", "/");
          const rec = asRecord(res.body);
          if (!rec || typeof rec.project_uuid !== "string") {
            throw new HttpError(502, "Refiner returned an unexpected project payload.", {
              code: "refiner_bad_response",
            });
          }
          return {
            projectUuid: rec.project_uuid,
            projectName: rec.project_name,
            message: rec.message,
          };
        }
        case "refiner_get_team_stats": {
          const res = await sendSanitized("GET", "/team/stats");
          const rec = asRecord(res.body);
          if (!rec) {
            throw new HttpError(502, "Refiner returned an unexpected team stats payload.", {
              code: "refiner_bad_response",
            });
          }
          return { stats: rec };
        }
        case "refiner_list_forms": {
          const a = args as { page?: number; perPage?: number; cursor?: string };
          const res = await sendSanitized("GET", "/forms", {
            page: a.page,
            per_page: a.perPage,
            cursor: a.cursor,
          });
          const paged = expectPagedList(res.body, "forms");
          return {
            count: paged.items.length,
            forms: paged.items,
            ...(paged.pagination ? { pagination: paged.pagination } : {}),
          };
        }
        case "refiner_list_responses": {
          const a = args as { formUuid?: string; page?: number; perPage?: number; cursor?: string };
          const res = await sendSanitized("GET", "/responses", {
            form_uuid: a.formUuid,
            page: a.page,
            per_page: a.perPage,
            cursor: a.cursor,
          });
          const paged = expectPagedList(res.body, "responses");
          return {
            count: paged.items.length,
            responses: paged.items,
            ...(paged.pagination ? { pagination: paged.pagination } : {}),
          };
        }
        case "refiner_list_contacts": {
          const a = args as { segmentUuid?: string; page?: number; perPage?: number; cursor?: string };
          const res = await sendSanitized("GET", "/contacts", {
            segment_uuid: a.segmentUuid,
            page: a.page,
            per_page: a.perPage,
            cursor: a.cursor,
          });
          const paged = expectPagedList(res.body, "contacts");
          return {
            count: paged.items.length,
            contacts: paged.items,
            ...(paged.pagination ? { pagination: paged.pagination } : {}),
          };
        }
        case "refiner_list_segments": {
          const a = args as { page?: number; perPage?: number; cursor?: string };
          const res = await sendSanitized("GET", "/segments", {
            page: a.page,
            per_page: a.perPage,
            cursor: a.cursor,
          });
          const paged = expectPagedList(res.body, "segments");
          return {
            count: paged.items.length,
            segments: paged.items,
            ...(paged.pagination ? { pagination: paged.pagination } : {}),
          };
        }
        case "refiner_identify_user": {
          const a = args as { id?: string; email?: string; attributes?: Record<string, unknown> };
          const payload: Record<string, unknown> = { ...(a.attributes ?? {}) };
          if (a.id !== undefined) payload.id = a.id;
          if (a.email !== undefined) payload.email = a.email;
          const res = await sendSanitized("POST", "/identify-user", undefined, payload);
          return { result: expectConfirmedWrite(res.body, "identify_user") };
        }
        case "refiner_track_event": {
          const a = args as { event: string; id?: string; email?: string };
          const payload: Record<string, unknown> = { event: a.event };
          if (a.id !== undefined) payload.id = a.id;
          if (a.email !== undefined) payload.email = a.email;
          const res = await sendSanitized("POST", "/track-event", undefined, payload);
          return { result: expectConfirmedWrite(res.body, "track_event") };
        }
        default:
          throw new HttpError(404, `Unknown Refiner tool: ${toolName}`, { code: "refiner_unknown_tool" });
      }
    },
  };
}
