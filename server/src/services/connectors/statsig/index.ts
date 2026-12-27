import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { STATSIG_API_URL, statsigOperations } from "./catalog.js";
export {
  STATSIG_API_URL,
  STATSIG_METHOD,
  STATSIG_TOOLS,
  statsigRisk,
  isCurrentStatsigCatalogEntry,
  isStatsigConnection,
} from "./catalog.js";

export type StatsigRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function statsigClient(
  headers: Record<string, string>,
  request: StatsigRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "statsig_credential_missing",
    message: "Reconnect Statsig to restore its Console API key.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);

  const statsigRequest: GovernedRestRequest = (url, init) => {
    const incoming = init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
      ? { ...init.headers }
      : {};
    delete incoming.Authorization;
    delete incoming.authorization;
    incoming["STATSIG-API-KEY"] = token;
    return request(url, { ...init, headers: incoming });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: statsigRequest,
    baseUrl: STATSIG_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "statsig_invalid_endpoint", message: "Unexpected Statsig endpoint." },
      deadlineExceeded: {
        code: "statsig_deadline_exceeded",
        message: "The Statsig request timed out. A submitted operation may still complete; inspect its state before retrying.",
      },
      inputLimit: { code: "statsig_input_limit", message: "The Statsig request exceeds 4 MiB." },
      outputLimit: { code: "statsig_output_limit", message: "Statsig's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "statsig_outcome_unknown",
        transportMessage: () => "Statsig did not return a result. A submitted operation may still complete; inspect its state before retrying.",
        serverErrorMessage: "Statsig reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "Statsig's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "Statsig returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "statsig_invalid_response", message: "Statsig returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "statsig_request_failed",
          status === 401 || status === 403
            ? "Statsig denied access. Check your Console API key permissions, then reconnect."
            : status === 429
              ? "Statsig rate limited this request. Wait before retrying."
              : status === 404
                ? "Statsig could not find the requested gate, experiment, or resource."
                : "Statsig could not complete this operation. Check the arguments and resource state before retrying.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function pageQuery(args: Record<string, unknown>): Record<string, unknown> {
    const query: Record<string, unknown> = {};
    if (typeof args.limit === "number") query.limit = args.limit;
    if (typeof args.page === "number") query.page = args.page;
    return query;
  }

  function extractList(body: unknown) {
    const obj = record(body);
    if (!Array.isArray(obj.data)) {
      throw failure(502, "statsig_invalid_response", "Statsig returned an invalid list response.");
    }
    return {
      data: obj.data,
      pagination: obj.pagination ?? null,
    };
  }

  async function probe() {
    const response = await transport.send({ path: "/gates", method: "GET", query: { limit: 1 } });
    const list = extractList(response.body);
    return sanitize({
      ok: true,
      gateCountSample: list.data.length,
      pagination: list.pagination,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = statsigOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "statsig_tool_not_found", "Statsig action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "statsig_arguments_invalid", "Invalid Statsig action arguments.");
    const args = record(parsed.data);

    switch (name) {
      case "statsig_list_gates": {
        const response = await transport.send({ path: "/gates", method: "GET", query: pageQuery(args) });
        return sanitize(extractList(response.body));
      }
      case "statsig_get_gate": {
        const id = encodeURIComponent(String(args.id));
        const response = await transport.send({ path: `/gates/${id}`, method: "GET" });
        const obj = record(response.body);
        if (!obj.data || typeof obj.data !== "object" || Array.isArray(obj.data)) {
          throw failure(502, "statsig_invalid_response", "Statsig did not return a valid feature gate object.");
        }
        return sanitize({ gate: obj.data });
      }
      case "statsig_list_experiments": {
        const response = await transport.send({ path: "/experiments", method: "GET", query: pageQuery(args) });
        return sanitize(extractList(response.body));
      }
      case "statsig_get_experiment": {
        const id = encodeURIComponent(String(args.id));
        const response = await transport.send({ path: `/experiments/${id}`, method: "GET" });
        const obj = record(response.body);
        if (!obj.data || typeof obj.data !== "object" || Array.isArray(obj.data)) {
          throw failure(502, "statsig_invalid_response", "Statsig did not return a valid experiment object.");
        }
        return sanitize({ experiment: obj.data });
      }
      case "statsig_list_dynamic_configs": {
        const response = await transport.send({ path: "/dynamic_configs", method: "GET", query: pageQuery(args) });
        return sanitize(extractList(response.body));
      }
      case "statsig_list_segments": {
        const response = await transport.send({ path: "/segments", method: "GET", query: pageQuery(args) });
        return sanitize(extractList(response.body));
      }
      case "statsig_create_gate": {
        const payload: Record<string, unknown> = {
          name: String(args.name),
          idType: typeof args.idType === "string" ? args.idType : "userID",
          isEnabled: typeof args.isEnabled === "boolean" ? args.isEnabled : false,
        };
        if (typeof args.description === "string") payload.description = args.description;
        if (Array.isArray(args.tags)) payload.tags = args.tags;
        if (Array.isArray(args.rules)) payload.rules = args.rules;
        const response = await transport.send({ path: "/gates", method: "POST", jsonBody: payload });
        const obj = record(response.body);
        const gate = record(obj.data);
        if (typeof gate.id !== "string" || !gate.id) {
          throw failure(
            502,
            "statsig_outcome_unknown",
            "Statsig returned an incomplete response after creating the gate. List gates before retrying.",
          );
        }
        return sanitize({ gate });
      }
      case "statsig_update_gate": {
        const id = String(args.id);
        const payload: Record<string, unknown> = {};
        if (typeof args.description === "string") payload.description = args.description;
        if (typeof args.isEnabled === "boolean") payload.isEnabled = args.isEnabled;
        if (Array.isArray(args.tags)) payload.tags = args.tags;
        if (Array.isArray(args.rules)) payload.rules = args.rules;
        if (Object.keys(payload).length === 0) {
          throw failure(422, "statsig_arguments_invalid", "Provide at least one field to update on the feature gate.");
        }
        const response = await transport.send({
          path: `/gates/${encodeURIComponent(id)}`,
          method: "PATCH",
          jsonBody: payload,
        });
        const obj = record(response.body);
        const gate = record(obj.data);
        if (typeof gate.id !== "string" || !gate.id) {
          throw failure(
            502,
            "statsig_outcome_unknown",
            "Statsig returned an incomplete response after updating the gate. Inspect the gate before retrying.",
          );
        }
        return sanitize({ gate });
      }
      default:
        throw failure(404, "statsig_tool_not_found", "Statsig action not found.");
    }
  }

  return { probe, invoke };
}
