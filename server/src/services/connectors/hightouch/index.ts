import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { HIGHTOUCH_API_URL, hightouchOperations } from "./catalog.js";

export {
  HIGHTOUCH_API_URL,
  HIGHTOUCH_METHOD,
  HIGHTOUCH_TOOLS,
  isCurrentHightouchCatalogEntry,
  isHightouchConnection,
  hightouchRisk,
} from "./catalog.js";

export type HightouchRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function hightouchClient(
  headers: Record<string, string>,
  request: HightouchRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: HIGHTOUCH_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "hightouch_credential_missing",
        message: "Reconnect Hightouch to restore its Workspace API key.",
      },
      invalidEndpoint: { code: "hightouch_invalid_endpoint", message: "Unexpected Hightouch endpoint." },
      deadlineExceeded: { code: "hightouch_deadline_exceeded", message: "The Hightouch request timed out." },
      inputLimit: { code: "hightouch_input_limit", message: "The Hightouch request exceeds 4 MiB." },
      outputLimit: { code: "hightouch_output_limit", message: "Hightouch's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "hightouch_outcome_unknown",
        transportMessage: () => "Hightouch did not return a result. Check hightouch_list_sync_runs before retrying.",
        serverErrorMessage: "Hightouch reported an error after this write. Check hightouch_list_sync_runs before retrying.",
        interruptedMessage: "Hightouch's response was interrupted.",
        unparseableWriteMessage: "Hightouch returned an unreadable response after the sync trigger was submitted.",
      },
      invalidResponse: { code: "hightouch_invalid_response", message: "Hightouch returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "hightouch_request_failed",
          status === 401 || status === 403
            ? "Hightouch denied access. Check your Workspace API key under Settings -> API keys and reconnect."
            : status === 404
              ? "Hightouch could not find the requested sync, run, model, destination, or source."
              : status === 429
                ? "Hightouch rate limited this request. Wait before retrying."
                : "Hightouch could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectDataArray(body: unknown, label: string): { items: unknown[]; hasMore: boolean } {
    const envelope = record(body);
    if (!Array.isArray(envelope.data)) {
      throw failure(502, "hightouch_invalid_response", `Hightouch did not return a valid ${label} list.`);
    }
    return { items: envelope.data, hasMore: Boolean(envelope.hasMore) };
  }

  function expectObjectBody(body: unknown, label: string, isWrite = false): Record<string, unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw failure(
        502,
        isWrite ? "hightouch_outcome_unknown" : "hightouch_invalid_response",
        isWrite
          ? `Hightouch returned an incomplete ${label} write response. Check hightouch_list_sync_runs before retrying.`
          : `Hightouch did not return a valid ${label} object.`,
      );
    }
    const obj = body as Record<string, unknown>;
    if (typeof obj.id !== "string" && typeof obj.id !== "number") {
      throw failure(
        502,
        isWrite ? "hightouch_outcome_unknown" : "hightouch_invalid_response",
        isWrite
          ? `Hightouch returned a ${label} write response without an ID. Check hightouch_list_sync_runs before retrying.`
          : `Hightouch returned a ${label} object without an ID.`,
      );
    }
    return obj;
  }

  async function probe() {
    const res = await transport.send({ path: "/syncs", method: "GET", query: { limit: 1 } });
    const { items, hasMore } = expectDataArray(res.body, "syncs");
    return sanitize({
      status: "ok",
      syncCount: items.length,
      hasMore,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = hightouchOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "hightouch_tool_not_found", "Hightouch action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "hightouch_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "hightouch_list_syncs": {
        const res = await transport.send({
          path: "/syncs",
          method: "GET",
          query: {
            modelId: args.modelId,
            destinationId: args.destinationId,
            orderBy: args.orderBy,
            limit: args.limit ?? 50,
            after: args.after,
          },
        });
        const { items, hasMore } = expectDataArray(res.body, "syncs");
        return sanitize({ syncs: items, count: items.length, hasMore });
      }
      case "hightouch_get_sync": {
        const syncId = encodeURIComponent(String(args.syncId));
        const res = await transport.send({ path: `/syncs/${syncId}`, method: "GET" });
        return sanitize(expectObjectBody(res.body, "sync"));
      }
      case "hightouch_list_sync_runs": {
        const syncId = encodeURIComponent(String(args.syncId));
        const res = await transport.send({
          path: `/syncs/${syncId}/runs`,
          method: "GET",
          query: {
            runId: args.runId,
            within: args.within,
            orderBy: args.orderBy,
            limit: args.limit ?? 50,
            after: args.after,
          },
        });
        const { items, hasMore } = expectDataArray(res.body, "sync runs");
        return sanitize({ runs: items, count: items.length, hasMore });
      }
      case "hightouch_trigger_sync": {
        const syncId = encodeURIComponent(String(args.syncId));
        const payload: Record<string, unknown> = {};
        if (typeof args.fullResync === "boolean") payload.fullResync = args.fullResync;
        if (typeof args.resetCDC === "boolean") payload.resetCDC = args.resetCDC;
        const res = await transport.send({
          path: `/syncs/${syncId}/trigger`,
          method: "POST",
          jsonBody: payload,
        });
        return sanitize(expectObjectBody(res.body, "sync run", true));
      }
      case "hightouch_list_models": {
        const res = await transport.send({
          path: "/models",
          method: "GET",
          query: {
            orderBy: args.orderBy,
            limit: args.limit ?? 50,
            after: args.after,
          },
        });
        const { items, hasMore } = expectDataArray(res.body, "models");
        return sanitize({ models: items, count: items.length, hasMore });
      }
      case "hightouch_list_destinations": {
        const res = await transport.send({
          path: "/destinations",
          method: "GET",
          query: {
            orderBy: args.orderBy,
            limit: args.limit ?? 50,
            after: args.after,
          },
        });
        const { items, hasMore } = expectDataArray(res.body, "destinations");
        return sanitize({ destinations: items, count: items.length, hasMore });
      }
      case "hightouch_list_sources": {
        const res = await transport.send({
          path: "/sources",
          method: "GET",
          query: {
            orderBy: args.orderBy,
            limit: args.limit ?? 50,
            after: args.after,
          },
        });
        const { items, hasMore } = expectDataArray(res.body, "sources");
        return sanitize({ sources: items, count: items.length, hasMore });
      }
      default:
        throw failure(404, "hightouch_tool_not_found", "Hightouch action not found.");
    }
  }

  return { probe, invoke };
}
