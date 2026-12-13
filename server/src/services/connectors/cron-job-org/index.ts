import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { CRON_JOB_ORG_API_URL, cronJobOrgOperations } from "./catalog.js";
export {
  CRON_JOB_ORG_API_URL,
  CRON_JOB_ORG_METHOD,
  CRON_JOB_ORG_TOOLS,
  cronJobOrgRisk,
  isCurrentCronJobOrgCatalogEntry,
  isCronJobOrgConnection,
} from "./catalog.js";

export type CronJobOrgRequest = GovernedRestRequest;
const MAX_BYTES = 4 * 1024 * 1024;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const optionalBoolean = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

function expectObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "cron_job_org_invalid_response", "cron-job.org returned an invalid response.");
  }
  return value;
}

function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw failure(502, "cron_job_org_invalid_response", `cron-job.org response is missing ${label} array.`);
  }
  return value;
}

function sanitizeJobUrl(value: unknown): string | null {
  const raw = optionalString(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function summarizeJob(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  const jobId = optionalNumber(item.jobId);
  if (jobId === null || !Number.isInteger(jobId)) {
    throw failure(502, "cron_job_org_invalid_response", "cron-job.org job record is missing integer jobId.");
  }
  const auth = record(item.auth);
  return {
    jobId,
    title: optionalString(item.title),
    url: sanitizeJobUrl(item.url),
    enabled: optionalBoolean(item.enabled),
    saveResponses: optionalBoolean(item.saveResponses),
    lastStatus: optionalNumber(item.lastStatus),
    lastDuration: optionalNumber(item.lastDuration),
    lastExecution: optionalNumber(item.lastExecution),
    nextExecution: optionalNumber(item.nextExecution),
    sslCertExpiry: optionalNumber(item.sslCertExpiry),
    requestMethod: optionalNumber(item.requestMethod),
    requestTimeout: optionalNumber(item.requestTimeout),
    redirectSuccess: optionalBoolean(item.redirectSuccess),
    folderId: optionalNumber(item.folderId),
    schedule: isPlainObject(item.schedule) ? item.schedule : null,
    ...(isPlainObject(item.auth) ? { authEnabled: optionalBoolean(auth.enable) } : {}),
    ...(isPlainObject(item.notification) ? { notification: item.notification } : {}),
  };
}

function summarizeHistoryEntry(raw: unknown): Record<string, unknown> {
  const item = expectObject(raw);
  return {
    identifier: optionalString(item.identifier),
    jobId: optionalNumber(item.jobId),
    date: optionalNumber(item.date),
    datePlanned: optionalNumber(item.datePlanned),
    jitter: optionalNumber(item.jitter),
    duration: optionalNumber(item.duration),
    status: optionalNumber(item.status),
    statusText: optionalString(item.statusText),
    httpStatus: optionalNumber(item.httpStatus),
  };
}

export function cronJobOrgClient(
  headers: Record<string, string>,
  request: CronJobOrgRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CRON_JOB_ORG_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Paperclip",
    },
    errors: {
      credentialMissing: {
        code: "cron_job_org_credential_missing",
        message: "Reconnect cron-job.org to restore its API key.",
      },
      invalidEndpoint: {
        code: "cron_job_org_invalid_endpoint",
        message: "Unexpected cron-job.org endpoint.",
      },
      deadlineExceeded: {
        code: "cron_job_org_deadline_exceeded",
        message: "The cron-job.org request timed out. Inspect your jobs before retrying.",
      },
      inputLimit: {
        code: "cron_job_org_input_limit",
        message: "The cron-job.org request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "cron_job_org_output_limit",
        message: "cron-job.org's response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "cron_job_org_outcome_unknown",
        transportMessage: () =>
          "cron-job.org did not return a result. A submitted change may still complete; inspect your jobs before retrying.",
        serverErrorMessage:
          "cron-job.org reported a server error after this write. Inspect your jobs before retrying.",
        interruptedMessage:
          "cron-job.org's response was interrupted. Inspect your jobs before retrying.",
        unparseableWriteMessage:
          "cron-job.org returned an unreadable response after the write was submitted. Inspect your jobs before retrying.",
      },
      invalidResponse: {
        code: "cron_job_org_invalid_response",
        message: "cron-job.org returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "cron_job_org_request_failed",
          status === 401 || status === 403
            ? "cron-job.org denied access. Check the API key and reconnect."
            : status === 429
              ? "cron-job.org rate limited this request. Wait before retrying."
              : status === 404
                ? "cron-job.org could not find the requested job."
                : "cron-job.org could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  async function sendWrite(
    method: "PUT" | "PATCH" | "DELETE",
    path: string,
    jsonBody?: unknown,
  ): Promise<Record<string, unknown>> {
    try {
      const res = await transport.send({ method, path, ...(jsonBody !== undefined ? { jsonBody } : {}) });
      if (!isPlainObject(res.body)) {
        throw failure(
          502,
          "cron_job_org_outcome_unknown",
          "cron-job.org returned a non-object response after the write was submitted. Inspect your jobs before retrying.",
        );
      }
      return res.body;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw failure(
          504,
          "cron_job_org_outcome_unknown",
          "cron-job.org write timed out before confirmation. Inspect your jobs before retrying.",
        );
      }
      throw err;
    }
  }

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/jobs" });
      const body = expectObject(transport.sanitize(res.body));
      const jobs = expectArray(body.jobs, "jobs");
      return {
        ok: true,
        jobCount: jobs.length,
        someFailed: optionalBoolean(body.someFailed) ?? false,
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = cronJobOrgOperations.find((entry) => entry.name === name);
      if (!op) throw failure(404, "cron_job_org_unknown_tool", `Unknown cron-job.org tool: ${name}`);
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "cron_job_org_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid arguments.");
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "cron_job_org_list_jobs": {
          const res = await transport.send({ method: "GET", path: "/jobs" });
          const body = expectObject(res.body);
          const jobs = expectArray(body.jobs, "jobs").map(summarizeJob);
          return transport.sanitize({
            someFailed: optionalBoolean(body.someFailed) ?? false,
            jobs,
          });
        }

        case "cron_job_org_get_job": {
          const jobId = args.jobId as number;
          const res = await transport.send({ method: "GET", path: `/jobs/${jobId}` });
          const body = expectObject(res.body);
          return transport.sanitize({
            jobDetails: summarizeJob(body.jobDetails),
          });
        }

        case "cron_job_org_get_job_history": {
          const jobId = args.jobId as number;
          const res = await transport.send({ method: "GET", path: `/jobs/${jobId}/history` });
          const body = expectObject(res.body);
          const history = expectArray(body.history, "history").map(summarizeHistoryEntry);
          const predictions = expectArray(body.predictions, "predictions").filter(
            (item): item is number => typeof item === "number" && Number.isFinite(item),
          );
          return transport.sanitize({ history, predictions });
        }

        case "cron_job_org_create_job": {
          const job: Record<string, unknown> = {
            url: args.url,
            enabled: (args.enabled as boolean | undefined) ?? false,
          };
          if (args.title !== undefined) job.title = args.title;
          if (args.saveResponses !== undefined) job.saveResponses = args.saveResponses;
          if (args.requestMethod !== undefined) job.requestMethod = args.requestMethod;
          if (args.requestTimeout !== undefined) job.requestTimeout = args.requestTimeout;
          if (args.schedule !== undefined) job.schedule = args.schedule;

          const body = await sendWrite("PUT", "/jobs", { job });
          const jobId = optionalNumber(body.jobId);
          if (jobId === null || !Number.isInteger(jobId)) {
            throw failure(
              502,
              "cron_job_org_outcome_unknown",
              "cron-job.org omitted jobId after write submission. Inspect your jobs before retrying.",
            );
          }
          return transport.sanitize({ jobId });
        }

        case "cron_job_org_update_job": {
          const jobId = args.jobId as number;
          const job: Record<string, unknown> = {};
          if (args.url !== undefined) job.url = args.url;
          if (args.title !== undefined) job.title = args.title;
          if (args.enabled !== undefined) job.enabled = args.enabled;
          if (args.saveResponses !== undefined) job.saveResponses = args.saveResponses;
          if (args.requestMethod !== undefined) job.requestMethod = args.requestMethod;
          if (args.requestTimeout !== undefined) job.requestTimeout = args.requestTimeout;
          if (args.schedule !== undefined) job.schedule = args.schedule;

          await sendWrite("PATCH", `/jobs/${jobId}`, { job });
          return transport.sanitize({ jobId, updated: true });
        }

        case "cron_job_org_delete_job": {
          const jobId = args.jobId as number;
          await sendWrite("DELETE", `/jobs/${jobId}`);
          return transport.sanitize({ jobId, deleted: true });
        }

        default:
          throw failure(404, "cron_job_org_unknown_tool", `Unknown cron-job.org tool: ${name}`);
      }
    },
  };
}
