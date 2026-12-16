import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { DOCUSEAL_API_URL, DOCUSEAL_TOOL_BY_NAME } from "./catalog.js";
export {
  DOCUSEAL_API_URL,
  DOCUSEAL_METHOD,
  DOCUSEAL_TOOLS,
  docusealRisk,
  isCurrentDocusealCatalogEntry,
  isDocusealConnection,
} from "./catalog.js";

export type DocusealRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function extractDocusealToken(headers: Record<string, string>): string {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-auth-token");
  const raw = entry?.[1]?.trim() ?? "";
  if (!raw || /[\r\n]/.test(raw)) {
    throw new HttpError(422, "DocuSeal connection is missing a valid X-Auth-Token credential.", {
      code: "docuseal_credential_missing",
    });
  }
  return raw;
}

function docusealHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, "DocuSeal rejected the connected API key.", {
      code: "docuseal_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested DocuSeal resource was not found.", {
      code: "docuseal_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "DocuSeal rate limit exceeded. Retry after backing off.", {
      code: "docuseal_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `DocuSeal rejected the request (HTTP ${status}).`, {
      code: "docuseal_bad_request",
    });
  }
  return new HttpError(502, `DocuSeal returned an upstream server error (HTTP ${status}).`, {
    code: "docuseal_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `DocuSeal returned an unexpected non-object payload for ${context}.`, {
      code: "docuseal_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertPagedList(value: unknown, context: string): { data: unknown[]; pagination: unknown } {
  const obj = assertObject(value, context);
  if (!Array.isArray(obj.data)) {
    throw new HttpError(502, `DocuSeal returned an unexpected non-array data field for ${context}.`, {
      code: "docuseal_invalid_response",
    });
  }
  return { data: obj.data, pagination: obj.pagination ?? null };
}

export function docusealClient(
  headers: Record<string, string>,
  request: DocusealRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const apiKey = extractDocusealToken(headers);
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("authorization");
    outHeaders.set("X-Auth-Token", apiKey);
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    baseUrl: DOCUSEAL_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "docuseal_credential_missing",
        message: "DocuSeal connection is missing a valid X-Auth-Token credential.",
      },
      invalidEndpoint: {
        code: "docuseal_invalid_endpoint",
        message: "DocuSeal request path escaped the pinned api.docuseal.com endpoint.",
      },
      deadlineExceeded: {
        code: "docuseal_deadline_exceeded",
        message: "DocuSeal request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "docuseal_input_limit",
        message: "DocuSeal request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "docuseal_output_limit",
        message: "DocuSeal response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "docuseal_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "DocuSeal write outcome is unknown after a transport error. Inspect docuseal_list_submissions before retrying."
            : "DocuSeal request failed due to a network transport error.",
        serverErrorMessage:
          "DocuSeal returned a 5xx response during a write. Inspect docuseal_list_submissions before retrying.",
        interruptedMessage:
          "DocuSeal write was interrupted before completion. Inspect docuseal_list_submissions before retrying.",
        unparseableWriteMessage:
          "DocuSeal write returned an unparseable response. Inspect docuseal_list_submissions before retrying.",
      },
      invalidResponse: {
        code: "docuseal_invalid_response",
        message: "DocuSeal returned an invalid JSON response.",
      },
      httpError: docusealHttpError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/templates", method: "GET", query: { limit: 1 } });
      const { data } = assertPagedList(res.body, "templates");
      return {
        ok: true,
        templateSampleCount: data.length,
      };
    },
    async invoke(toolName: string, args: unknown) {
      const op = DOCUSEAL_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown DocuSeal tool: ${toolName}`, {
          code: "docuseal_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new HttpError(400, `Invalid arguments for ${toolName}: ${parsed.error.message}`, {
          code: "docuseal_invalid_arguments",
        });
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "docuseal_list_templates": {
          const query: Record<string, unknown> = {};
          if (input.q !== undefined) query.q = input.q;
          if (input.folder !== undefined) query.folder = input.folder;
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.after !== undefined) query.after = input.after;
          const res = await transport.send({ path: "/templates", method: "GET", query });
          const { data, pagination } = assertPagedList(res.body, "list_templates");
          return transport.sanitize({ templates: data, count: data.length, pagination });
        }
        case "docuseal_get_template": {
          const res = await transport.send({ path: `/templates/${input.templateId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_template"));
        }
        case "docuseal_list_submissions": {
          const query: Record<string, unknown> = {};
          if (input.templateId !== undefined) query.template_id = input.templateId;
          if (input.status !== undefined) query.status = input.status;
          if (input.q !== undefined) query.q = input.q;
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.after !== undefined) query.after = input.after;
          const res = await transport.send({ path: "/submissions", method: "GET", query });
          const { data, pagination } = assertPagedList(res.body, "list_submissions");
          return transport.sanitize({ submissions: data, count: data.length, pagination });
        }
        case "docuseal_get_submission": {
          const res = await transport.send({ path: `/submissions/${input.submissionId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_submission"));
        }
        case "docuseal_list_submitters": {
          const query: Record<string, unknown> = {};
          if (input.submissionId !== undefined) query.submission_id = input.submissionId;
          if (input.q !== undefined) query.q = input.q;
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.after !== undefined) query.after = input.after;
          const res = await transport.send({ path: "/submitters", method: "GET", query });
          const { data, pagination } = assertPagedList(res.body, "list_submitters");
          return transport.sanitize({ submitters: data, count: data.length, pagination });
        }
        case "docuseal_get_submitter": {
          const res = await transport.send({ path: `/submitters/${input.submitterId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_submitter"));
        }
        case "docuseal_create_submission": {
          const body: Record<string, unknown> = {
            template_id: input.templateId,
            submitters: input.submitters,
          };
          if (input.sendEmail !== undefined) body.send_email = input.sendEmail;
          if (input.order !== undefined) body.order = input.order;
          const res = await transport.send({ path: "/submissions", method: "POST", jsonBody: body });
          if (Array.isArray(res.body)) {
            const first = res.body[0];
            if (!first || typeof first !== "object" || typeof (first as Record<string, unknown>).id !== "number") {
              throw new HttpError(
                502,
                "DocuSeal create_submission succeeded without returning submitter IDs; inspect docuseal_list_submissions before retrying.",
                { code: "docuseal_outcome_unknown" },
              );
            }
            return transport.sanitize({ submitters: res.body, count: res.body.length });
          }
          if (
            !res.body ||
            typeof res.body !== "object" ||
            typeof (res.body as Record<string, unknown>).id !== "number"
          ) {
            throw new HttpError(
              502,
              "DocuSeal create_submission succeeded without returning a submission id; inspect docuseal_list_submissions before retrying.",
              { code: "docuseal_outcome_unknown" },
            );
          }
          return transport.sanitize(res.body);
        }
        case "docuseal_archive_submission": {
          const res = await transport.send({
            path: `/submissions/${input.submissionId}`,
            method: "DELETE",
          });
          return transport.sanitize(assertObject(res.body, "archive_submission"));
        }
        default:
          throw new HttpError(404, `Unknown DocuSeal tool: ${toolName}`, {
            code: "docuseal_unknown_tool",
          });
      }
    },
  };
}
