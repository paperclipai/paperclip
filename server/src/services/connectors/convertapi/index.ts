import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { CONVERTAPI_API_URL, CONVERTAPI_TOOL_BY_NAME } from "./catalog.js";
export {
  CONVERTAPI_API_URL,
  CONVERTAPI_METHOD,
  CONVERTAPI_TOOLS,
  convertapiRisk,
  isConvertapiConnection,
  isCurrentConvertapiCatalogEntry,
} from "./catalog.js";

export type ConvertapiRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function convertapiHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, "ConvertAPI rejected the connected API token.", {
      code: "convertapi_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested ConvertAPI converter or resource was not found.", {
      code: "convertapi_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "ConvertAPI rate or conversion quota limit exceeded.", {
      code: "convertapi_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `ConvertAPI rejected the request (HTTP ${status}).`, {
      code: "convertapi_bad_request",
    });
  }
  return new HttpError(502, `ConvertAPI returned an upstream server error (HTTP ${status}).`, {
    code: "convertapi_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `ConvertAPI returned an unexpected non-object payload for ${context}.`, {
      code: "convertapi_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `ConvertAPI returned an unexpected non-array payload for ${context}.`, {
      code: "convertapi_invalid_response",
    });
  }
  return value;
}

function assertConversionResult(body: unknown): Record<string, unknown> {
  const obj =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  if (!obj || !Array.isArray(obj.Files) || obj.Files.length === 0) {
    throw new HttpError(
      502,
      "ConvertAPI conversion succeeded without returning output Files; check convertapi_get_user quota before retrying.",
      { code: "convertapi_outcome_unknown" },
    );
  }
  return obj;
}

export function convertapiClient(
  headers: Record<string, string>,
  request: ConvertapiRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CONVERTAPI_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "convertapi_credential_missing",
        message: "ConvertAPI connection is missing a valid Bearer API token.",
      },
      invalidEndpoint: {
        code: "convertapi_invalid_endpoint",
        message: "ConvertAPI request path escaped the pinned v2.convertapi.com endpoint.",
      },
      deadlineExceeded: {
        code: "convertapi_deadline_exceeded",
        message: "ConvertAPI request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "convertapi_input_limit",
        message: "ConvertAPI request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "convertapi_output_limit",
        message: "ConvertAPI response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "convertapi_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "ConvertAPI conversion outcome is unknown after a transport error. Check convertapi_get_user quota before retrying."
            : "ConvertAPI request failed due to a network transport error.",
        serverErrorMessage:
          "ConvertAPI returned a 5xx response during a conversion. Check convertapi_get_user quota before retrying.",
        interruptedMessage:
          "ConvertAPI conversion was interrupted before completion. Check convertapi_get_user quota before retrying.",
        unparseableWriteMessage:
          "ConvertAPI conversion returned an unparseable response. Check convertapi_get_user quota before retrying.",
      },
      invalidResponse: {
        code: "convertapi_invalid_response",
        message: "ConvertAPI returned an invalid JSON response.",
      },
      httpError: convertapiHttpError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/user", method: "GET" });
      const user = assertObject(res.body, "user");
      return transport.sanitize({
        ok: true,
        active: user.Active ?? null,
        conversionsTotal: user.ConversionsTotal ?? null,
        conversionsConsumed: user.ConversionsConsumed ?? null,
        secondsLeft: user.SecondsLeft ?? null,
      });
    },
    async invoke(toolName: string, args: unknown) {
      const op = CONVERTAPI_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown ConvertAPI tool: ${toolName}`, {
          code: "convertapi_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new HttpError(400, `Invalid arguments for ${toolName}: ${parsed.error.message}`, {
          code: "convertapi_invalid_arguments",
        });
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "convertapi_get_user": {
          const res = await transport.send({ path: "/user", method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_user"));
        }
        case "convertapi_get_converter_info": {
          const res = await transport.send({
            path: `/info/${input.fromFormat}/to/${input.toFormat}`,
            method: "GET",
          });
          const items = assertArray(res.body, "get_converter_info");
          return transport.sanitize({ converters: items, count: items.length });
        }
        case "convertapi_list_converters": {
          const res = await transport.send({ path: "/info", method: "GET" });
          const all = assertArray(res.body, "list_converters");
          const q = typeof input.query === "string" ? input.query.toLowerCase() : null;
          const tag = typeof input.tag === "string" ? input.tag.toLowerCase() : null;
          const limit = typeof input.limit === "number" ? input.limit : 20;
          const filtered = all.filter((entry) => {
            if (!entry || typeof entry !== "object") return false;
            const rec = entry as Record<string, unknown>;
            if (tag) {
              const tags = Array.isArray(rec.Tags) ? rec.Tags.map((t) => String(t).toLowerCase()) : [];
              if (!tags.includes(tag)) return false;
            }
            if (q) {
              const haystack = `${rec.Name ?? ""} ${rec.Title ?? ""} ${rec.Description ?? ""}`.toLowerCase();
              if (!haystack.includes(q)) return false;
            }
            return true;
          });
          const summaries = filtered.slice(0, limit).map((entry) => {
            const rec = entry as Record<string, unknown>;
            return {
              name: rec.Name ?? null,
              title: rec.Title ?? null,
              tags: Array.isArray(rec.Tags) ? rec.Tags : [],
              description: typeof rec.Description === "string" ? rec.Description.trim() : null,
            };
          });
          return transport.sanitize({
            converters: summaries,
            returned: summaries.length,
            totalMatches: filtered.length,
          });
        }
        case "convertapi_convert_file": {
          const params: Array<Record<string, unknown>> = [];
          if (typeof input.fileUrl === "string") {
            params.push({ Name: "File", FileValue: { Url: input.fileUrl } });
          } else {
            params.push({
              Name: "File",
              FileValue: { Name: input.fileName, Data: input.fileData },
            });
          }
          params.push({ Name: "StoreFile", Value: input.storeFile ?? true });
          const res = await transport.send({
            path: `/convert/${input.fromFormat}/to/${input.toFormat}`,
            method: "POST",
            jsonBody: { Parameters: params },
          });
          return transport.sanitize(assertConversionResult(res.body));
        }
        case "convertapi_convert_web_to_pdf": {
          const params: Array<Record<string, unknown>> = [
            { Name: "Url", Value: input.url },
            { Name: "StoreFile", Value: input.storeFile ?? true },
          ];
          if (input.pageSize !== undefined) params.push({ Name: "PageSize", Value: input.pageSize });
          if (input.pageOrientation !== undefined) {
            params.push({ Name: "PageOrientation", Value: input.pageOrientation });
          }
          const res = await transport.send({
            path: "/convert/web/to/pdf",
            method: "POST",
            jsonBody: { Parameters: params },
          });
          return transport.sanitize(assertConversionResult(res.body));
        }
        case "convertapi_extract_pdf_text": {
          const res = await transport.send({
            path: "/convert/pdf/to/txt",
            method: "POST",
            jsonBody: {
              Parameters: [
                { Name: "File", FileValue: { Url: input.fileUrl } },
                { Name: "StoreFile", Value: input.storeFile ?? true },
              ],
            },
          });
          return transport.sanitize(assertConversionResult(res.body));
        }
        default:
          throw new HttpError(404, `Unknown ConvertAPI tool: ${toolName}`, {
            code: "convertapi_unknown_tool",
          });
      }
    },
  };
}
