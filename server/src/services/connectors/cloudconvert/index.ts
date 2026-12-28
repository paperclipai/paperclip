import { HttpError, notFound, unprocessable } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { CLOUDCONVERT_API_URL, CLOUDCONVERT_METHOD, cloudconvertOperations } from "./catalog.js";

export {
  CLOUDCONVERT_API_URL,
  CLOUDCONVERT_METHOD,
  CLOUDCONVERT_TOOLS,
  cloudconvertRisk,
  isCurrentCloudconvertCatalogEntry,
} from "./catalog.js";

export type CloudconvertRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 4 * 1024 * 1024;

export function isCloudconvertConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "cloudconvert" &&
    connection.config.connectionMethodKey === CLOUDCONVERT_METHOD &&
    (connection.config.url === CLOUDCONVERT_API_URL || connection.config.url === `${CLOUDCONVERT_API_URL}/`)
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `CloudConvert returned an unexpected ${label} response.`, {
      code: "cloudconvert_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `CloudConvert returned an unexpected ${label} list response.`, {
      code: "cloudconvert_invalid_response",
    });
  }
  return value.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object" && !Array.isArray(item)),
  );
}

function requireWriteData(body: unknown, action: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      502,
      `CloudConvert ${action} returned an empty or malformed 2xx response; inspect existing jobs/tasks before retrying.`,
      { code: "cloudconvert_outcome_unknown" },
    );
  }
  const envelope = body as Record<string, unknown>;
  const data = envelope.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(
      502,
      `CloudConvert ${action} returned an incomplete 2xx response without data; inspect existing jobs/tasks before retrying.`,
      { code: "cloudconvert_outcome_unknown" },
    );
  }
  const obj = data as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
    throw new HttpError(
      502,
      `CloudConvert ${action} returned an incomplete 2xx response without an ID; inspect existing jobs/tasks before retrying.`,
      { code: "cloudconvert_outcome_unknown" },
    );
  }
  return obj;
}

function cloudconvertHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "CloudConvert rejected the API key. Reconnect CloudConvert with a valid API key.", {
      code: "cloudconvert_unauthorized",
    });
  }
  if (status === 402) {
    return new HttpError(402, "CloudConvert account has insufficient conversion credits.", {
      code: "cloudconvert_payment_required",
    });
  }
  if (status === 403) {
    return new HttpError(403, "CloudConvert denied access to this resource. Check API key scopes.", {
      code: "cloudconvert_forbidden",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested CloudConvert resource was not found.", {
      code: "cloudconvert_not_found",
    });
  }
  if (status === 422) {
    return new HttpError(422, "CloudConvert rejected the request parameters.", {
      code: "cloudconvert_unprocessable",
    });
  }
  if (status === 429) {
    return new HttpError(429, "CloudConvert rate-limited this request. Retry shortly.", {
      code: "cloudconvert_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `CloudConvert rejected the request (HTTP ${status}).`, {
      code: "cloudconvert_bad_request",
    });
  }
  return new HttpError(502, `CloudConvert API failed with HTTP ${status}.`, {
    code: "cloudconvert_upstream_error",
  });
}

export function cloudconvertClient(
  headers: Record<string, string>,
  request: CloudconvertRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CLOUDCONVERT_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "cloudconvert_credential_missing",
        message: "Reconnect CloudConvert with a valid API key.",
        pattern: /^Bearer [^\s\r\n]+$/,
      },
      invalidEndpoint: {
        code: "cloudconvert_invalid_endpoint",
        message: "CloudConvert request resolved outside the allowed CloudConvert API origin.",
      },
      deadlineExceeded: {
        code: "cloudconvert_deadline_exceeded",
        message: "CloudConvert request exceeded the execution deadline.",
      },
      inputLimit: {
        code: "cloudconvert_input_limit",
        message: "CloudConvert request body exceeded the maximum allowed size.",
      },
      outputLimit: {
        code: "cloudconvert_output_limit",
        message: "CloudConvert response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "cloudconvert_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "CloudConvert write failed over the network; inspect existing jobs/tasks before retrying."
            : "CloudConvert read failed over the network.",
        serverErrorMessage:
          "CloudConvert returned a server error during a write; inspect existing jobs/tasks before retrying.",
        interruptedMessage:
          "CloudConvert write was interrupted; inspect existing jobs/tasks before retrying.",
        unparseableWriteMessage:
          "CloudConvert write returned an unparseable response; inspect existing jobs/tasks before retrying.",
      },
      invalidResponse: {
        code: "cloudconvert_invalid_response",
        message: "CloudConvert returned an invalid JSON response.",
      },
      httpError: cloudconvertHttpError,
    },
  });

  async function sendSanitized(options: Parameters<typeof transport.send>[0]): Promise<unknown> {
    const response = await transport.send(options);
    return transport.sanitize(response.body);
  }

  async function probe() {
    const body = await sendSanitized({ method: "GET", path: "/users/me" });
    const envelope = asObject(body, "user profile");
    const user = asObject(envelope.data, "user profile data");
    return {
      ok: true,
      user: {
        id: user.id ?? null,
        username: user.username ?? null,
        email: user.email ?? null,
        credits: user.credits ?? null,
        paying: user.paying ?? null,
      },
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const op = cloudconvertOperations.find((entry) => entry.name === name);
    if (!op) throw notFound(`Unknown CloudConvert tool: ${name}`);

    const parsed = op.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw unprocessable(
        issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid CloudConvert arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    switch (name) {
      case "cloudconvert_get_current_user": {
        return probe();
      }
      case "cloudconvert_list_jobs": {
        const query: Record<string, string | number> = {};
        if (typeof args.status === "string") query["filter[status]"] = args.status;
        if (typeof args.tag === "string") query["filter[tag]"] = args.tag;
        if (typeof args.perPage === "number") query.per_page = args.perPage;
        if (typeof args.page === "number") query.page = args.page;
        const body = await sendSanitized({
          method: "GET",
          path: "/jobs",
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        const envelope = asObject(body, "jobs");
        const jobs = asArray(envelope.data, "jobs");
        return { count: jobs.length, jobs, meta: envelope.meta ?? null };
      }
      case "cloudconvert_get_job": {
        const jobId = encodeURIComponent(args.jobId as string);
        const body = await sendSanitized({ method: "GET", path: `/jobs/${jobId}` });
        const envelope = asObject(body, "job");
        return { job: asObject(envelope.data, "job data") };
      }
      case "cloudconvert_list_tasks": {
        const query: Record<string, string | number> = {};
        if (typeof args.jobId === "string") query["filter[job_id]"] = args.jobId;
        if (typeof args.status === "string") query["filter[status]"] = args.status;
        if (typeof args.operation === "string") query["filter[operation]"] = args.operation;
        if (typeof args.perPage === "number") query.per_page = args.perPage;
        if (typeof args.page === "number") query.page = args.page;
        const body = await sendSanitized({
          method: "GET",
          path: "/tasks",
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        const envelope = asObject(body, "tasks");
        const tasks = asArray(envelope.data, "tasks");
        return { count: tasks.length, tasks, meta: envelope.meta ?? null };
      }
      case "cloudconvert_get_task": {
        const taskId = encodeURIComponent(args.taskId as string);
        const body = await sendSanitized({ method: "GET", path: `/tasks/${taskId}` });
        const envelope = asObject(body, "task");
        return { task: asObject(envelope.data, "task data") };
      }
      case "cloudconvert_list_convert_formats": {
        const query: Record<string, string> = {};
        if (typeof args.inputFormat === "string") query["filter[input_format]"] = args.inputFormat;
        if (typeof args.outputFormat === "string") query["filter[output_format]"] = args.outputFormat;
        if (typeof args.engine === "string") query["filter[engine]"] = args.engine;
        const body = await sendSanitized({
          method: "GET",
          path: "/convert/formats",
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        const envelope = asObject(body, "convert formats");
        const formats = asArray(envelope.data, "convert formats");
        return { count: formats.length, formats };
      }
      case "cloudconvert_create_job": {
        const jsonBody: Record<string, unknown> = { tasks: args.tasks };
        if (typeof args.tag === "string") jsonBody.tag = args.tag;
        const body = await sendSanitized({
          method: "POST",
          path: "/jobs",
          jsonBody,
        });
        return { job: requireWriteData(body, "create_job") };
      }
      case "cloudconvert_cancel_task": {
        const taskId = encodeURIComponent(args.taskId as string);
        const body = await sendSanitized({
          method: "POST",
          path: `/tasks/${taskId}/cancel`,
        });
        return { task: requireWriteData(body, "cancel_task") };
      }
      default:
        throw notFound(`Unknown CloudConvert tool: ${name}`);
    }
  }

  return { probe, invoke };
}
