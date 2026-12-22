import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  AFTERSHIP_API_URL,
  AFTERSHIP_METHOD,
  AFTERSHIP_TOOLS,
  aftershipOperation,
  aftershipRisk,
  isCurrentAfterShipCatalogEntry,
} from "./catalog.js";

export {
  AFTERSHIP_API_URL,
  AFTERSHIP_METHOD,
  AFTERSHIP_TOOLS,
  aftershipRisk,
  isCurrentAfterShipCatalogEntry,
};

type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const API_PREFIX = "/tracking/2024-04";

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "as-api-key" && value.trim()) {
      return value.trim();
    }
    if (lower === "authorization" && value.trim()) {
      const trimmed = value.trim();
      return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
    }
  }
  throw failure(401, "aftership_missing_key", "AfterShip API key is required.");
}

function redactKeyInValue(value: unknown, apiKey: string): unknown {
  if (!apiKey) return value;
  const redactStr = (s: string): string => s.split(apiKey).join("[redacted]");
  if (typeof value === "string") return redactStr(value);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, apiKey));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactKeyInValue(v, apiKey);
    }
    return out;
  }
  return value;
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "aftership_invalid_response", `AfterShip returned an invalid ${label} payload.`);
  }
  return value;
}

function expectObjectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "aftership_invalid_response", `AfterShip returned an invalid ${label} list.`);
  }
  const out: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw failure(502, "aftership_invalid_response", `AfterShip returned a non-object entry in ${label} list.`);
    }
    out.push(item);
  }
  return out;
}

function extractData(body: unknown, label: string): Record<string, unknown> {
  const root = expectObject(body, label);
  return expectObject(root.data, `${label} data`);
}

function summarizeTracking(t: Record<string, unknown>, includeCheckpoints = false) {
  const base: Record<string, unknown> = {
    id: optionalString(t.id),
    trackingNumber: optionalString(t.tracking_number),
    slug: optionalString(t.slug),
    title: optionalString(t.title),
    tag: optionalString(t.tag),
    subtag: optionalString(t.subtag),
    subtagMessage: optionalString(t.subtag_message),
    active: optionalBoolean(t.active),
    orderId: optionalString(t.order_id),
    customerName: optionalString(t.customer_name),
    note: optionalString(t.note),
    originCountryRegion: optionalString(t.origin_country_iso3),
    destinationCountryRegion: optionalString(t.destination_country_iso3),
    expectedDelivery: optionalString(t.expected_delivery),
    createdAt: optionalString(t.created_at),
    updatedAt: optionalString(t.updated_at),
    lastUpdatedAt: optionalString(t.last_updated_at),
  };
  if (includeCheckpoints) {
    base.checkpoints = Array.isArray(t.checkpoints)
      ? t.checkpoints.filter(isPlainObject).map((cp) => ({
          slug: optionalString(cp.slug),
          checkpointTime: optionalString(cp.checkpoint_time),
          location: optionalString(cp.location),
          city: optionalString(cp.city),
          state: optionalString(cp.state),
          countryName: optionalString(cp.country_name),
          tag: optionalString(cp.tag),
          subtagMessage: optionalString(cp.subtag_message),
          message: optionalString(cp.message),
        }))
      : [];
  }
  return base;
}

export function isAfterShipConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config;
  if (!cfg || typeof cfg !== "object") return false;
  const rawUrl = typeof cfg.url === "string"
    ? cfg.url.trim().replace(/\/+$/, "")
    : typeof cfg.serverUrl === "string"
      ? cfg.serverUrl.trim().replace(/\/+$/, "")
      : "";
  const template = typeof cfg.sourceTemplateKey === "string" ? cfg.sourceTemplateKey : "";
  const method = typeof cfg.connectionMethodKey === "string"
    ? cfg.connectionMethodKey
    : typeof cfg.methodKey === "string"
      ? cfg.methodKey
      : "";
  if (rawUrl !== AFTERSHIP_API_URL) return false;
  if (template && template !== "aftership") return false;
  if (method && method !== AFTERSHIP_METHOD) return false;
  return true;
}

export function aftershipClient(
  headers: Record<string, string>,
  request: FetchRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  let activeWriteDispatched = false;

  const wrappedRequest: FetchRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    reqHeaders.delete("Authorization");
    reqHeaders.set("as-api-key", apiKey);
    reqHeaders.set("Accept", "application/json");
    if (init.method && init.method !== "GET" && init.method !== "HEAD") {
      activeWriteDispatched = true;
    }
    return request(url, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: AFTERSHIP_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: { code: "aftership_missing_key", message: "AfterShip API key is required." },
      invalidEndpoint: { code: "aftership_invalid_endpoint", message: "AfterShip request URL is outside the allowed origin." },
      deadlineExceeded: { code: "aftership_deadline_exceeded", message: "AfterShip request timed out." },
      inputLimit: { code: "aftership_input_limit", message: "AfterShip request payload exceeds the size limit." },
      outputLimit: { code: "aftership_output_limit", message: "AfterShip response exceeds the 4 MiB size limit." },
      outcomeUnknown: {
        code: "aftership_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "AfterShip write failed with an uncertain outcome; inspect trackings before retrying."
            : "AfterShip request failed due to a transport error.",
        serverErrorMessage: "AfterShip write returned a server error with an uncertain outcome.",
        interruptedMessage: "AfterShip write was interrupted after dispatch; inspect trackings before retrying.",
        unparseableWriteMessage: "AfterShip write returned an unparseable response; inspect trackings before retrying.",
      },
      invalidResponse: { code: "aftership_invalid_response", message: "AfterShip returned an invalid response payload." },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "aftership_auth_failed", `AfterShip rejected the API key (HTTP ${status}).`);
        }
        if (status === 404) {
          return failure(404, "aftership_not_found", "AfterShip tracking was not found.");
        }
        if (status === 429) {
          return failure(429, "aftership_rate_limited", "AfterShip rate limit exceeded.");
        }
        return failure(status >= 500 ? 502 : status, "aftership_http_error", `AfterShip returned HTTP ${status}.`);
      },
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKeyInValue(value, apiKey)) as T;
  }

  function mapError(err: unknown): never {
    if (err instanceof HttpError) {
      const code = typeof (err.details as { code?: unknown } | undefined)?.code === "string"
        ? (err.details as { code: string }).code
        : "aftership_request_failed";
      throw failure(err.status, code, redactKeyInValue(err.message, apiKey) as string);
    }
    if (err instanceof Error) {
      throw failure(502, "aftership_request_failed", redactKeyInValue(err.message, apiKey) as string);
    }
    throw failure(502, "aftership_request_failed", "AfterShip request failed.");
  }

  async function sendRead(path: string): Promise<unknown> {
    try {
      const res = await transport.send({ method: "GET", path });
      return res.body;
    } catch (err) {
      mapError(err);
    }
  }

  async function sendWrite(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    jsonBody?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    activeWriteDispatched = false;
    try {
      const res = await transport.send({ method, path, jsonBody });
      const root = isPlainObject(res.body) ? res.body : null;
      const data = root && isPlainObject(root.data) ? root.data : null;
      const tracking = data && isPlainObject(data.tracking) ? data.tracking : null;
      if (!tracking || !optionalString(tracking.id)) {
        throw failure(
          502,
          "aftership_outcome_unknown",
          "AfterShip write returned an unexpected payload without a tracking ID; inspect trackings before retrying.",
        );
      }
      return tracking;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504 && activeWriteDispatched) {
        throw failure(
          504,
          "aftership_outcome_unknown",
          "AfterShip write timed out after dispatch; inspect trackings before retrying.",
        );
      }
      mapError(err);
    }
  }

  return {
    async probe() {
      const data = extractData(await sendRead(`${API_PREFIX}/couriers`), "couriers");
      const couriers = expectObjectArray(data.couriers, "couriers");
      return sanitize({
        ok: true,
        courierCount: optionalNumber(data.total) ?? couriers.length,
        sampleCourier: couriers[0] ? optionalString(couriers[0].slug) : null,
      });
    },

    async invoke(name: string, parameters: unknown) {
      const op = aftershipOperation(name);
      if (!op) {
        throw failure(404, "aftership_unknown_tool", `Unknown AfterShip tool: ${name}`);
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw failure(422, "aftership_invalid_arguments", msg);
      }
      const args = parsed.data as Record<string, unknown>;

      switch (op.name) {
        case "aftership_list_couriers": {
          const limit = (args.limit as number | undefined) ?? 50;
          const data = extractData(await sendRead(`${API_PREFIX}/couriers`), "couriers");
          const couriers = expectObjectArray(data.couriers, "couriers")
            .slice(0, limit)
            .map((c) => ({
              slug: optionalString(c.slug),
              name: optionalString(c.name),
              phone: optionalString(c.phone),
              webUrl: optionalString(c.web_url),
              requiredFields: Array.isArray(c.required_fields)
                ? c.required_fields.filter((f): f is string => typeof f === "string")
                : [],
            }));
          return sanitize({
            total: optionalNumber(data.total) ?? couriers.length,
            count: couriers.length,
            couriers,
          });
        }

        case "aftership_list_trackings": {
          const limit = (args.limit as number | undefined) ?? 25;
          const page = (args.page as number | undefined) ?? 1;
          const params = new URLSearchParams({
            limit: String(limit),
            page: String(page),
          });
          if (typeof args.keyword === "string") params.set("keyword", args.keyword);
          if (typeof args.slug === "string") params.set("slug", args.slug);
          if (typeof args.tag === "string") params.set("tag", args.tag);
          if (typeof args.orderId === "string") params.set("order_id", args.orderId);

          const data = extractData(await sendRead(`${API_PREFIX}/trackings?${params.toString()}`), "trackings");
          const trackings = expectObjectArray(data.trackings, "trackings").map((t) => summarizeTracking(t, false));
          return sanitize({
            page: optionalNumber(data.page) ?? page,
            limit: optionalNumber(data.limit) ?? limit,
            count: optionalNumber(data.count) ?? trackings.length,
            trackings,
          });
        }

        case "aftership_get_tracking": {
          const id = args.id as string;
          const data = extractData(await sendRead(`${API_PREFIX}/trackings/${encodeURIComponent(id)}`), "tracking");
          const tracking = expectObject(data.tracking, "tracking");
          if (!optionalString(tracking.id)) {
            throw failure(502, "aftership_invalid_response", "AfterShip tracking response is missing id.");
          }
          return sanitize(summarizeTracking(tracking, true));
        }

        case "aftership_create_tracking": {
          const payload: Record<string, unknown> = {
            tracking_number: args.trackingNumber,
          };
          if (typeof args.slug === "string") payload.slug = args.slug;
          if (typeof args.title === "string") payload.title = args.title;
          if (typeof args.orderId === "string") payload.order_id = args.orderId;
          if (typeof args.customerName === "string") payload.customer_name = args.customerName;
          if (typeof args.note === "string") payload.note = args.note;

          const created = await sendWrite("POST", `${API_PREFIX}/trackings`, payload);
          return sanitize(summarizeTracking(created, false));
        }

        case "aftership_update_tracking": {
          const id = args.id as string;
          const payload: Record<string, unknown> = {};
          if (typeof args.slug === "string") payload.slug = args.slug;
          if (typeof args.title === "string") payload.title = args.title;
          if (typeof args.orderId === "string") payload.order_id = args.orderId;
          if (typeof args.customerName === "string") payload.customer_name = args.customerName;
          if (typeof args.note === "string") payload.note = args.note;

          const updated = await sendWrite("PUT", `${API_PREFIX}/trackings/${encodeURIComponent(id)}`, payload);
          return sanitize(summarizeTracking(updated, false));
        }

        case "aftership_delete_tracking": {
          const id = args.id as string;
          const deleted = await sendWrite("DELETE", `${API_PREFIX}/trackings/${encodeURIComponent(id)}`);
          return sanitize({
            id: optionalString(deleted.id),
            trackingNumber: optionalString(deleted.tracking_number),
            slug: optionalString(deleted.slug),
            deleted: true,
          });
        }
      }
    },
  };
}
