import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  SVIX_API_URL,
  SVIX_METHOD,
  SVIX_TOOLS,
  isCurrentSvixCatalogEntry,
  svixOperations,
  svixRisk,
} from "./catalog.js";

export {
  SVIX_API_URL,
  SVIX_METHOD,
  SVIX_TOOLS,
  isCurrentSvixCatalogEntry,
  svixRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const REGION_BASE_URLS: Readonly<Record<string, string>> = {
  us: "https://api.us.svix.com/api/v1",
  eu: "https://api.eu.svix.com/api/v1",
  in: "https://api.in.svix.com/api/v1",
  ca: "https://api.ca.svix.com/api/v1",
  au: "https://api.au.svix.com/api/v1",
};

const ALLOWED_SERVER_URLS = new Set([SVIX_API_URL, ...Object.values(REGION_BASE_URLS)]);

const appFields = [
  "id",
  "uid",
  "name",
  "rateLimit",
  "createdAt",
  "updatedAt",
  "metadata",
] as const;

const endpointFields = [
  "id",
  "uid",
  "description",
  "disabled",
  "filterTypes",
  "channels",
  "rateLimit",
  "version",
  "createdAt",
  "updatedAt",
] as const;

const messageFields = [
  "id",
  "eventId",
  "eventType",
  "channels",
  "timestamp",
  "tags",
] as const;

const eventTypeFields = [
  "name",
  "description",
  "archived",
  "deprecated",
  "featureFlag",
  "groupName",
  "createdAt",
  "updatedAt",
] as const;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const input = isRecord(value) ? value : {};
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (input[field] !== undefined) out[field] = input[field];
  }
  return out;
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractApiKey(headers: Record<string, string>): string {
  const auth = readHeader(headers, "authorization")?.trim() ?? "";
  const raw = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : auth;
  if (!raw || /\s/.test(raw) || /[\r\n\0]/.test(raw)) {
    throw failure(401, "svix_auth_missing", "Svix API token is missing or malformed.");
  }
  return raw;
}

export function resolveSvixBaseUrl(apiKey: string): string {
  const parts = apiKey.split(".");
  const suffix = parts.length > 1 ? parts[parts.length - 1]?.toLowerCase() ?? "" : "";
  return REGION_BASE_URLS[suffix] ?? SVIX_API_URL;
}

function redactKey(value: unknown, apiKey: string): unknown {
  const encoded = encodeURIComponent(apiKey);
  const scrub = (text: string): string => {
    let out = text.split(apiKey).join("[REDACTED]");
    if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
    return out;
  };
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactKey(item, apiKey));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactKey(v, apiKey);
    }
    return out;
  }
  return value;
}

function sanitizeEndpointUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractPage(
  body: unknown,
  requiredField: string,
  label: string,
): { items: Record<string, unknown>[]; iterator: string | null; done: boolean } {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw failure(502, "svix_invalid_response", `Svix returned an invalid ${label} list response.`);
  }
  const items: Record<string, unknown>[] = [];
  for (const item of body.data as unknown[]) {
    if (!isRecord(item) || typeof item[requiredField] !== "string" || item[requiredField].trim().length === 0) {
      throw failure(502, "svix_invalid_response", `Svix returned a malformed item in ${label}.`);
    }
    items.push(item);
  }
  return {
    items,
    iterator: typeof body.iterator === "string" ? body.iterator : null,
    done: typeof body.done === "boolean" ? body.done : true,
  };
}

export function isSvixConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const rawUrl = typeof connection.config?.url === "string"
    ? connection.config.url.trim().replace(/\/$/, "")
    : typeof connection.config?.serverUrl === "string"
      ? connection.config.serverUrl.trim().replace(/\/$/, "")
      : "";
  return connection.config?.sourceTemplateKey === "svix" || ALLOWED_SERVER_URLS.has(rawUrl);
}

export function svixClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractApiKey(headers);
  const baseUrl = resolveSvixBaseUrl(apiKey);
  const sanitizeOutput = <T>(value: T): T => transport.sanitize(redactKey(value, apiKey)) as T;

  const dispatchedWrites = new Set<string>();
  let writeSeq = 0;

  const wireRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    const writeId = outgoingHeaders.get("x-paperclip-write-id");
    if (writeId) {
      outgoingHeaders.delete("x-paperclip-write-id");
      dispatchedWrites.add(writeId);
    }
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "svix_auth_missing",
        message: "Reconnect Svix to restore its API token.",
      },
      invalidEndpoint: {
        code: "svix_invalid_endpoint",
        message: "Unexpected Svix endpoint.",
      },
      deadlineExceeded: {
        code: "svix_deadline_exceeded",
        message: "The Svix request timed out.",
      },
      inputLimit: {
        code: "svix_input_limit",
        message: "The Svix request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "svix_output_limit",
        message: "Svix returned a response larger than 4 MiB.",
      },
      outcomeUnknown: {
        code: "svix_outcome_unknown",
        transportMessage: () => "Svix did not return a result after this write. Inspect state before retrying.",
        serverErrorMessage: "Svix reported an error after this write. Inspect state before retrying.",
        interruptedMessage: "Svix's response was interrupted after this write. Inspect state before retrying.",
        unparseableWriteMessage: "Svix returned an unreadable response after this write. Inspect state before retrying.",
      },
      invalidResponse: {
        code: "svix_invalid_response",
        message: "Svix returned an invalid response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(401, "svix_request_failed", "Svix rejected this API token. Check your Svix API token.");
        }
        if (status === 404) {
          return failure(404, "svix_request_failed", "Svix could not find the requested resource.");
        }
        if (status === 400 || status === 409 || status === 422) {
          return failure(422, "svix_request_failed", "Svix rejected the request parameters or duplicate UID.");
        }
        if (status === 429) {
          return failure(429, "svix_request_failed", "Svix rate-limited this request. Retry shortly.");
        }
        return failure(
          status >= 500 ? 502 : status,
          "svix_request_failed",
          `Svix returned HTTP ${status}.`,
        );
      },
    },
  });

  async function sendWrite(path: string, body: Record<string, unknown>): Promise<unknown> {
    const writeId = `w_${++writeSeq}`;
    try {
      const response = await transport.send({
        path,
        method: "POST",
        jsonBody: body,
        headers: { "x-paperclip-write-id": writeId },
      });
      return response.body;
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 504 &&
        (error.details as Record<string, unknown> | undefined)?.code === "svix_deadline_exceeded" &&
        dispatchedWrites.has(writeId)
      ) {
        throw failure(
          504,
          "svix_outcome_unknown",
          "The Svix write timed out after dispatch. Inspect state before retrying.",
        );
      }
      throw error;
    } finally {
      dispatchedWrites.delete(writeId);
    }
  }

  const probe = async () => {
    const response = await transport.send({ path: "/app", method: "GET", query: { limit: 1 } });
    const page = extractPage(response.body, "id", "applications");
    return sanitizeOutput({
      ok: true,
      baseUrl,
      sampleCount: page.items.length,
    });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = svixOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "svix_unknown_tool", `Unknown Svix tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "svix_invalid_arguments",
        parsed.error.issues[0]?.message ?? "Invalid Svix arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "svix_list_apps") {
      const response = await transport.send({
        path: "/app",
        method: "GET",
        query: { limit: args.limit, iterator: args.iterator, order: args.order },
      });
      const page = extractPage(response.body, "id", "applications");
      return sanitizeOutput({
        count: page.items.length,
        iterator: page.iterator,
        done: page.done,
        applications: page.items.map(item => pick(item, appFields)),
      });
    }

    if (name === "svix_get_app") {
      const appId = encodeURIComponent(String(args.appId));
      const response = await transport.send({ path: `/app/${appId}`, method: "GET" });
      if (!isRecord(response.body) || typeof response.body.id !== "string" || !response.body.id.trim()) {
        throw failure(502, "svix_invalid_response", "Svix returned an invalid application payload.");
      }
      return sanitizeOutput({ application: pick(response.body, appFields) });
    }

    if (name === "svix_list_endpoints") {
      const appId = encodeURIComponent(String(args.appId));
      const response = await transport.send({
        path: `/app/${appId}/endpoint`,
        method: "GET",
        query: { limit: args.limit, iterator: args.iterator, order: args.order },
      });
      const page = extractPage(response.body, "id", "endpoints");
      const endpoints = page.items.map(item => {
        const summary = pick(item, endpointFields);
        const cleanUrl = sanitizeEndpointUrl(item.url);
        if (cleanUrl) summary.url = cleanUrl;
        return summary;
      });
      return sanitizeOutput({
        count: endpoints.length,
        iterator: page.iterator,
        done: page.done,
        endpoints,
      });
    }

    if (name === "svix_list_messages") {
      const appId = encodeURIComponent(String(args.appId));
      const query: Record<string, unknown> = { limit: args.limit, iterator: args.iterator };
      if (Array.isArray(args.eventTypes) && args.eventTypes.length > 0) {
        query.event_types = (args.eventTypes as string[]).join(",");
      }
      const response = await transport.send({
        path: `/app/${appId}/msg`,
        method: "GET",
        query,
      });
      const page = extractPage(response.body, "id", "messages");
      return sanitizeOutput({
        count: page.items.length,
        iterator: page.iterator,
        done: page.done,
        messages: page.items.map(item => pick(item, messageFields)),
      });
    }

    if (name === "svix_list_event_types") {
      const response = await transport.send({
        path: "/event-type",
        method: "GET",
        query: {
          limit: args.limit,
          iterator: args.iterator,
          include_archived: args.includeArchived,
        },
      });
      const page = extractPage(response.body, "name", "event types");
      return sanitizeOutput({
        count: page.items.length,
        iterator: page.iterator,
        done: page.done,
        eventTypes: page.items.map(item => pick(item, eventTypeFields)),
      });
    }

    if (name === "svix_create_app") {
      const body: Record<string, unknown> = { name: args.name };
      if (args.uid !== undefined) body.uid = args.uid;
      if (args.rateLimit !== undefined) body.rateLimit = args.rateLimit;
      const raw = await sendWrite("/app", body);
      if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
        throw failure(
          502,
          "svix_outcome_unknown",
          "Svix returned an incomplete response after creating the application. Inspect state before retrying.",
        );
      }
      return sanitizeOutput({ application: pick(raw, appFields) });
    }

    if (name === "svix_create_message") {
      const appId = encodeURIComponent(String(args.appId));
      const body: Record<string, unknown> = {
        eventType: args.eventType,
        payload: args.payload,
      };
      if (args.eventId !== undefined) body.eventId = args.eventId;
      if (args.channels !== undefined) body.channels = args.channels;
      const raw = await sendWrite(`/app/${appId}/msg`, body);
      if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
        throw failure(
          502,
          "svix_outcome_unknown",
          "Svix returned an incomplete response after creating the webhook message. Inspect state before retrying.",
        );
      }
      return sanitizeOutput({ message: pick(raw, messageFields) });
    }

    throw failure(404, "svix_unknown_tool", `Unknown Svix tool: ${name}`);
  }

  return { probe, invoke };
}
