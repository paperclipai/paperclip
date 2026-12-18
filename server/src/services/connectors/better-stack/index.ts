import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { BETTER_STACK_API_URL, betterStackOperations } from "./catalog.js";

export {
  BETTER_STACK_API_URL,
  BETTER_STACK_METHOD,
  BETTER_STACK_TOOLS,
  betterStackRisk,
  isBetterStackConnection,
  isCurrentBetterStackCatalogEntry,
} from "./catalog.js";

export type BetterStackRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function betterStackClient(
  headers: Record<string, string>,
  request: BetterStackRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: BETTER_STACK_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "better_stack_credential_missing",
        message: "Reconnect Better Stack to restore its Uptime API token.",
      },
      invalidEndpoint: { code: "better_stack_invalid_endpoint", message: "Unexpected Better Stack endpoint." },
      deadlineExceeded: { code: "better_stack_deadline_exceeded", message: "The Better Stack request timed out." },
      inputLimit: { code: "better_stack_input_limit", message: "The Better Stack request exceeds 4 MiB." },
      outputLimit: { code: "better_stack_output_limit", message: "Better Stack's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "better_stack_outcome_unknown",
        transportMessage: () => "Better Stack did not return a result. Inspect the incident before retrying.",
        serverErrorMessage: "Better Stack reported an error after this write. Inspect the incident before retrying.",
        interruptedMessage: "Better Stack's response was interrupted.",
        unparseableWriteMessage: "Better Stack returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "better_stack_invalid_response", message: "Better Stack returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "better_stack_request_failed",
          status === 401 || status === 403
            ? "Better Stack denied access. Check your Uptime API token and reconnect."
            : status === 404
              ? "Better Stack could not find the requested monitor or incident."
              : status === 429
                ? "Better Stack rate limited this request. Wait before retrying."
                : "Better Stack could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectDataArray(body: unknown, label: string): unknown[] {
    const envelope = record(body);
    if (!Array.isArray(envelope.data)) {
      throw failure(502, "better_stack_invalid_response", `Better Stack did not return a valid ${label} list.`);
    }
    return envelope.data;
  }

  function expectDataObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
    const envelope = record(body);
    const data = envelope.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw failure(
        502,
        isWrite ? "better_stack_outcome_unknown" : "better_stack_invalid_response",
        isWrite
          ? `Better Stack returned an incomplete ${label} write response. Inspect the incident before retrying.`
          : `Better Stack did not return a valid ${label} object.`,
      );
    }
    const obj = data as Record<string, unknown>;
    if (isWrite && (typeof obj.id !== "string" || obj.id.length === 0)) {
      throw failure(
        502,
        "better_stack_outcome_unknown",
        `Better Stack returned an incomplete ${label} write response without an ID. Inspect the incident before retrying.`,
      );
    }
    return obj;
  }

  async function probe() {
    const res = await transport.send({ path: "/monitors", method: "GET", query: { page: 1, per_page: 1 } });
    const monitors = expectDataArray(res.body, "monitors");
    return sanitize({ status: "ok", monitorSampleCount: monitors.length });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = betterStackOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "better_stack_tool_not_found", "Better Stack action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "better_stack_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "better_stack_list_monitors": {
        const res = await transport.send({
          path: "/monitors",
          method: "GET",
          query: {
            url: args.url,
            pronounceable_name: args.pronounceableName,
            page: args.page ?? 1,
            per_page: args.perPage ?? 50,
          },
        });
        const monitors = expectDataArray(res.body, "monitors");
        return sanitize({ monitors, count: monitors.length, pagination: record(res.body).pagination });
      }
      case "better_stack_get_monitor": {
        const monitorId = args.monitorId as string;
        const res = await transport.send({ path: `/monitors/${monitorId}`, method: "GET" });
        return sanitize(expectDataObject(res.body, "monitor"));
      }
      case "better_stack_get_monitor_sla": {
        const monitorId = args.monitorId as string;
        const res = await transport.send({
          path: `/monitors/${monitorId}/sla`,
          method: "GET",
          query: { from: args.from, to: args.to },
        });
        return sanitize(expectDataObject(res.body, "monitor SLA"));
      }
      case "better_stack_list_incidents": {
        const res = await transport.send({
          path: "/incidents",
          method: "GET",
          query: {
            from: args.from,
            to: args.to,
            acknowledged: args.acknowledged,
            resolved: args.resolved,
            page: args.page ?? 1,
            per_page: args.perPage ?? 50,
          },
        });
        const incidents = expectDataArray(res.body, "incidents");
        return sanitize({ incidents, count: incidents.length, pagination: record(res.body).pagination });
      }
      case "better_stack_get_incident": {
        const incidentId = args.incidentId as string;
        const res = await transport.send({ path: `/incidents/${incidentId}`, method: "GET" });
        return sanitize(expectDataObject(res.body, "incident"));
      }
      case "better_stack_list_status_pages": {
        const res = await transport.send({
          path: "/status-pages",
          method: "GET",
          query: { page: args.page ?? 1, per_page: args.perPage ?? 50 },
        });
        const statusPages = expectDataArray(res.body, "status pages");
        return sanitize({ statusPages, count: statusPages.length, pagination: record(res.body).pagination });
      }
      case "better_stack_acknowledge_incident": {
        const incidentId = args.incidentId as string;
        const jsonBody = args.acknowledgedBy ? { acknowledged_by: args.acknowledgedBy } : {};
        const res = await transport.send({
          path: `/incidents/${incidentId}/acknowledge`,
          method: "POST",
          jsonBody,
        });
        return sanitize(expectDataObject(res.body, "incident", true));
      }
      case "better_stack_resolve_incident": {
        const incidentId = args.incidentId as string;
        const jsonBody = args.resolvedBy ? { resolved_by: args.resolvedBy } : {};
        const res = await transport.send({
          path: `/incidents/${incidentId}/resolve`,
          method: "POST",
          jsonBody,
        });
        return sanitize(expectDataObject(res.body, "incident", true));
      }
      default:
        throw failure(404, "better_stack_tool_not_found", "Better Stack action not found.");
    }
  }

  return { probe, invoke };
}
