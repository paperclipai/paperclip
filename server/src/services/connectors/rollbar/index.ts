import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  ROLLBAR_API_URL,
  ROLLBAR_TOOL_BY_NAME,
  rollbarNumericId,
} from "./catalog.js";
export {
  ROLLBAR_API_URL,
  ROLLBAR_METHOD,
  ROLLBAR_TOOLS,
  isCurrentRollbarCatalogEntry,
  isRollbarConnection,
  rollbarRisk,
} from "./catalog.js";

export type RollbarRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function extractRollbarToken(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "x-rollbar-access-token" && value.trim().length > 0) {
      return value.trim();
    }
    if (lower === "authorization") {
      const stripped = value.replace(/^Bearer\s+/i, "").trim();
      if (stripped.length > 0) return stripped;
    }
  }
  return "";
}

function mapRollbarError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, `Rollbar rejected the Project Access Token (HTTP ${status}).`, {
      code: "rollbar_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Rollbar resource not found.", {
      code: "rollbar_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Rollbar rate limit exceeded.", {
      code: "rollbar_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Rollbar rejected the request (HTTP ${status}).`, {
      code: "rollbar_bad_request",
    });
  }
  return new HttpError(502, `Rollbar returned an upstream server error (HTTP ${status}).`, {
    code: "rollbar_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Rollbar ${context} returned an unexpected non-object response.`, {
      code: "rollbar_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertRollbarResult(body: unknown, context: string): Record<string, unknown> {
  const obj = assertObject(body, context);
  if (obj.err !== 0) {
    throw new HttpError(502, `Rollbar ${context} returned a non-zero err flag.`, {
      code: "rollbar_invalid_response",
    });
  }
  return assertObject(obj.result, `${context}.result`);
}

function assertRollbarList(
  body: unknown,
  key: string,
  context: string,
): { items: unknown[]; page: unknown } {
  const result = assertRollbarResult(body, context);
  if (!Array.isArray(result[key])) {
    throw new HttpError(502, `Rollbar ${context} is missing array field '${key}'.`, {
      code: "rollbar_invalid_response",
    });
  }
  return { items: result[key] as unknown[], page: result.page ?? null };
}

export function rollbarClient(
  headers: Record<string, string>,
  request: RollbarRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const token = extractRollbarToken(headers);
  const bearerHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const wireRequest: RollbarRequest = async (url, init) => {
    const h = new Headers(init.headers);
    h.delete("authorization");
    if (token) h.set("X-Rollbar-Access-Token", token);
    return request(url, { ...init, headers: h });
  };

  const transport = createGovernedRestTransport({
    headers: bearerHeaders,
    request: wireRequest,
    baseUrl: ROLLBAR_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "rollbar_credential_missing",
        message: "Rollbar connection is missing a valid Project Access Token.",
      },
      invalidEndpoint: {
        code: "rollbar_invalid_endpoint",
        message: "Rollbar request path escaped the pinned api.rollbar.com/api/1 endpoint.",
      },
      deadlineExceeded: {
        code: "rollbar_deadline_exceeded",
        message: "Rollbar request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "rollbar_input_limit",
        message: "Rollbar request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "rollbar_output_limit",
        message: "Rollbar response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "rollbar_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Rollbar write outcome is unknown after a transport error. Inspect rollbar_get_item before retrying."
            : "Rollbar request failed due to a network transport error.",
        serverErrorMessage:
          "Rollbar returned a 5xx response during a write. Inspect rollbar_get_item before retrying.",
        interruptedMessage:
          "Rollbar write response was interrupted before completion. Inspect rollbar_get_item before retrying.",
        unparseableWriteMessage:
          "Rollbar write returned an unparseable response. Inspect rollbar_get_item before retrying.",
      },
      invalidResponse: {
        code: "rollbar_invalid_response",
        message: "Rollbar returned an invalid JSON response.",
      },
      httpError: mapRollbarError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({
        path: "/items",
        method: "GET",
        query: { limit: 1 },
      });
      const { items } = assertRollbarList(res.body, "items", "probe");
      const first =
        items[0] && typeof items[0] === "object" && !Array.isArray(items[0])
          ? (items[0] as Record<string, unknown>)
          : null;
      return transport.sanitize({
        ok: true,
        sampleCount: items.length,
        projectSlug: typeof first?.project_slug === "string" ? first.project_slug : null,
      });
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = ROLLBAR_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Rollbar tool: ${toolName}`, {
          code: "rollbar_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new HttpError(
          400,
          `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          { code: "rollbar_invalid_arguments" },
        );
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "rollbar_list_items": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.level !== undefined) query.level = input.level;
          if (input.environment !== undefined) query.environment = input.environment;
          if (input.query !== undefined) query.q = input.query;
          if (input.page !== undefined) query.page = input.page;
          if (input.limit !== undefined) query.limit = input.limit;
          const res = await transport.send({ path: "/items", method: "GET", query });
          const { items, page } = assertRollbarList(res.body, "items", "list_items");
          return transport.sanitize({ items, count: items.length, page });
        }
        case "rollbar_get_item": {
          const res = await transport.send({ path: `/item/${input.itemId}`, method: "GET" });
          const item = assertRollbarResult(res.body, "get_item");
          return transport.sanitize({ item });
        }
        case "rollbar_list_item_instances": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          const res = await transport.send({
            path: `/item/${input.itemId}/instances`,
            method: "GET",
            query,
          });
          const { items, page } = assertRollbarList(res.body, "instances", "list_item_instances");
          return transport.sanitize({ instances: items, count: items.length, page });
        }
        case "rollbar_get_instance": {
          const res = await transport.send({
            path: `/instance/${input.instanceId}`,
            method: "GET",
          });
          const instance = assertRollbarResult(res.body, "get_instance");
          return transport.sanitize({ instance });
        }
        case "rollbar_list_deploys": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          const res = await transport.send({ path: "/deploys", method: "GET", query });
          const { items, page } = assertRollbarList(res.body, "deploys", "list_deploys");
          return transport.sanitize({ deploys: items, count: items.length, page });
        }
        case "rollbar_list_environments": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          const res = await transport.send({ path: "/environments", method: "GET", query });
          const { items, page } = assertRollbarList(res.body, "environments", "list_environments");
          return transport.sanitize({ environments: items, count: items.length, page });
        }
        case "rollbar_update_item": {
          const jsonBody: Record<string, unknown> = {};
          if (input.status !== undefined) jsonBody.status = input.status;
          if (input.level !== undefined) jsonBody.level = input.level;
          if (input.title !== undefined) jsonBody.title = input.title;
          if (input.resolvedInVersion !== undefined) jsonBody.resolved_in_version = input.resolvedInVersion;
          if (input.assignedUserId !== undefined) jsonBody.assigned_user_id = input.assignedUserId;
          if (Object.keys(jsonBody).length === 0) {
            throw new HttpError(
              400,
              "rollbar_update_item requires at least one updatable field (status, level, title, resolvedInVersion, or assignedUserId).",
              { code: "rollbar_invalid_arguments" },
            );
          }
          const res = await transport.send({
            path: `/item/${input.itemId}`,
            method: "PATCH",
            jsonBody,
          });
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const result =
            obj?.err === 0 && obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)
              ? (obj.result as Record<string, unknown>)
              : null;
          const rawId = result?.id;
          const idStr = typeof rawId === "number" || typeof rawId === "string" ? String(rawId) : "";
          if (!result || !rollbarNumericId.safeParse(idStr).success) {
            throw new HttpError(
              502,
              "Rollbar update_item returned an unconfirmed 2xx response; inspect rollbar_get_item before retrying.",
              { code: "rollbar_outcome_unknown" },
            );
          }
          return transport.sanitize({ item: result });
        }
        default:
          throw new HttpError(404, `Unknown Rollbar tool: ${toolName}`, {
            code: "rollbar_unknown_tool",
          });
      }
    },
  };
}
