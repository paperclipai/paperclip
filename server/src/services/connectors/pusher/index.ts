import { createHash, createHmac } from "node:crypto";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import type { PusherToolName } from "./catalog.js";

export {
  PUSHER_DEFAULT_URL,
  PUSHER_METHOD,
  PUSHER_TOOLS,
  isCurrentPusherCatalogEntry,
  isPusherConnection,
  pusherRisk,
  type PusherToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_DATA_BYTES = 10 * 1024;
const CHANNEL_PATTERN = /^[A-Za-z0-9_\-=@,.;]{1,200}$/;
const EVENT_NAME_PATTERN = /^[^\r\n\0]{1,200}$/;
const SOCKET_ID_PATTERN = /^\d+\.\d+$/;
const INFO_VALUES = new Set(["user_count", "subscription_count"]);
const CLUSTER_HOST_PATTERN = /^api-([a-z0-9]{2,16})\.pusher\.com$/;
const APP_PATH_PATTERN = /^\/apps\/([0-9]{1,20})\/?$/;

interface ParsedPusherCredentials {
  rawUrl: string;
  key: string;
  secret: string;
  cluster: string;
  appId: string;
  baseUrl: string;
}

function parsePusherAppUrl(raw: string): ParsedPusherCredentials {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(
      422,
      "Pusher Channels App URL must be formatted as https://<key>:<secret>@api-<cluster>.pusher.com/apps/<app_id>.",
      { code: "pusher_credential_missing" },
    );
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(422, "Pusher Channels App URL must use https://.", {
      code: "pusher_credential_missing",
    });
  }
  const hostMatch = CLUSTER_HOST_PATTERN.exec(parsed.hostname.toLowerCase());
  const pathMatch = APP_PATH_PATTERN.exec(parsed.pathname);
  const key = decodeURIComponent(parsed.username);
  const secret = decodeURIComponent(parsed.password);
  if (!hostMatch || !pathMatch || !key || !secret || parsed.port || parsed.search || parsed.hash) {
    throw new HttpError(
      422,
      "Pusher Channels App URL must match https://<key>:<secret>@api-<cluster>.pusher.com/apps/<app_id>.",
      { code: "pusher_credential_missing" },
    );
  }
  const cluster = hostMatch[1];
  const appId = pathMatch[1];
  return {
    rawUrl: raw.trim(),
    key,
    secret,
    cluster,
    appId,
    baseUrl: `https://api-${cluster}.pusher.com/apps/${appId}`,
  };
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "pusher_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "pusher_invalid_arguments",
      });
    }
  }
}

function validateChannelName(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new HttpError(422, `${fieldName} must be a valid Pusher channel name.`, {
      code: "pusher_invalid_arguments",
    });
  }
  const value = raw.trim();
  if (!value || value === "." || value === ".." || !CHANNEL_PATTERN.test(value)) {
    throw new HttpError(422, `${fieldName} is not a valid Pusher channel name.`, {
      code: "pusher_invalid_arguments",
    });
  }
  return value;
}

function validateEventName(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new HttpError(422, `${fieldName} must be a non-empty string.`, {
      code: "pusher_invalid_arguments",
    });
  }
  const value = raw.trim();
  if (!value || !EVENT_NAME_PATTERN.test(value)) {
    throw new HttpError(422, `${fieldName} must be 1-200 characters without line breaks.`, {
      code: "pusher_invalid_arguments",
    });
  }
  return value;
}

function validateSocketId(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !SOCKET_ID_PATTERN.test(raw.trim())) {
    throw new HttpError(422, `${fieldName} must match Pusher socket_id format (digits.digits).`, {
      code: "pusher_invalid_arguments",
    });
  }
  return raw.trim();
}

function validateInfo(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) {
    throw new HttpError(422, "info must be an array of 1 to 2 attributes (user_count, subscription_count).", {
      code: "pusher_invalid_arguments",
    });
  }
  const unique: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !INFO_VALUES.has(item)) {
      throw new HttpError(422, "info values must be user_count or subscription_count.", {
        code: "pusher_invalid_arguments",
      });
    }
    if (!unique.includes(item)) unique.push(item);
  }
  return unique.join(",");
}

function serializeEventData(raw: unknown, fieldName: string): string {
  if (raw === undefined) {
    throw new HttpError(422, `${fieldName} is required.`, {
      code: "pusher_invalid_arguments",
    });
  }
  const serialized = typeof raw === "string" ? raw : JSON.stringify(raw);
  if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > MAX_EVENT_DATA_BYTES) {
    throw new HttpError(422, `${fieldName} exceeds Pusher's 10 KiB event payload limit.`, {
      code: "pusher_invalid_arguments",
    });
  }
  return serialized;
}

function pusherHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(401, "Pusher authentication signature or app credentials were rejected.", {
      code: "pusher_auth_failed",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Pusher rejected the request parameters or payload.", {
      code: "pusher_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Pusher resource or app was not found.", {
      code: "pusher_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Pusher rate limit or quota was exceeded.", {
      code: "pusher_rate_limited",
    });
  }
  return new HttpError(502, `Pusher returned HTTP ${status}.`, {
    code: "pusher_upstream_error",
  });
}

function redactSecrets(value: unknown, secrets: ReadonlyArray<string>): unknown {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    needles.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) needles.add(encoded);
  }
  const list = Array.from(needles);
  const scrub = (text: string): string => {
    let out = text;
    for (const needle of list) {
      if (out.includes(needle)) out = out.split(needle).join("[REDACTED]");
    }
    return out;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return scrub(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        Object.defineProperty(out, scrub(k), {
          value: walk(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return node;
  };
  return walk(value);
}

function signPusherUrl(
  rawUrl: string,
  method: string,
  bodyText: string | undefined,
  key: string,
  secret: string,
  timestampSec: number,
): string {
  const parsed = new URL(rawUrl);
  const params = new Map<string, string>();
  for (const [k, v] of parsed.searchParams.entries()) {
    params.set(k, v);
  }
  params.set("auth_key", key);
  params.set("auth_timestamp", String(timestampSec));
  params.set("auth_version", "1.0");
  if (bodyText !== undefined && bodyText.length > 0) {
    params.set("body_md5", createHash("md5").update(bodyText, "utf8").digest("hex"));
  }
  const sortedEntries = Array.from(params.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQuery = sortedEntries.map(([k, v]) => `${k}=${v}`).join("&");
  const stringToSign = `${method.toUpperCase()}\n${parsed.pathname}\n${canonicalQuery}`;
  const signature = createHmac("sha256", secret).update(stringToSign, "utf8").digest("hex");

  const finalUrl = new URL(parsed.origin + parsed.pathname);
  for (const [k, v] of sortedEntries) {
    finalUrl.searchParams.set(k, v);
  }
  finalUrl.searchParams.set("auth_signature", signature);
  return finalUrl.toString();
}

function parseChannelsMapResponse(body: unknown): { channels: Record<string, unknown> } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Pusher returned an invalid channels response.", {
      code: "pusher_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (!record.channels || typeof record.channels !== "object" || Array.isArray(record.channels)) {
    throw new HttpError(502, "Pusher returned a malformed channels map.", {
      code: "pusher_invalid_response",
    });
  }
  return { channels: record.channels as Record<string, unknown> };
}

function parseChannelInfoResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Pusher returned an invalid channel info response.", {
      code: "pusher_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.occupied !== "boolean") {
    throw new HttpError(502, "Pusher returned a channel info response missing occupied boolean.", {
      code: "pusher_invalid_response",
    });
  }
  return record;
}

function parseChannelUsersResponse(body: unknown): { users: Array<{ id: string }> } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Pusher returned an invalid channel users response.", {
      code: "pusher_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.users)) {
    throw new HttpError(502, "Pusher returned a malformed channel users list.", {
      code: "pusher_invalid_response",
    });
  }
  const users = record.users.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(502, "Pusher returned a non-object user entry.", {
        code: "pusher_invalid_response",
      });
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new HttpError(502, "Pusher returned a user entry missing id.", {
        code: "pusher_invalid_response",
      });
    }
    return { id: entry.id };
  });
  return { users };
}

function parseWriteObjectResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      502,
      "Pusher returned an unexpected write response. Inspect channel activity before retrying.",
      { code: "pusher_outcome_unknown" },
    );
  }
  return body as Record<string, unknown>;
}

export function pusherClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
  nowSec: () => number = () => Math.floor(Date.now() / 1000),
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "pusher_credential_missing",
    message: "Pusher Channels App URL is missing or invalid.",
  });
  const creds = parsePusherAppUrl(token);
  const secretsToRedact = [creds.secret, creds.key, creds.rawUrl];

  let activeWriteDispatched = false;

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    const isWrite = method !== "GET";
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    const bodyText = typeof init.body === "string" ? init.body : undefined;
    const signedUrl = signPusherUrl(url, method, bodyText, creds.key, creds.secret, nowSec());
    if (isWrite) activeWriteDispatched = true;
    return request(signedUrl, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: creds.baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "pusher_credential_missing",
        message: "Pusher Channels App URL is missing or invalid.",
      },
      invalidEndpoint: {
        code: "pusher_invalid_endpoint",
        message: "Pusher request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "pusher_deadline_exceeded",
        message: "Pusher request exceeded its deadline.",
      },
      inputLimit: {
        code: "pusher_input_limit",
        message: "Pusher request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "pusher_output_limit",
        message: "Pusher response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "pusher_outcome_unknown",
        transportMessage: isWrite =>
          isWrite
            ? "Pusher did not return a result for this event broadcast. Check subscribers before retrying."
            : "Pusher request failed with a transport error.",
        serverErrorMessage: "Pusher reported a server error after this write. Check subscribers before retrying.",
        interruptedMessage: "Pusher response stream was interrupted.",
        unparseableWriteMessage: "Pusher returned an unreadable response after the event was submitted.",
      },
      invalidResponse: {
        code: "pusher_invalid_response",
        message: "Pusher returned invalid JSON.",
      },
      httpError: pusherHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactSecrets(value, secretsToRedact)) as T;
  }

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<Record<string, unknown>> {
    activeWriteDispatched = false;
    try {
      const { body } = await transport.send({ path, method: "POST", jsonBody });
      return parseWriteObjectResponse(body);
    } catch (error) {
      if (
        activeWriteDispatched &&
        error instanceof HttpError &&
        error.details &&
        (error.details as Record<string, unknown>).code === "pusher_deadline_exceeded"
      ) {
        throw new HttpError(
          504,
          "Pusher timed out after the event request was dispatched. Check subscribers before retrying.",
          { code: "pusher_outcome_unknown" },
        );
      }
      throw error;
    }
  }

  async function probe() {
    const { body } = await transport.send({ path: "/channels", method: "GET" });
    const parsed = parseChannelsMapResponse(body);
    return sanitize({
      connected: true,
      cluster: creds.cluster,
      appId: creds.appId,
      occupiedChannelCount: Object.keys(parsed.channels).length,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as PusherToolName) {
      case "pusher_list_channels": {
        assertAllowedKeys(args, ["filter_by_prefix", "info"]);
        const query: Record<string, unknown> = {};
        if (args.filter_by_prefix !== undefined) {
          query.filter_by_prefix = validateChannelName(args.filter_by_prefix, "filter_by_prefix");
        }
        const info = validateInfo(args.info);
        if (info !== undefined) query.info = info;
        const { body } = await transport.send({ path: "/channels", method: "GET", query });
        const parsed = parseChannelsMapResponse(body);
        return sanitize({
          count: Object.keys(parsed.channels).length,
          channels: parsed.channels,
        });
      }

      case "pusher_get_channel": {
        assertAllowedKeys(args, ["channel_name", "info"]);
        const channelName = validateChannelName(args.channel_name, "channel_name");
        const query: Record<string, unknown> = {};
        const info = validateInfo(args.info);
        if (info !== undefined) query.info = info;
        const { body } = await transport.send({
          path: `/channels/${encodeURIComponent(channelName)}`,
          method: "GET",
          query,
        });
        const parsed = parseChannelInfoResponse(body);
        return sanitize({ channel: channelName, ...parsed });
      }

      case "pusher_get_channel_users": {
        assertAllowedKeys(args, ["channel_name"]);
        const channelName = validateChannelName(args.channel_name, "channel_name");
        if (!channelName.startsWith("presence-")) {
          throw new HttpError(422, "channel_name must start with presence- to list channel users.", {
            code: "pusher_invalid_arguments",
          });
        }
        const { body } = await transport.send({
          path: `/channels/${encodeURIComponent(channelName)}/users`,
          method: "GET",
        });
        const parsed = parseChannelUsersResponse(body);
        return sanitize({
          channel: channelName,
          count: parsed.users.length,
          users: parsed.users,
        });
      }

      case "pusher_trigger_event": {
        assertAllowedKeys(args, ["channels", "name", "data", "socket_id", "info"]);
        if (!Array.isArray(args.channels) || args.channels.length < 1 || args.channels.length > 10) {
          throw new HttpError(422, "channels must be an array of 1 to 10 Pusher channel names.", {
            code: "pusher_invalid_arguments",
          });
        }
        const channels = args.channels.map((ch, idx) => validateChannelName(ch, `channels[${idx}]`));
        const eventName = validateEventName(args.name, "name");
        const data = serializeEventData(args.data, "data");
        const socketId = validateSocketId(args.socket_id, "socket_id");
        const info = validateInfo(args.info);
        const payload: Record<string, unknown> = {
          name: eventName,
          channels,
          data,
        };
        if (socketId !== undefined) payload.socket_id = socketId;
        if (info !== undefined) payload.info = info;
        const result = await sendWrite("/events", payload);
        return sanitize({ triggered: true, channels, name: eventName, response: result });
      }

      case "pusher_trigger_batch": {
        assertAllowedKeys(args, ["batch"]);
        if (!Array.isArray(args.batch) || args.batch.length < 1 || args.batch.length > 10) {
          throw new HttpError(422, "batch must be an array of 1 to 10 events.", {
            code: "pusher_invalid_arguments",
          });
        }
        const batch = args.batch.map((item, idx) => {
          const entry = asObject(item);
          assertAllowedKeys(entry, ["channel", "name", "data", "socket_id", "info"]);
          const channel = validateChannelName(entry.channel, `batch[${idx}].channel`);
          const eventName = validateEventName(entry.name, `batch[${idx}].name`);
          const data = serializeEventData(entry.data, `batch[${idx}].data`);
          const socketId = validateSocketId(entry.socket_id, `batch[${idx}].socket_id`);
          const info = validateInfo(entry.info);
          const eventObj: Record<string, unknown> = { channel, name: eventName, data };
          if (socketId !== undefined) eventObj.socket_id = socketId;
          if (info !== undefined) eventObj.info = info;
          return eventObj;
        });
        const result = await sendWrite("/batch_events", { batch });
        return sanitize({ triggered: true, count: batch.length, response: result });
      }

      default:
        throw new HttpError(404, `Unknown Pusher tool: ${name}`, {
          code: "pusher_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
