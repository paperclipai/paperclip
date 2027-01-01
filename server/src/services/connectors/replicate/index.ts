import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { REPLICATE_API_URL, replicateOperations } from "./catalog.js";

export {
  REPLICATE_API_URL,
  REPLICATE_METHOD,
  REPLICATE_TOOLS,
  isCurrentReplicateCatalogEntry,
  isReplicateConnection,
  replicateRisk,
} from "./catalog.js";

export type ReplicateRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function replicateClient(
  headers: Record<string, string>,
  request: ReplicateRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: REPLICATE_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "replicate_credential_missing",
        message: "Reconnect Replicate to restore its API token.",
      },
      invalidEndpoint: { code: "replicate_invalid_endpoint", message: "Unexpected Replicate endpoint." },
      deadlineExceeded: { code: "replicate_deadline_exceeded", message: "The Replicate request timed out." },
      inputLimit: { code: "replicate_input_limit", message: "The Replicate request exceeds 4 MiB." },
      outputLimit: { code: "replicate_output_limit", message: "Replicate's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "replicate_outcome_unknown",
        transportMessage: () => "Replicate did not return a result. Inspect recent predictions before retrying.",
        serverErrorMessage: "Replicate reported an error after this write. Inspect recent predictions before retrying.",
        interruptedMessage: "Replicate's response was interrupted.",
        unparseableWriteMessage: "Replicate returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "replicate_invalid_response", message: "Replicate returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "replicate_request_failed",
          status === 401 || status === 403
            ? "Replicate denied access. Check your API token at replicate.com/account/api-tokens and reconnect."
            : status === 402
              ? "Replicate requires billing credit to run this prediction."
              : status === 404
                ? "Replicate could not find the requested model or prediction."
                : status === 429
                  ? "Replicate rate limited this request. Wait before retrying."
                  : "Replicate could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw failure(
        502,
        isWrite ? "replicate_outcome_unknown" : "replicate_invalid_response",
        isWrite
          ? `Replicate returned an incomplete ${label} write response. Inspect predictions before retrying.`
          : `Replicate did not return a valid ${label} object.`,
      );
    }
    const obj = body as Record<string, unknown>;
    if (isWrite && (typeof obj.id !== "string" || obj.id.length === 0)) {
      throw failure(
        502,
        "replicate_outcome_unknown",
        `Replicate returned an incomplete ${label} write response without an ID. Inspect predictions before retrying.`,
      );
    }
    return obj;
  }

  function expectResultsList(body: unknown, label: string): { results: unknown[]; next: unknown; previous: unknown } {
    const obj = expectObject(body, label);
    if (!Array.isArray(obj.results)) {
      throw failure(502, "replicate_invalid_response", `Replicate did not return a valid ${label} list.`);
    }
    return { results: obj.results, next: obj.next ?? null, previous: obj.previous ?? null };
  }

  async function probe() {
    const res = await transport.send({ path: "/account", method: "GET" });
    const account = expectObject(res.body, "account");
    return sanitize({
      status: "ok",
      username: typeof account.username === "string" ? account.username : undefined,
      type: typeof account.type === "string" ? account.type : undefined,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = replicateOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "replicate_tool_not_found", "Replicate action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "replicate_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "replicate_get_account": {
        const res = await transport.send({ path: "/account", method: "GET" });
        return sanitize(expectObject(res.body, "account"));
      }
      case "replicate_list_models": {
        const res = await transport.send({ path: "/models", method: "GET", query: { cursor: args.cursor } });
        const list = expectResultsList(res.body, "models");
        return sanitize({ models: list.results, count: list.results.length, next: list.next, previous: list.previous });
      }
      case "replicate_get_model": {
        const owner = encodeURIComponent(args.owner as string);
        const modelName = encodeURIComponent(args.name as string);
        const res = await transport.send({ path: `/models/${owner}/${modelName}`, method: "GET" });
        return sanitize(expectObject(res.body, "model"));
      }
      case "replicate_list_collections": {
        const res = await transport.send({ path: "/collections", method: "GET", query: { cursor: args.cursor } });
        const list = expectResultsList(res.body, "collections");
        return sanitize({ collections: list.results, count: list.results.length, next: list.next, previous: list.previous });
      }
      case "replicate_list_hardware": {
        const res = await transport.send({ path: "/hardware", method: "GET" });
        if (!Array.isArray(res.body)) {
          throw failure(502, "replicate_invalid_response", "Replicate did not return a valid hardware list.");
        }
        return sanitize({ hardware: res.body, count: res.body.length });
      }
      case "replicate_list_predictions": {
        const res = await transport.send({ path: "/predictions", method: "GET", query: { cursor: args.cursor } });
        const list = expectResultsList(res.body, "predictions");
        return sanitize({ predictions: list.results, count: list.results.length, next: list.next, previous: list.previous });
      }
      case "replicate_get_prediction": {
        const predictionId = encodeURIComponent(args.predictionId as string);
        const res = await transport.send({ path: `/predictions/${predictionId}`, method: "GET" });
        return sanitize(expectObject(res.body, "prediction"));
      }
      case "replicate_create_prediction": {
        const owner = encodeURIComponent(args.owner as string);
        const modelName = encodeURIComponent(args.name as string);
        const jsonBody: Record<string, unknown> = { input: args.input };
        if (args.webhook) jsonBody.webhook = args.webhook;
        if (args.webhookEventsFilter) jsonBody.webhook_events_filter = args.webhookEventsFilter;
        const res = await transport.send({
          path: `/models/${owner}/${modelName}/predictions`,
          method: "POST",
          jsonBody,
        });
        return sanitize(expectObject(res.body, "prediction", true));
      }
      case "replicate_cancel_prediction": {
        const predictionId = encodeURIComponent(args.predictionId as string);
        const res = await transport.send({
          path: `/predictions/${predictionId}/cancel`,
          method: "POST",
          jsonBody: {},
        });
        return sanitize(expectObject(res.body, "prediction", true));
      }
      default:
        throw failure(404, "replicate_tool_not_found", "Replicate action not found.");
    }
  }

  return { probe, invoke };
}
