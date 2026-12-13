import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  BUGSNAG_API_URL,
  BUGSNAG_METHOD,
  BUGSNAG_TOOLS,
  bugsnagOperations,
  bugsnagRisk,
  isCurrentBugsnagCatalogEntry,
} from "./catalog.js";

export { BUGSNAG_API_URL, BUGSNAG_METHOD, BUGSNAG_TOOLS, bugsnagRisk, isCurrentBugsnagCatalogEntry };

export type BugsnagRequest = GovernedRestRequest;

const BUGSNAG_BY_NAME = new Map(bugsnagOperations.map((op) => [op.name, op]));

export function isBugsnagConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const cfg = connection.config ?? {};
  return (
    connection.transport === "rest_api" &&
    cfg.sourceTemplateKey === "bugsnag" &&
    cfg.connectionMethodKey === BUGSNAG_METHOD &&
    (cfg.url === undefined || cfg.url === BUGSNAG_API_URL || cfg.url === `${BUGSNAG_API_URL}/`)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stripProjectSecrets(item: unknown): unknown {
  const rec = asRecord(item);
  if (!rec) return item;
  const { api_key: _ignored, ...rest } = rec;
  return rest;
}

function bugsnagHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Bugsnag rejected the Personal Auth Token. Reconnect Bugsnag with a valid token.", {
      code: "bugsnag_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Bugsnag denied access to this resource.", { code: "bugsnag_forbidden" });
  }
  if (status === 404) {
    return new HttpError(404, "Bugsnag resource not found.", { code: "bugsnag_not_found" });
  }
  if (status === 429) {
    return new HttpError(429, "Bugsnag rate limit exceeded; retry shortly.", { code: "bugsnag_rate_limited" });
  }
  return new HttpError(502, `Bugsnag API request failed with HTTP ${status}.`, { code: "bugsnag_upstream_error" });
}

export function bugsnagClient(
  headers: Record<string, string>,
  request: BugsnagRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1] ?? "";
  const token = rawAuth.replace(/^(?:Bearer|token)\s+/i, "").trim();
  const normalizedHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const wireRequest: BugsnagRequest = (url, init) => {
    const wireHeaders = new Headers(init.headers);
    wireHeaders.set("Authorization", `token ${token}`);
    wireHeaders.set("X-Version", "2");
    wireHeaders.set("Accept", "application/json");
    return request(url, { ...init, headers: wireHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: normalizedHeaders,
    request: wireRequest,
    baseUrl: BUGSNAG_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { "X-Version": "2", Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "bugsnag_unauthorized",
        message: "Missing Bugsnag Personal Auth Token. Reconnect Bugsnag with a valid token.",
      },
      invalidEndpoint: {
        code: "bugsnag_invalid_endpoint",
        message: "Bugsnag request URL must stay on https://api.bugsnag.com.",
      },
      deadlineExceeded: {
        code: "bugsnag_deadline_exceeded",
        message: "Bugsnag request exceeded deadline.",
      },
      inputLimit: {
        code: "bugsnag_input_limit",
        message: "Bugsnag request body exceeded size limit.",
      },
      outputLimit: {
        code: "bugsnag_output_limit",
        message: "Bugsnag response exceeded the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "bugsnag_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Bugsnag write request failed in transit; inspect the target error before retrying."
            : "Bugsnag request failed in transit.",
        serverErrorMessage: "Bugsnag returned a server error during a write; inspect the target error before retrying.",
        interruptedMessage: "Bugsnag write response was interrupted; inspect the target error before retrying.",
        unparseableWriteMessage:
          "Bugsnag returned an unparseable write response; inspect the target error before retrying.",
      },
      invalidResponse: {
        code: "bugsnag_bad_response",
        message: "Bugsnag returned an invalid JSON response.",
      },
      httpError: bugsnagHttpError,
    },
  });

function extractNextOffset(headers: Headers): string | undefined {
  const link = headers.get("link");
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const m = /<([^>]+)>\s*;\s*[^,]*\brel="?next"?/i.exec(part);
    if (!m?.[1]) continue;
    try {
      const parsed = new URL(m[1], BUGSNAG_API_URL);
      if (parsed.origin !== BUGSNAG_API_URL) continue;
      const offset = parsed.searchParams.get("offset")?.trim();
      if (offset) return offset;
    } catch {
      continue;
    }
  }
  return undefined;
}

  async function sendSanitized(
    method: "GET" | "POST" | "PATCH",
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
    return { status: res.status, headers: res.headers, body: transport.sanitize(res.body) };
  }

  function expectArray(body: unknown, label: string): unknown[] {
    if (!Array.isArray(body)) {
      throw new HttpError(502, `Bugsnag returned an unexpected ${label} payload.`, {
        code: "bugsnag_bad_response",
      });
    }
    return body;
  }

  function expectConfirmedWrite(body: unknown, action: string): Record<string, unknown> {
    const rec = asRecord(body);
    if (!rec || typeof rec.id !== "string" || rec.id.trim().length === 0) {
      throw new HttpError(
        502,
        `Bugsnag returned an incomplete ${action} response; inspect the target error before retrying.`,
        { code: "bugsnag_outcome_unknown" },
      );
    }
    return rec;
  }

  return {
    async probe() {
      const res = await sendSanitized("GET", "/user/organizations", { per_page: 1 });
      const orgs = expectArray(res.body, "organizations");
      const first = asRecord(orgs[0]);
      return {
        ok: true,
        organizationCount: orgs.length,
        ...(first ? { organization: { id: first.id, name: first.name, slug: first.slug } } : {}),
      };
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = BUGSNAG_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Bugsnag tool: ${toolName}`, { code: "bugsnag_unknown_tool" });
      }
      const parsed = (op.schema as z.ZodType).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new HttpError(422, `Invalid Bugsnag arguments (${path}${issue?.message ?? "validation failed"}).`, {
          code: "bugsnag_invalid_arguments",
        });
      }
      const args = parsed.data;

      switch (toolName) {
        case "bugsnag_list_organizations": {
          const a = args as { perPage?: number; offset?: string; admin?: boolean };
          const res = await sendSanitized("GET", "/user/organizations", {
            per_page: a.perPage,
            offset: a.offset,
            admin: a.admin,
          });
          const organizations = expectArray(res.body, "organizations");
          const nextOffset = extractNextOffset(res.headers);
          return {
            count: organizations.length,
            organizations,
            hasMore: Boolean(nextOffset),
            ...(nextOffset ? { nextOffset } : {}),
          };
        }
        case "bugsnag_list_projects": {
          const a = args as {
            organizationId: string;
            perPage?: number;
            offset?: string;
            sort?: string;
            direction?: string;
            query?: string;
          };
          const res = await sendSanitized(
            "GET",
            `/organizations/${encodeURIComponent(a.organizationId)}/projects`,
            { per_page: a.perPage, offset: a.offset, sort: a.sort, direction: a.direction, q: a.query },
          );
          const projects = expectArray(res.body, "projects").map(stripProjectSecrets);
          const nextOffset = extractNextOffset(res.headers);
          return {
            count: projects.length,
            projects,
            hasMore: Boolean(nextOffset),
            ...(nextOffset ? { nextOffset } : {}),
          };
        }
        case "bugsnag_list_collaborators": {
          const a = args as { organizationId: string; perPage?: number; offset?: string };
          const res = await sendSanitized(
            "GET",
            `/organizations/${encodeURIComponent(a.organizationId)}/collaborators`,
            { per_page: a.perPage, offset: a.offset },
          );
          const collaborators = expectArray(res.body, "collaborators");
          const nextOffset = extractNextOffset(res.headers);
          return {
            count: collaborators.length,
            collaborators,
            hasMore: Boolean(nextOffset),
            ...(nextOffset ? { nextOffset } : {}),
          };
        }
        case "bugsnag_list_errors": {
          const a = args as { projectId: string; perPage?: number; offset?: string; sort?: string; direction?: string };
          const res = await sendSanitized(
            "GET",
            `/projects/${encodeURIComponent(a.projectId)}/errors`,
            { per_page: a.perPage, offset: a.offset, sort: a.sort, direction: a.direction },
          );
          const errors = expectArray(res.body, "errors");
          const nextOffset = extractNextOffset(res.headers);
          return {
            count: errors.length,
            errors,
            hasMore: Boolean(nextOffset),
            ...(nextOffset ? { nextOffset } : {}),
          };
        }
        case "bugsnag_get_error": {
          const a = args as { projectId: string; errorId: string };
          const res = await sendSanitized(
            "GET",
            `/projects/${encodeURIComponent(a.projectId)}/errors/${encodeURIComponent(a.errorId)}`,
          );
          const error = asRecord(res.body);
          if (!error) {
            throw new HttpError(502, "Bugsnag returned an unexpected error payload.", {
              code: "bugsnag_bad_response",
            });
          }
          return { error };
        }
        case "bugsnag_list_releases": {
          const a = args as { projectId: string; perPage?: number; offset?: string; releaseStage?: string };
          const res = await sendSanitized(
            "GET",
            `/projects/${encodeURIComponent(a.projectId)}/releases`,
            { per_page: a.perPage, offset: a.offset, release_stage_name: a.releaseStage },
          );
          const releases = expectArray(res.body, "releases");
          const nextOffset = extractNextOffset(res.headers);
          return {
            count: releases.length,
            releases,
            hasMore: Boolean(nextOffset),
            ...(nextOffset ? { nextOffset } : {}),
          };
        }
        case "bugsnag_update_error": {
          const a = args as { projectId: string; errorId: string; operation: string; severity?: string };
          const payload: Record<string, unknown> = { operation: a.operation };
          if (a.severity !== undefined) payload.severity = a.severity;
          const res = await sendSanitized(
            "PATCH",
            `/projects/${encodeURIComponent(a.projectId)}/errors/${encodeURIComponent(a.errorId)}`,
            undefined,
            payload,
          );
          return { error: expectConfirmedWrite(res.body, "update_error") };
        }
        case "bugsnag_create_comment": {
          const a = args as { projectId: string; errorId: string; message: string };
          const res = await sendSanitized(
            "POST",
            `/projects/${encodeURIComponent(a.projectId)}/errors/${encodeURIComponent(a.errorId)}/comments`,
            undefined,
            { message: a.message },
          );
          return { comment: expectConfirmedWrite(res.body, "create_comment") };
        }
        default:
          throw new HttpError(404, `Unknown Bugsnag tool: ${toolName}`, { code: "bugsnag_unknown_tool" });
      }
    },
  };
}
