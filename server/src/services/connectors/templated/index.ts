import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  TEMPLATED_API_URL,
  TEMPLATED_TOOL_BY_NAME,
  templatedSafeId,
} from "./catalog.js";
export {
  TEMPLATED_API_URL,
  TEMPLATED_METHOD,
  TEMPLATED_TOOLS,
  isCurrentTemplatedCatalogEntry,
  isTemplatedConnection,
  templatedRisk,
} from "./catalog.js";

export type TemplatedRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function mapTemplatedError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, `Templated rejected the API key (HTTP ${status}).`, {
      code: "templated_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Templated resource not found.", {
      code: "templated_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Templated rate limit or credit quota exceeded.", {
      code: "templated_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Templated rejected the request (HTTP ${status}).`, {
      code: "templated_bad_request",
    });
  }
  return new HttpError(502, `Templated returned an upstream server error (HTTP ${status}).`, {
    code: "templated_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Templated ${context} returned an unexpected non-object response.`, {
      code: "templated_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `Templated ${context} returned an unexpected non-array response.`, {
      code: "templated_invalid_response",
    });
  }
  return value;
}

export function templatedClient(
  headers: Record<string, string>,
  request: TemplatedRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TEMPLATED_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "templated_credential_missing",
        message: "Templated connection is missing a valid Bearer API key.",
      },
      invalidEndpoint: {
        code: "templated_invalid_endpoint",
        message: "Templated request path escaped the pinned api.templated.io/v1 endpoint.",
      },
      deadlineExceeded: {
        code: "templated_deadline_exceeded",
        message: "Templated request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "templated_input_limit",
        message: "Templated request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "templated_output_limit",
        message: "Templated response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "templated_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Templated write outcome is unknown after a transport error. Inspect templated_list_renders or templated_list_templates before retrying."
            : "Templated request failed due to a network transport error.",
        serverErrorMessage:
          "Templated returned a 5xx response during a write. Inspect templated_list_renders or templated_list_templates before retrying.",
        interruptedMessage:
          "Templated write response was interrupted before completion. Inspect templated_list_renders or templated_list_templates before retrying.",
        unparseableWriteMessage:
          "Templated write returned an unparseable response. Inspect templated_list_renders or templated_list_templates before retrying.",
      },
      invalidResponse: {
        code: "templated_invalid_response",
        message: "Templated returned an invalid JSON response.",
      },
      httpError: mapTemplatedError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/account", method: "GET" });
      const account = assertObject(res.body, "probe");
      return transport.sanitize({
        ok: true,
        teamId: typeof account.teamId === "string" ? account.teamId : null,
        teamName: typeof account.teamName === "string" ? account.teamName : null,
        plan: typeof account.plan === "string" ? account.plan : null,
        apiUsage: typeof account.apiUsage === "number" ? account.apiUsage : null,
        apiQuota: typeof account.apiQuota === "number" ? account.apiQuota : null,
      });
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = TEMPLATED_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Templated tool: ${toolName}`, {
          code: "templated_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new HttpError(
          400,
          `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          { code: "templated_invalid_arguments" },
        );
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "templated_get_account": {
          const res = await transport.send({ path: "/account", method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_account"));
        }
        case "templated_list_templates": {
          const query: Record<string, unknown> = {};
          if (input.query !== undefined) query.query = input.query;
          if (input.page !== undefined) query.page = input.page;
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.width !== undefined) query.width = input.width;
          if (input.height !== undefined) query.height = input.height;
          if (input.includeLayers !== undefined) query.includeLayers = input.includeLayers;
          const res = await transport.send({ path: "/templates", method: "GET", query });
          const templates = assertArray(res.body, "list_templates");
          return transport.sanitize({ templates, count: templates.length });
        }
        case "templated_get_template": {
          const res = await transport.send({ path: `/template/${input.templateId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_template"));
        }
        case "templated_list_template_layers": {
          const query: Record<string, unknown> = {};
          if (input.includeLockedLayers !== undefined) {
            query.includeLockedLayers = input.includeLockedLayers;
          }
          const res = await transport.send({
            path: `/template/${input.templateId}/layers`,
            method: "GET",
            query,
          });
          const layers = assertArray(res.body, "list_template_layers");
          return transport.sanitize({ layers, count: layers.length });
        }
        case "templated_list_renders": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.limit !== undefined) query.limit = input.limit;
          const res = await transport.send({ path: "/renders", method: "GET", query });
          const renders = assertArray(res.body, "list_renders");
          return transport.sanitize({ renders, count: renders.length });
        }
        case "templated_list_folders": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.limit !== undefined) query.limit = input.limit;
          const res = await transport.send({ path: "/folders", method: "GET", query });
          const folders = assertArray(res.body, "list_folders");
          return transport.sanitize({ folders, count: folders.length });
        }
        case "templated_create_render": {
          const jsonBody: Record<string, unknown> = {
            template: input.templateId,
            layers: input.layers,
          };
          if (input.format !== undefined) jsonBody.format = input.format;
          if (input.transparent !== undefined) jsonBody.transparent = input.transparent;
          if (input.async !== undefined) jsonBody.async = input.async;
          if (input.name !== undefined) jsonBody.name = input.name;
          const res = await transport.send({
            path: "/render",
            method: "POST",
            jsonBody,
          });
          const render =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!render || !templatedSafeId.safeParse(render.id).success) {
            throw new HttpError(
              502,
              "Templated create_render returned an unconfirmed 2xx response; inspect templated_list_renders before retrying.",
              { code: "templated_outcome_unknown" },
            );
          }
          return transport.sanitize(render);
        }
        case "templated_delete_template": {
          const res = await transport.send({
            path: `/template/${input.templateId}`,
            method: "DELETE",
          });
          if (res.status === 204) {
            return transport.sanitize({ deleted: true, templateId: input.templateId });
          }
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const idMatches = obj?.id === undefined || obj.id === input.templateId;
          const confirmed = obj !== null && obj.deleted === true && idMatches;
          if (!confirmed) {
            throw new HttpError(
              502,
              "Templated delete_template returned an unconfirmed 2xx response; inspect templated_list_templates before retrying.",
              { code: "templated_outcome_unknown" },
            );
          }
          return transport.sanitize({ deleted: true, template: obj });
        }
        default:
          throw new HttpError(404, `Unknown Templated tool: ${toolName}`, {
            code: "templated_unknown_tool",
          });
      }
    },
  };
}
