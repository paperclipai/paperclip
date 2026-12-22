import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { MUX_API_URL, muxOperations } from "./catalog.js";
export {
  MUX_API_URL,
  MUX_METHOD,
  MUX_TOOLS,
  isCurrentMuxCatalogEntry,
  isMuxConnection,
  muxRisk,
} from "./catalog.js";

export type MuxRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const TOKEN_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function summarizePlaybackIds(raw: unknown): Array<{ id: string | null; policy: string | null }> {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const row = record(entry) ?? {};
    return {
      id: typeof row.id === "string" ? row.id : null,
      policy: typeof row.policy === "string" ? row.policy : null,
    };
  });
}

function summarizeAsset(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    id: typeof row.id === "string" ? row.id : null,
    status: typeof row.status === "string" ? row.status : null,
    duration: typeof row.duration === "number" ? row.duration : null,
    aspectRatio: typeof row.aspect_ratio === "string" ? row.aspect_ratio : null,
    passthrough: typeof row.passthrough === "string" ? row.passthrough : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
    playbackIds: summarizePlaybackIds(row.playback_ids),
  };
}

function summarizeLiveStream(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    id: typeof row.id === "string" ? row.id : null,
    status: typeof row.status === "string" ? row.status : null,
    latencyMode: typeof row.latency_mode === "string" ? row.latency_mode : null,
    passthrough: typeof row.passthrough === "string" ? row.passthrough : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
    playbackIds: summarizePlaybackIds(row.playback_ids),
  };
}

function summarizeUpload(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    id: typeof row.id === "string" ? row.id : null,
    status: typeof row.status === "string" ? row.status : null,
    assetId: typeof row.asset_id === "string" ? row.asset_id : null,
    timeout: typeof row.timeout === "number" ? row.timeout : null,
  };
}

export function muxClient(
  headers: Record<string, string>,
  request: MuxRequest,
  rawTokenId: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const tokenId = typeof rawTokenId === "string" ? rawTokenId.trim() : "";
  if (!TOKEN_ID_PATTERN.test(tokenId)) {
    throw failure(422, "mux_token_id_invalid", "Reconnect Mux with a valid Access Token ID.");
  }

  const { token } = extractBearerAuthorization(headers, {
    code: "mux_credential_missing",
    message: "Reconnect Mux to restore its Access Token Secret.",
  });

  const basicHeader = `Basic ${Buffer.from(`${tokenId}:${token}`, "utf8").toString("base64")}`;

  const wireRequest: MuxRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.set("Authorization", basicHeader);
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: MUX_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "mux_credential_missing",
        message: "Reconnect Mux to restore its Access Token Secret.",
      },
      invalidEndpoint: { code: "mux_invalid_endpoint", message: "Unexpected Mux endpoint." },
      deadlineExceeded: { code: "mux_deadline_exceeded", message: "The Mux request timed out." },
      inputLimit: { code: "mux_input_limit", message: "The Mux request exceeds 4 MiB." },
      outputLimit: { code: "mux_output_limit", message: "Mux's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "mux_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Mux did not return a result after submitting this write. Inspect Mux Video assets/streams before retrying to avoid duplicates."
            : "Mux did not return a result.",
        serverErrorMessage: "Mux reported a server error after this write was submitted. Inspect Mux Video before retrying.",
        interruptedMessage: "Mux's response was interrupted. Inspect Mux Video before retrying any write.",
        unparseableWriteMessage: "Mux returned an unreadable response after the write was submitted. Inspect Mux Video before retrying.",
      },
      invalidResponse: { code: "mux_invalid_response", message: "Mux returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "mux_request_failed",
          status === 401 || status === 403
            ? "Mux denied access. Check your Access Token ID, Secret, and environment permissions, then reconnect."
            : status === 429
              ? "Mux rate limited this request. Wait before retrying."
              : status === 404
                ? "Mux resource not found."
                : "Mux could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function sendWrite(path: string, jsonBody: Record<string, unknown>) {
    try {
      return await transport.send({ path, method: "POST", jsonBody });
    } catch (error) {
      if (error instanceof HttpError && error.status === 504) {
        throw failure(
          504,
          "mux_outcome_unknown",
          "Mux timed out after submitting this write; the resource may already exist. Inspect Mux Video before retrying to avoid duplicates.",
        );
      }
      throw error;
    }
  }

  async function probe() {
    const response = await transport.send({
      path: "/video/v1/assets",
      method: "GET",
      query: { limit: 1 },
    });
    const body = record(response.body);
    if (!body || !Array.isArray(body.data)) {
      throw failure(502, "mux_invalid_response", "Mux did not return a valid asset list.");
    }
    return sanitize({ authenticated: true, assetCountSampled: body.data.length });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = muxOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "mux_tool_not_found", "Mux action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "mux_arguments_invalid", "Invalid Mux action arguments.");
    const args = parsed.data as Record<string, unknown>;

    let result: unknown;
    switch (name) {
      case "mux_list_assets": {
        const query: Record<string, unknown> = { limit: typeof args.limit === "number" ? args.limit : 25 };
        if (typeof args.cursor === "string") query.cursor = args.cursor;
        const response = await transport.send({ path: "/video/v1/assets", method: "GET", query });
        const body = record(response.body);
        if (!body || !Array.isArray(body.data)) {
          throw failure(502, "mux_invalid_response", "Mux returned an invalid assets payload.");
        }
        const nextCursor = typeof body.next_cursor === "string" && body.next_cursor.length > 0 ? body.next_cursor : null;
        result = {
          assets: body.data.map(summarizeAsset),
          nextCursor,
          hasNext: nextCursor !== null,
        };
        break;
      }
      case "mux_get_asset": {
        const assetId = String(args.assetId);
        const response = await transport.send({ path: `/video/v1/assets/${encodeURIComponent(assetId)}`, method: "GET" });
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string") {
          throw failure(502, "mux_invalid_response", "Mux returned an invalid asset payload.");
        }
        result = { asset: summarizeAsset(data) };
        break;
      }
      case "mux_list_live_streams": {
        const limit = typeof args.limit === "number" ? args.limit : 25;
        const page = typeof args.page === "number" ? args.page : 1;
        const response = await transport.send({
          path: "/video/v1/live-streams",
          method: "GET",
          query: { limit, page },
        });
        const body = record(response.body);
        if (!body || !Array.isArray(body.data)) {
          throw failure(502, "mux_invalid_response", "Mux returned an invalid live streams payload.");
        }
        result = {
          liveStreams: body.data.map(summarizeLiveStream),
          page,
          hasNext: body.data.length === limit,
        };
        break;
      }
      case "mux_list_uploads": {
        const limit = typeof args.limit === "number" ? args.limit : 25;
        const page = typeof args.page === "number" ? args.page : 1;
        const response = await transport.send({
          path: "/video/v1/uploads",
          method: "GET",
          query: { limit, page },
        });
        const body = record(response.body);
        if (!body || !Array.isArray(body.data)) {
          throw failure(502, "mux_invalid_response", "Mux returned an invalid uploads payload.");
        }
        result = {
          uploads: body.data.map(summarizeUpload),
          page,
          hasNext: body.data.length === limit,
        };
        break;
      }
      case "mux_list_data_filters": {
        const response = await transport.send({ path: "/data/v1/filters", method: "GET" });
        const data = record(record(response.body)?.data);
        if (!data) {
          throw failure(502, "mux_invalid_response", "Mux returned an invalid Data filters payload.");
        }
        result = {
          basic: Array.isArray(data.basic) ? data.basic.filter((x): x is string => typeof x === "string") : [],
          advanced: Array.isArray(data.advanced) ? data.advanced.filter((x): x is string => typeof x === "string") : [],
        };
        break;
      }
      case "mux_list_data_errors": {
        const response = await transport.send({ path: "/data/v1/errors", method: "GET" });
        const body = record(response.body);
        if (!body || !Array.isArray(body.data)) {
          throw failure(502, "mux_invalid_response", "Mux returned an invalid Data errors payload.");
        }
        result = {
          count: body.data.length,
          errors: body.data.map((entry) => {
            const row = record(entry) ?? {};
            return {
              id: typeof row.id === "number" ? row.id : null,
              code: typeof row.code === "number" ? row.code : null,
              message: typeof row.message === "string" ? row.message : null,
              count: typeof row.count === "number" ? row.count : null,
              percentage: typeof row.percentage === "number" ? row.percentage : null,
            };
          }),
        };
        break;
      }
      case "mux_create_asset": {
        const body: Record<string, unknown> = {
          input: [{ url: String(args.inputUrl) }],
          playback_policy: Array.isArray(args.playbackPolicy) ? args.playbackPolicy : ["public"],
        };
        if (typeof args.passthrough === "string") body.passthrough = args.passthrough;
        const response = await sendWrite("/video/v1/assets", body);
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string" || data.id.length === 0) {
          throw failure(
            502,
            "mux_outcome_unknown",
            "Mux returned an incomplete response when creating the asset. Inspect Mux Video before retrying.",
          );
        }
        result = { asset: summarizeAsset(data) };
        break;
      }
      case "mux_create_live_stream": {
        const body: Record<string, unknown> = {
          playback_policy: Array.isArray(args.playbackPolicy) ? args.playbackPolicy : ["public"],
        };
        if (typeof args.latencyMode === "string") body.latency_mode = args.latencyMode;
        if (typeof args.passthrough === "string") body.passthrough = args.passthrough;
        const response = await sendWrite("/video/v1/live-streams", body);
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string" || data.id.length === 0) {
          throw failure(
            502,
            "mux_outcome_unknown",
            "Mux returned an incomplete response when creating the live stream. Inspect Mux Video before retrying.",
          );
        }
        result = { liveStream: summarizeLiveStream(data) };
        break;
      }
      default:
        throw failure(404, "mux_tool_not_found", "Mux action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
