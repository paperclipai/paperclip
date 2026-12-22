import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  isCurrentOrshotCatalogEntry,
  isOrshotConnection,
  ORSHOT_API_URL,
  ORSHOT_TOOLS,
  orshotOperations,
  orshotRisk,
} from "./catalog.js";

export {
  isCurrentOrshotCatalogEntry,
  isOrshotConnection,
  ORSHOT_API_URL,
  ORSHOT_TOOLS,
  orshotRisk,
};

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const operationsByName = new Map(orshotOperations.map((op) => [op.name, op]));

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function expectObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) {
    if (isWrite) {
      throw failure(
        502,
        "orshot_outcome_unknown",
        `Orshot returned an incomplete ${label} write response. Inspect existing assets or credits before retrying.`,
      );
    }
    throw failure(502, "orshot_invalid_response", `Orshot returned a malformed ${label} response.`);
  }
  return rec;
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = operationsByName.get(name);
  if (!operation) {
    throw failure(404, "orshot_tool_not_found", "Orshot action not found.");
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(400, "orshot_invalid_input", `Invalid Orshot input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function orshotClient(
  headers: Record<string, string>,
  request: RequestFn = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: ORSHOT_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "orshot_missing_credentials",
        message: "Orshot API key is missing.",
      },
      invalidEndpoint: {
        code: "orshot_invalid_endpoint",
        message: "Orshot endpoint URL is not allowed.",
      },
      deadlineExceeded: {
        code: "orshot_deadline_exceeded",
        message: "Orshot request timed out.",
      },
      inputLimit: {
        code: "orshot_input_too_large",
        message: "Orshot request payload exceeded size limit.",
      },
      outputLimit: {
        code: "orshot_output_limit",
        message: "Orshot response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "orshot_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Orshot write failed due to a network error; the write or render may have completed and consumed credits. Inspect existing brand assets or account credits before retrying."
            : "Orshot request failed due to a network error.",
        serverErrorMessage:
          "Orshot returned an upstream server error; the write or render may have completed and consumed credits. Inspect existing brand assets or account credits before retrying.",
        interruptedMessage:
          "Orshot response stream was interrupted; the write or render may have completed and consumed credits. Inspect existing brand assets or account credits before retrying.",
        unparseableWriteMessage:
          "Orshot returned an unparseable write response; the write or render may have completed and consumed credits. Inspect existing brand assets or account credits before retrying.",
      },
      invalidResponse: {
        code: "orshot_invalid_response",
        message: "Orshot returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "Orshot authentication failed.", { code: "orshot_auth_failed" });
        }
        if (status === 429) {
          return new HttpError(429, "Orshot rate limit exceeded.", { code: "orshot_rate_limited" });
        }
        return new HttpError(status, `Orshot API request failed with HTTP ${status}.`, { code: "orshot_http_error" });
      },
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function probe() {
    const res = await transport.send({ path: "/me", method: "GET" });
    const rec = expectObject(res.body, "account");
    const data = expectObject(rec.data, "account data");
    const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
    const firstWorkspace = asRecord(workspaces[0]);
    return sanitize({
      status: "ok",
      userId: typeof data.user_id === "string" ? data.user_id : null,
      workspaceName: typeof firstWorkspace?.name === "string" ? firstWorkspace.name : null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "orshot_get_account": {
        const res = await transport.send({ path: "/me", method: "GET" });
        const rec = expectObject(res.body, "account");
        const data = expectObject(rec.data, "account data");
        return sanitize(data);
      }
      case "orshot_list_brand_colors": {
        const query: Record<string, unknown> = {};
        if (typeof args.tag === "string") query.tag = args.tag;
        const res = await transport.send({ path: "/brand-assets/colors/get", method: "GET", query });
        const rec = expectObject(res.body, "brand colors");
        if (!Array.isArray(rec.data)) {
          throw failure(502, "orshot_invalid_response", "Orshot brand colors response did not include a data array.");
        }
        return sanitize({ count: rec.data.length, colors: rec.data });
      }
      case "orshot_list_brand_images": {
        const query: Record<string, unknown> = {};
        if (typeof args.tag === "string") query.tag = args.tag;
        const res = await transport.send({ path: "/brand-assets/images/get", method: "GET", query });
        const rec = expectObject(res.body, "brand images");
        if (!Array.isArray(rec.data)) {
          throw failure(502, "orshot_invalid_response", "Orshot brand images response did not include a data array.");
        }
        return sanitize({ count: rec.data.length, images: rec.data });
      }
      case "orshot_list_studio_templates": {
        const res = await transport.send({ path: "/studio/templates", method: "GET" });
        if (Array.isArray(res.body)) {
          return sanitize({ count: res.body.length, templates: res.body });
        }
        const rec = expectObject(res.body, "studio templates");
        if (Array.isArray(rec.data)) {
          return sanitize({ count: rec.data.length, templates: rec.data });
        }
        if (Array.isArray(rec.templates)) {
          return sanitize({ count: rec.templates.length, templates: rec.templates });
        }
        throw failure(502, "orshot_invalid_response", "Orshot studio templates response did not include a templates list.");
      }
      case "orshot_create_brand_color": {
        const jsonBody: Record<string, unknown> = {
          value: args.value,
          type: "hex",
        };
        if (args.tags !== undefined) jsonBody.tags = args.tags;
        let res;
        try {
          res = await transport.send({ path: "/brand-assets/colors/create", method: "POST", jsonBody });
        } catch (err) {
          if (err instanceof HttpError && err.status === 504) {
            throw failure(
              504,
              "orshot_outcome_unknown",
              "Orshot create brand color timed out; the write may have completed. Inspect existing brand colors before retrying.",
            );
          }
          throw err;
        }
        const rec = expectObject(res.body, "create brand color", true);
        const data = asRecord(rec.data) ?? rec;
        const id = data.id;
        const hasValidId =
          (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
          (typeof id === "string" && id.trim().length > 0);
        if (!hasValidId) {
          throw failure(
            502,
            "orshot_outcome_unknown",
            "Orshot create brand color response omitted asset id. Inspect brand colors before retrying.",
          );
        }
        return sanitize(data);
      }
      case "orshot_render_studio_template": {
        const jsonBody: Record<string, unknown> = {
          templateId: args.templateId,
          response: {
            type: args.responseType ?? "url",
            format: args.format ?? "png",
          },
        };
        if (args.modifications !== undefined) jsonBody.modifications = args.modifications;
        let res;
        try {
          res = await transport.send({ path: "/studio/render", method: "POST", jsonBody });
        } catch (err) {
          if (err instanceof HttpError && err.status === 504) {
            throw failure(
              504,
              "orshot_outcome_unknown",
              "Orshot studio render timed out; the render may have completed and consumed credits. Check account credit balance before retrying.",
            );
          }
          throw err;
        }
        const rec = expectObject(res.body, "studio render", true);
        const data = asRecord(rec.data) ?? rec;
        const content = data.content ?? data.url;
        if (typeof content !== "string" || content.trim().length === 0) {
          throw failure(
            502,
            "orshot_outcome_unknown",
            "Orshot studio render response omitted rendered content URL. Check account credit balance before retrying.",
          );
        }
        return sanitize(data);
      }
      default:
        throw failure(404, "orshot_tool_not_found", "Orshot action not found.");
    }
  }

  return { probe, invoke };
}
