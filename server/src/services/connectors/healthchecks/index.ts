import crypto from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { HEALTHCHECKS_API_URL, healthchecksOperations } from "./catalog.js";

export {
  HEALTHCHECKS_API_URL,
  HEALTHCHECKS_METHOD,
  HEALTHCHECKS_TOOLS,
  healthchecksRisk,
  isCurrentHealthchecksCatalogEntry,
  isHealthchecksConnection,
} from "./catalog.js";

export type HealthchecksRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WRITE_TRACK_HEADER = "X-Paperclip-Healthchecks-Write";
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function redactToken(value: unknown, token: string): unknown {
  if (!token) return value;
  if (typeof value === "string") return value.split(token).join("[REDACTED]");
  if (Array.isArray(value)) return value.map((item) => redactToken(item, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactToken(v, token)]),
    );
  }
  return value;
}

function requireRecordList(items: unknown[], key: string, message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    const obj = record(item);
    if (!obj || typeof obj[key] !== "string" || !obj[key]) {
      throw failure(502, "healthchecks_invalid_response", message);
    }
    out.push(obj);
  }
  return out;
}

function summarizeCheck(row: Record<string, unknown>): Record<string, unknown> {
  return {
    uuid: typeof row.uuid === "string" ? row.uuid : null,
    name: typeof row.name === "string" ? row.name : null,
    slug: typeof row.slug === "string" ? row.slug : null,
    tags: typeof row.tags === "string" ? row.tags : "",
    desc: typeof row.desc === "string" ? row.desc : "",
    status: typeof row.status === "string" ? row.status : null,
    started: Boolean(row.started),
    nPings: typeof row.n_pings === "number" ? row.n_pings : null,
    grace: typeof row.grace === "number" ? row.grace : null,
    timeout: typeof row.timeout === "number" ? row.timeout : undefined,
    schedule: typeof row.schedule === "string" ? row.schedule : undefined,
    tz: typeof row.tz === "string" ? row.tz : undefined,
    lastPing: typeof row.last_ping === "string" ? row.last_ping : null,
    nextPing: typeof row.next_ping === "string" ? row.next_ping : null,
    manualResume: Boolean(row.manual_resume),
    badgeUrl: typeof row.badge_url === "string" ? row.badge_url : null,
  };
}

function summarizePing(row: Record<string, unknown>): Record<string, unknown> {
  return {
    type: typeof row.type === "string" ? row.type : null,
    date: typeof row.date === "string" ? row.date : null,
    n: typeof row.n === "number" ? row.n : null,
    scheme: typeof row.scheme === "string" ? row.scheme : null,
    method: typeof row.method === "string" ? row.method : null,
    remoteAddr: typeof row.remote_addr === "string" ? row.remote_addr : null,
    userAgent: typeof row.ua === "string" ? row.ua : null,
  };
}

function summarizeFlip(row: Record<string, unknown>): Record<string, unknown> {
  return {
    timestamp: typeof row.timestamp === "string" ? row.timestamp : null,
    up: row.up === 1 || row.up === true,
  };
}

function summarizeChannel(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: typeof row.id === "string" ? row.id : null,
    name: typeof row.name === "string" ? row.name : "",
    kind: typeof row.kind === "string" ? row.kind : null,
  };
}

export function healthchecksClient(
  headers: Record<string, string>,
  request: HealthchecksRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "healthchecks_credential_missing",
    message: "Reconnect Healthchecks.io to restore its API key.",
  });

  const dispatchedWrites = new Set<string>();

  const wireRequest: HealthchecksRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const writeId = nextHeaders.get(WRITE_TRACK_HEADER);
    if (writeId) {
      nextHeaders.delete(WRITE_TRACK_HEADER);
      dispatchedWrites.add(writeId);
    }
    nextHeaders.delete("Authorization");
    nextHeaders.set("X-Api-Key", token);
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: HEALTHCHECKS_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "healthchecks_credential_missing",
        message: "Reconnect Healthchecks.io to restore its API key.",
      },
      invalidEndpoint: {
        code: "healthchecks_invalid_endpoint",
        message: "Unexpected Healthchecks.io endpoint.",
      },
      deadlineExceeded: {
        code: "healthchecks_deadline_exceeded",
        message: "The Healthchecks.io request timed out.",
      },
      inputLimit: {
        code: "healthchecks_input_limit",
        message: "The Healthchecks.io request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "healthchecks_output_limit",
        message: "Healthchecks.io returned more than 4 MiB.",
      },
      outcomeUnknown: {
        code: "healthchecks_outcome_unknown",
        transportMessage: () => "Healthchecks.io did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Healthchecks.io reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Healthchecks.io's response was interrupted.",
        unparseableWriteMessage: "Healthchecks.io returned an unreadable response after the write was submitted.",
      },
      invalidResponse: {
        code: "healthchecks_invalid_response",
        message: "Healthchecks.io returned an unexpected response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        if (status === 401 || status === 403) {
          return failure(status, "healthchecks_unauthorized", "Healthchecks.io rejected the API key. Check key permissions and reconnect.");
        }
        if (status === 404) {
          return failure(404, "healthchecks_not_found", "Requested Healthchecks.io resource was not found.");
        }
        if (status === 429) {
          return failure(429, "healthchecks_rate_limited", "Healthchecks.io rate limit exceeded. Wait before retrying.");
        }
        return failure(status, "healthchecks_request_failed", "Healthchecks.io could not complete this operation. Check the arguments and retry.");
      },
    },
  });

  function sanitizeAll<T>(value: T): T {
    return transport.sanitize(redactToken(value, token)) as T;
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await transport.send({ path, method: "GET" });
    return response.body;
  }

  async function sendWrite(path: string, jsonBody?: Record<string, unknown>): Promise<unknown> {
    const writeId = crypto.randomUUID();
    const writeHeaders = { [WRITE_TRACK_HEADER]: writeId };
    try {
      const response = jsonBody === undefined
        ? await transport.send({ path, method: "POST", headers: writeHeaders })
        : await transport.send({ path, method: "POST", headers: writeHeaders, jsonBody });
      return response.body;
    } catch (error) {
      if (error instanceof HttpError && error.status === 504 && dispatchedWrites.has(writeId)) {
        throw failure(
          504,
          "healthchecks_outcome_unknown",
          "Healthchecks.io timed out after the write was sent. Inspect check state before retrying.",
        );
      }
      throw error;
    } finally {
      dispatchedWrites.delete(writeId);
    }
  }

  async function probe() {
    const data = record(await getJson("/checks/"));
    if (!data || !Array.isArray(data.checks)) {
      throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected checks payload.");
    }
    return sanitizeAll({
      ok: true,
      checkCount: data.checks.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = healthchecksOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "healthchecks_tool_not_found", `Unknown Healthchecks.io tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "healthchecks_arguments_invalid", "Invalid Healthchecks.io action arguments.");
    const args = record(parsed.data) ?? {};

    let result: unknown;
    switch (name) {
      case "healthchecks_list_checks": {
        const search = new URLSearchParams();
        if (Array.isArray(args.tag)) {
          for (const t of args.tag as string[]) search.append("tag", t);
        }
        if (typeof args.slug === "string") search.set("slug", args.slug);
        const qs = search.toString();
        const data = record(await getJson(`/checks/${qs ? `?${qs}` : ""}`));
        if (!data || !Array.isArray(data.checks)) {
          throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected checks payload.");
        }
        result = {
          checks: requireRecordList(data.checks, "uuid", "Healthchecks.io returned an invalid check entry.").map(summarizeCheck),
        };
        break;
      }

      case "healthchecks_get_check": {
        const uuid = encodeURIComponent(args.uuid as string);
        const data = record(await getJson(`/checks/${uuid}`));
        if (!data || typeof data.uuid !== "string" || !data.uuid) {
          throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected check payload.");
        }
        result = summarizeCheck(data);
        break;
      }

      case "healthchecks_list_check_pings": {
        const uuid = encodeURIComponent(args.uuid as string);
        const data = record(await getJson(`/checks/${uuid}/pings/`));
        if (!data || !Array.isArray(data.pings)) {
          throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected pings payload.");
        }
        result = {
          pings: requireRecordList(data.pings, "date", "Healthchecks.io returned an invalid ping entry.").map(summarizePing),
        };
        break;
      }

      case "healthchecks_list_check_flips": {
        const uuid = encodeURIComponent(args.uuid as string);
        const search = new URLSearchParams();
        if (args.seconds !== undefined) search.set("seconds", String(args.seconds));
        if (args.start !== undefined) search.set("start", String(args.start));
        if (args.end !== undefined) search.set("end", String(args.end));
        const qs = search.toString();
        const data = record(await getJson(`/checks/${uuid}/flips/${qs ? `?${qs}` : ""}`));
        if (!data || !Array.isArray(data.flips)) {
          throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected flips payload.");
        }
        result = {
          flips: requireRecordList(data.flips, "timestamp", "Healthchecks.io returned an invalid flip entry.").map(summarizeFlip),
        };
        break;
      }

      case "healthchecks_list_channels": {
        const data = record(await getJson("/channels/"));
        if (!data || !Array.isArray(data.channels)) {
          throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected channels payload.");
        }
        result = {
          channels: requireRecordList(data.channels, "id", "Healthchecks.io returned an invalid channel entry.").map(summarizeChannel),
        };
        break;
      }

      case "healthchecks_list_badges": {
        const data = record(await getJson("/badges/"));
        const badges = record(data?.badges);
        if (!badges) {
          throw failure(502, "healthchecks_invalid_response", "Healthchecks.io returned an unexpected badges payload.");
        }
        result = { badges };
        break;
      }

      case "healthchecks_create_check": {
        const payload: Record<string, unknown> = { name: args.name };
        if (args.slug !== undefined) payload.slug = args.slug;
        if (args.tags !== undefined) payload.tags = args.tags;
        if (args.desc !== undefined) payload.desc = args.desc;
        if (args.timeout !== undefined) payload.timeout = args.timeout;
        if (args.grace !== undefined) payload.grace = args.grace;
        if (args.schedule !== undefined) payload.schedule = args.schedule;
        if (args.tz !== undefined) payload.tz = args.tz;
        if (args.channels !== undefined) payload.channels = args.channels;
        const data = record(await sendWrite("/checks/", payload));
        if (!data || typeof data.uuid !== "string" || !data.uuid) {
          throw failure(
            502,
            "healthchecks_outcome_unknown",
            "Healthchecks.io returned an incomplete check creation response. Inspect checks before retrying.",
          );
        }
        result = summarizeCheck(data);
        break;
      }

      case "healthchecks_pause_check": {
        const uuid = encodeURIComponent(args.uuid as string);
        const data = record(await sendWrite(`/checks/${uuid}/pause`));
        if (!data || typeof data.uuid !== "string" || !data.uuid) {
          throw failure(
            502,
            "healthchecks_outcome_unknown",
            "Healthchecks.io returned an incomplete pause response. Inspect check status before retrying.",
          );
        }
        result = summarizeCheck(data);
        break;
      }

      case "healthchecks_resume_check": {
        const uuid = encodeURIComponent(args.uuid as string);
        const data = record(await sendWrite(`/checks/${uuid}/resume`));
        if (!data || typeof data.uuid !== "string" || !data.uuid) {
          throw failure(
            502,
            "healthchecks_outcome_unknown",
            "Healthchecks.io returned an incomplete resume response. Inspect check status before retrying.",
          );
        }
        result = summarizeCheck(data);
        break;
      }

      default:
        throw failure(404, "healthchecks_tool_not_found", `Unknown Healthchecks.io tool: ${name}`);
    }

    return sanitizeAll(result);
  }

  return { probe, invoke };
}
