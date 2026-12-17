import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TRIGGER_DEV_API_URL, triggerDevOperations } from "./catalog.js";

export {
  TRIGGER_DEV_API_URL,
  TRIGGER_DEV_METHOD,
  TRIGGER_DEV_TOOLS,
  isCurrentTriggerDevCatalogEntry,
  isTriggerDevConnection,
  triggerDevRisk,
} from "./catalog.js";

export type TriggerDevRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function triggerDevClient(
  headers: Record<string, string>,
  request: TriggerDevRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TRIGGER_DEV_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "trigger_dev_credential_missing",
        message: "Reconnect Trigger.dev to restore its secret API key.",
      },
      invalidEndpoint: { code: "trigger_dev_invalid_endpoint", message: "Unexpected Trigger.dev endpoint." },
      deadlineExceeded: { code: "trigger_dev_deadline_exceeded", message: "The Trigger.dev request timed out." },
      inputLimit: { code: "trigger_dev_input_limit", message: "The Trigger.dev request exceeds 4 MiB." },
      outputLimit: { code: "trigger_dev_output_limit", message: "Trigger.dev's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "trigger_dev_outcome_unknown",
        transportMessage: () => "Trigger.dev did not return a result. Inspect recent runs before retrying.",
        serverErrorMessage: "Trigger.dev reported an error after this write. Inspect recent runs before retrying.",
        interruptedMessage: "Trigger.dev's response was interrupted.",
        unparseableWriteMessage: "Trigger.dev returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "trigger_dev_invalid_response", message: "Trigger.dev returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "trigger_dev_request_failed",
          status === 401 || status === 403
            ? "Trigger.dev denied access. Check your environment secret key (tr_dev_ / tr_prod_) and reconnect."
            : status === 404
              ? "Trigger.dev could not find the requested run, task, schedule, or queue."
              : status === 429
                ? "Trigger.dev rate limited this request. Wait before retrying."
                : "Trigger.dev could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({
      path: "/runs",
      method: "GET",
      query: { "page[size]": 1 },
    });
    const body = record(response.body);
    if (!Array.isArray(body.data)) {
      throw failure(502, "trigger_dev_invalid_response", "Trigger.dev did not return a valid runs list.");
    }
    return sanitize({
      status: "ok",
      runSampleCount: body.data.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = triggerDevOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "trigger_dev_tool_not_found", "Trigger.dev action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) {
      throw failure(422, "trigger_dev_arguments_invalid", "Invalid Trigger.dev action arguments.");
    }
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "trigger_dev_list_runs": {
        const query: Record<string, unknown> = {
          "page[size]": (args.pageSize as number | undefined) ?? 20,
        };
        if (typeof args.after === "string") query["page[after]"] = args.after;
        if (Array.isArray(args.status)) query["filter[status]"] = (args.status as string[]).join(",");
        if (Array.isArray(args.taskIdentifier)) query["filter[taskIdentifier]"] = (args.taskIdentifier as string[]).join(",");
        if (Array.isArray(args.tag)) query["filter[tag]"] = (args.tag as string[]).join(",");
        if (typeof args.period === "string") query["filter[createdAt][period]"] = args.period;
        const body = record((await transport.send({ path: "/runs", method: "GET", query })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "trigger_dev_invalid_response", "Trigger.dev runs endpoint did not return a list.");
        }
        result = {
          runs: body.data,
          pagination: record(body.pagination),
        };
        break;
      }
      case "trigger_dev_get_run": {
        const runId = encodeURIComponent(args.runId as string);
        const body = record((await transport.send({ path: `/runs/${runId}`, method: "GET" })).body);
        if (typeof body.id !== "string" || !body.id) {
          throw failure(502, "trigger_dev_invalid_response", "Trigger.dev did not return a valid run record.");
        }
        result = body;
        break;
      }
      case "trigger_dev_cancel_run": {
        const runId = encodeURIComponent(args.runId as string);
        result = (await transport.send({ path: `/runs/${runId}/cancel`, method: "POST" })).body;
        break;
      }
      case "trigger_dev_replay_run": {
        const runId = encodeURIComponent(args.runId as string);
        const replayed = record((await transport.send({ path: `/runs/${runId}/replay`, method: "POST" })).body);
        if (typeof replayed.id !== "string" || replayed.id.trim().length === 0) {
          throw failure(504, "trigger_dev_outcome_unknown", "Trigger.dev replay returned no run ID; outcome is unknown.");
        }
        result = replayed;
        break;
      }
      case "trigger_dev_trigger_task": {
        const taskIdentifier = encodeURIComponent(args.taskIdentifier as string);
        const options: Record<string, unknown> = {};
        if (typeof args.idempotencyKey === "string") options.idempotencyKey = args.idempotencyKey;
        if (typeof args.delay === "string") options.delay = args.delay;
        if (typeof args.ttl === "string") options.ttl = args.ttl;
        if (Array.isArray(args.tags)) options.tags = args.tags;
        if (typeof args.queueName === "string") options.queue = { name: args.queueName };
        if (typeof args.maxAttempts === "number") options.maxAttempts = args.maxAttempts;
        if (args.metadata && typeof args.metadata === "object") options.metadata = args.metadata;
        const jsonBody: Record<string, unknown> = {
          payload: args.payload ?? {},
          ...(Object.keys(options).length > 0 ? { options } : {}),
        };
        const triggered = record((await transport.send({
          path: `/tasks/${taskIdentifier}/trigger`,
          method: "POST",
          jsonBody,
        })).body);
        if (typeof triggered.id !== "string" || triggered.id.trim().length === 0) {
          throw failure(504, "trigger_dev_outcome_unknown", "Trigger.dev trigger returned no run ID; outcome is unknown.");
        }
        result = triggered;
        break;
      }
      case "trigger_dev_list_schedules": {
        const body = record((await transport.send({
          path: "/schedules",
          method: "GET",
          query: {
            page: (args.page as number | undefined) ?? 1,
            perPage: (args.perPage as number | undefined) ?? 20,
          },
        })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "trigger_dev_invalid_response", "Trigger.dev schedules endpoint did not return a list.");
        }
        result = {
          schedules: body.data,
          pagination: record(body.pagination),
        };
        break;
      }
      case "trigger_dev_get_schedule": {
        const scheduleId = encodeURIComponent(args.scheduleId as string);
        const body = record((await transport.send({ path: `/schedules/${scheduleId}`, method: "GET" })).body);
        if (typeof body.id !== "string" || !body.id) {
          throw failure(502, "trigger_dev_invalid_response", "Trigger.dev did not return a valid schedule record.");
        }
        result = body;
        break;
      }
      case "trigger_dev_list_queues": {
        const body = record((await transport.send({
          path: "/queues",
          method: "GET",
          query: {
            page: (args.page as number | undefined) ?? 1,
            perPage: (args.perPage as number | undefined) ?? 20,
          },
        })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "trigger_dev_invalid_response", "Trigger.dev queues endpoint did not return a list.");
        }
        result = {
          queues: body.data,
          pagination: record(body.pagination),
        };
        break;
      }
      case "trigger_dev_get_queue": {
        const queueId = encodeURIComponent(args.queueId as string);
        const body = record((await transport.send({ path: `/queues/${queueId}`, method: "GET" })).body);
        if (typeof body.id !== "string" || !body.id) {
          throw failure(502, "trigger_dev_invalid_response", "Trigger.dev did not return a valid queue record.");
        }
        result = body;
        break;
      }
      default:
        throw failure(404, "trigger_dev_tool_not_found", "Trigger.dev action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
