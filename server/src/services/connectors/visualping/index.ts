import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  isCurrentVisualpingCatalogEntry,
  isVisualpingConnection,
  VISUALPING_API_URL,
  VISUALPING_TOOLS,
  visualpingOperations,
  visualpingRisk,
} from "./catalog.js";

export {
  isCurrentVisualpingCatalogEntry,
  isVisualpingConnection,
  VISUALPING_API_URL,
  VISUALPING_TOOLS,
  visualpingRisk,
};

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const operationsByName = new Map(visualpingOperations.map((op) => [op.name, op]));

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
        "visualping_outcome_unknown",
        `Visualping returned an incomplete ${label} write response. Inspect existing monitors via visualping_list_jobs before retrying.`,
      );
    }
    throw failure(502, "visualping_invalid_response", `Visualping returned a malformed ${label} response.`);
  }
  return rec;
}

const POSITIVE_WRITE_STATUSES = new Set(["ok", "success", "succeeded", "queued", "launched", "updated", "created"]);
const NUMERIC_ID_RE = /^\d{1,18}$/;

function isValidJobIdValue(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  if (typeof value === "string") return NUMERIC_ID_RE.test(value.trim());
  return false;
}

function expectWriteConfirmation(
  body: unknown,
  label: string,
  options: { allowPositiveStatus?: boolean } = {},
): Record<string, unknown> {
  const rec = expectObject(body, label, true);
  const hasValidId =
    isValidJobIdValue(rec.id) || isValidJobIdValue(rec.jobId) || isValidJobIdValue(rec.job_id);
  const rawStatus = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";
  if (rawStatus && !POSITIVE_WRITE_STATUSES.has(rawStatus)) {
    throw failure(
      502,
      "visualping_outcome_unknown",
      `Visualping ${label} response reported non-success status. Inspect existing monitors via visualping_list_jobs before retrying.`,
    );
  }
  const hasPositiveStatus = options.allowPositiveStatus === true && rawStatus.length > 0;
  if (!hasValidId && !hasPositiveStatus) {
    throw failure(
      502,
      "visualping_outcome_unknown",
      `Visualping ${label} response omitted valid confirmation identifiers. Inspect existing monitors via visualping_list_jobs before retrying.`,
    );
  }
  return rec;
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = operationsByName.get(name);
  if (!operation) {
    throw failure(404, "visualping_tool_not_found", "Visualping action not found.");
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(400, "visualping_invalid_input", `Invalid Visualping input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function visualpingClient(
  headers: Record<string, string>,
  request: RequestFn = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  let pendingReadPostBody: string | null = null;
  const wireRequest: RequestFn = async (url, init) => {
    if (pendingReadPostBody !== null) {
      const body = pendingReadPostBody;
      pendingReadPostBody = null;
      const nextHeaders = new Headers(init.headers);
      nextHeaders.set("Content-Type", "application/json");
      return request(url, { ...init, method: "POST", headers: nextHeaders, body });
    }
    return request(url, init);
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: VISUALPING_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "visualping_missing_credentials",
        message: "Visualping API key is missing.",
      },
      invalidEndpoint: {
        code: "visualping_invalid_endpoint",
        message: "Visualping endpoint URL is not allowed.",
      },
      deadlineExceeded: {
        code: "visualping_deadline_exceeded",
        message: "Visualping request timed out.",
      },
      inputLimit: {
        code: "visualping_input_too_large",
        message: "Visualping request payload exceeded size limit.",
      },
      outputLimit: {
        code: "visualping_output_limit",
        message: "Visualping response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "visualping_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Visualping write failed due to a network error; inspect monitors via visualping_list_jobs before retrying."
            : "Visualping request failed due to a network error.",
        serverErrorMessage: "Visualping returned an upstream server error.",
        interruptedMessage: "Visualping response stream was interrupted.",
        unparseableWriteMessage:
          "Visualping returned an unparseable write response; inspect monitors via visualping_list_jobs before retrying.",
      },
      invalidResponse: {
        code: "visualping_invalid_response",
        message: "Visualping returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "Visualping authentication failed.", { code: "visualping_auth_failed" });
        }
        if (status === 429) {
          return new HttpError(429, "Visualping rate limit exceeded.", { code: "visualping_rate_limited" });
        }
        return new HttpError(status, `Visualping API request failed with HTTP ${status}.`, { code: "visualping_http_error" });
      },
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function probe() {
    const res = await transport.send({
      path: "/jobs",
      method: "GET",
      query: { pageIndex: 0, pageSize: 1 },
    });
    const rec = expectObject(res.body, "jobs");
    if (!Array.isArray(rec.jobs)) {
      throw failure(502, "visualping_invalid_response", "Visualping jobs probe response did not include a jobs list.");
    }
    return sanitize({
      status: "ok",
      totalJobs: typeof rec.totalJobs === "number" ? rec.totalJobs : rec.jobs.length,
      activeJobCount: typeof rec.activeJobCount === "number" ? rec.activeJobCount : null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "visualping_list_jobs": {
        const query: Record<string, unknown> = {};
        if (args.pageIndex !== undefined) query.pageIndex = args.pageIndex;
        if (args.pageSize !== undefined) query.pageSize = args.pageSize;
        if (args.workspaceId !== undefined) query.workspaceId = args.workspaceId;
        const res = await transport.send({ path: "/jobs", method: "GET", query });
        const rec = expectObject(res.body, "jobs");
        if (!Array.isArray(rec.jobs)) {
          throw failure(502, "visualping_invalid_response", "Visualping list jobs response did not include a jobs array.");
        }
        return sanitize(rec);
      }
      case "visualping_get_job": {
        const jobId = encodeURIComponent(String(args.jobId));
        const res = await transport.send({ path: `/jobs/${jobId}`, method: "GET" });
        const rec = expectObject(res.body, "job");
        return sanitize(rec);
      }
      case "visualping_get_report_page": {
        const jsonBody: Record<string, unknown> = {};
        if (args.pageIndex !== undefined) jsonBody.pageIndex = args.pageIndex;
        if (args.pageSize !== undefined) jsonBody.pageSize = args.pageSize;
        if (args.workspaceId !== undefined) jsonBody.workspaceId = args.workspaceId;
        pendingReadPostBody = JSON.stringify(jsonBody);
        try {
          const res = await transport.send({ path: "/jobs/report-page", method: "GET" });
          const rec = expectObject(res.body, "report page");
          return sanitize(rec);
        } finally {
          pendingReadPostBody = null;
        }
      }
      case "visualping_create_job": {
        const jsonBody: Record<string, unknown> = { url: args.url };
        if (args.description !== undefined) jsonBody.description = args.description;
        if (args.interval !== undefined) jsonBody.interval = String(args.interval);
        if (args.mode !== undefined) jsonBody.mode = args.mode;
        if (args.notificationThreshold !== undefined) jsonBody.notificationThreshold = args.notificationThreshold;
        if (args.xpath !== undefined) jsonBody.xpath = args.xpath;
        if (args.workspaceId !== undefined) jsonBody.workspaceId = args.workspaceId;
        const res = await transport.send({ path: "/jobs", method: "POST", jsonBody });
        const rec = expectWriteConfirmation(res.body, "create job");
        return sanitize(rec);
      }
      case "visualping_update_job": {
        const jobId = encodeURIComponent(String(args.jobId));
        const jsonBody: Record<string, unknown> = {};
        if (args.url !== undefined) jsonBody.url = args.url;
        if (args.description !== undefined) jsonBody.description = args.description;
        if (args.interval !== undefined) jsonBody.interval = String(args.interval);
        if (args.mode !== undefined) jsonBody.mode = args.mode;
        if (args.active !== undefined) jsonBody.active = args.active;
        if (args.notificationThreshold !== undefined) jsonBody.notificationThreshold = args.notificationThreshold;
        if (Object.keys(jsonBody).length === 0) {
          throw failure(400, "visualping_invalid_input", "Provide at least one field to update on the Visualping monitor.");
        }
        const res = await transport.send({ path: `/jobs/${jobId}`, method: "PUT", jsonBody });
        const rec = expectWriteConfirmation(res.body, "update job", { allowPositiveStatus: true });
        return sanitize(rec);
      }
      case "visualping_launch_job": {
        const res = await transport.send({
          path: "/jobs/launch",
          method: "POST",
          jsonBody: { jobId: Number(args.jobId) },
        });
        const rec = expectWriteConfirmation(res.body, "launch job", { allowPositiveStatus: true });
        return sanitize(rec);
      }
      default:
        throw failure(404, "visualping_tool_not_found", "Visualping action not found.");
    }
  }

  return { probe, invoke };
}
