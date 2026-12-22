import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  BROWSERBASE_API_URL,
  BROWSERBASE_TOOL_BY_NAME,
} from "./catalog.js";
export {
  BROWSERBASE_API_URL,
  BROWSERBASE_METHOD,
  BROWSERBASE_TOOLS,
  browserbaseRisk,
  isBrowserbaseConnection,
  isCurrentBrowserbaseCatalogEntry,
} from "./catalog.js";

export type BrowserbaseRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function extractBrowserbaseApiKey(headers: Record<string, string>): string {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-bb-api-key");
  const raw = entry?.[1]?.trim() ?? "";
  if (!raw || /[\r\n]/.test(raw)) {
    throw new HttpError(422, "Browserbase connection is missing a valid X-BB-API-Key credential.", {
      code: "browserbase_credential_missing",
    });
  }
  return raw;
}

function browserbaseHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, "Browserbase rejected the connected API key.", {
      code: "browserbase_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested Browserbase resource was not found.", {
      code: "browserbase_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Browserbase rate limit exceeded. Retry after backing off.", {
      code: "browserbase_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Browserbase rejected the request (HTTP ${status}).`, {
      code: "browserbase_bad_request",
    });
  }
  return new HttpError(502, `Browserbase returned an upstream server error (HTTP ${status}).`, {
    code: "browserbase_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Browserbase returned an unexpected non-object payload for ${context}.`, {
      code: "browserbase_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `Browserbase returned an unexpected non-array payload for ${context}.`, {
      code: "browserbase_invalid_response",
    });
  }
  return value;
}

export function browserbaseClient(
  headers: Record<string, string>,
  request: BrowserbaseRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const apiKey = extractBrowserbaseApiKey(headers);
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("authorization");
    outHeaders.set("X-BB-API-Key", apiKey);
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    baseUrl: BROWSERBASE_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "browserbase_credential_missing",
        message: "Browserbase connection is missing a valid X-BB-API-Key credential.",
      },
      invalidEndpoint: {
        code: "browserbase_invalid_endpoint",
        message: "Browserbase request path escaped the pinned api.browserbase.com/v1 endpoint.",
      },
      deadlineExceeded: {
        code: "browserbase_deadline_exceeded",
        message: "Browserbase request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "browserbase_input_limit",
        message: "Browserbase request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "browserbase_output_limit",
        message: "Browserbase response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "browserbase_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Browserbase write outcome is unknown after a transport error. Inspect browserbase_list_sessions before retrying."
            : "Browserbase request failed due to a network transport error.",
        serverErrorMessage:
          "Browserbase returned a 5xx response during a write. Inspect browserbase_list_sessions before retrying.",
        interruptedMessage:
          "Browserbase write was interrupted before completion. Inspect browserbase_list_sessions before retrying.",
        unparseableWriteMessage:
          "Browserbase write returned an unparseable response. Inspect browserbase_list_sessions before retrying.",
      },
      invalidResponse: {
        code: "browserbase_invalid_response",
        message: "Browserbase returned an invalid JSON response.",
      },
      httpError: browserbaseHttpError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/projects", method: "GET" });
      const projects = assertArray(res.body, "projects");
      return {
        ok: true,
        projectCount: projects.length,
      };
    },
    async invoke(toolName: string, args: unknown) {
      const op = BROWSERBASE_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Browserbase tool: ${toolName}`, {
          code: "browserbase_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new HttpError(400, `Invalid arguments for ${toolName}: ${parsed.error.message}`, {
          code: "browserbase_invalid_arguments",
        });
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "browserbase_list_projects": {
          const res = await transport.send({ path: "/projects", method: "GET" });
          const projects = assertArray(res.body, "list_projects");
          return transport.sanitize({ projects, count: projects.length });
        }
        case "browserbase_get_project": {
          const projectId = encodeURIComponent(String(input.projectId));
          const res = await transport.send({ path: `/projects/${projectId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_project"));
        }
        case "browserbase_get_project_usage": {
          const projectId = encodeURIComponent(String(input.projectId));
          const res = await transport.send({ path: `/projects/${projectId}/usage`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_project_usage"));
        }
        case "browserbase_list_sessions": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.q !== undefined) query.q = input.q;
          const res = await transport.send({ path: "/sessions", method: "GET", query });
          const sessions = assertArray(res.body, "list_sessions");
          return transport.sanitize({ sessions, count: sessions.length });
        }
        case "browserbase_get_session": {
          const sessionId = encodeURIComponent(String(input.sessionId));
          const res = await transport.send({ path: `/sessions/${sessionId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_session"));
        }
        case "browserbase_get_session_logs": {
          const sessionId = encodeURIComponent(String(input.sessionId));
          const res = await transport.send({ path: `/sessions/${sessionId}/logs`, method: "GET" });
          const logs = assertArray(res.body, "get_session_logs");
          return transport.sanitize({ logs, count: logs.length });
        }
        case "browserbase_get_session_debug": {
          const sessionId = encodeURIComponent(String(input.sessionId));
          const res = await transport.send({ path: `/sessions/${sessionId}/debug`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_session_debug"));
        }
        case "browserbase_create_session": {
          const body: Record<string, unknown> = { projectId: input.projectId };
          if (input.keepAlive !== undefined) body.keepAlive = input.keepAlive;
          if (input.timeout !== undefined) body.timeout = input.timeout;
          if (input.region !== undefined) body.region = input.region;
          if (input.userMetadata !== undefined) body.userMetadata = input.userMetadata;
          const res = await transport.send({ path: "/sessions", method: "POST", jsonBody: body });
          const created =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!created || typeof created.id !== "string" || created.id.length === 0) {
            throw new HttpError(
              502,
              "Browserbase create_session succeeded without returning a session id; inspect browserbase_list_sessions before retrying.",
              { code: "browserbase_outcome_unknown" },
            );
          }
          return transport.sanitize(created);
        }
        case "browserbase_update_session": {
          const sessionId = encodeURIComponent(String(input.sessionId));
          const res = await transport.send({
            path: `/sessions/${sessionId}`,
            method: "POST",
            jsonBody: { projectId: input.projectId, status: input.status },
          });
          return transport.sanitize(assertObject(res.body, "update_session"));
        }
        default:
          throw new HttpError(404, `Unknown Browserbase tool: ${toolName}`, {
            code: "browserbase_unknown_tool",
          });
      }
    },
  };
}
