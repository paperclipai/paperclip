import { HttpError } from "../../../errors.js";
import { redactSensitiveText } from "../../../redaction.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { POSITIONSTACK_API_URL } from "./catalog.js";
export {
  POSITIONSTACK_API_URL,
  POSITIONSTACK_METHOD,
  POSITIONSTACK_TOOLS,
  isCurrentPositionstackCatalogEntry,
  isPositionstackConnection,
  positionstackRisk,
} from "./catalog.js";

export type PositionstackRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const COUNTRY_CODES_RE = /^[A-Za-z]{2}(?:,[A-Za-z]{2})*$/;
const MAX_ERROR_CHARS = 240;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractAccessKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization") continue;
    const trimmed = value.trim();
    const match = /^bearer\s+(.+)$/i.exec(trimmed);
    const token = (match ? match[1] : trimmed).trim();
    if (token) return token;
  }
  throw failure(401, "positionstack_credential_missing", "Reconnect Positionstack to restore its API key.");
}

function redactAccessKey(text: string, accessKey: string): string {
  let out = text;
  if (accessKey) {
    out = out.split(accessKey).join("[REDACTED]");
    const encoded = encodeURIComponent(accessKey);
    if (encoded !== accessKey) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out.replace(/([?&]access_key=)[^&\s"']+/gi, "$1[REDACTED]");
}

function assertAllowedKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(params)) {
    if (!allowedSet.has(key)) {
      throw failure(400, "positionstack_invalid_input", `Unexpected parameter "${key}".`);
    }
  }
}

function requireCoord(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw failure(400, "positionstack_invalid_input", `${field} must be a finite number between ${min} and ${max}.`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(400, "positionstack_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function summarizeLocation(item: unknown): Record<string, unknown> {
  const row = record(item);
  return {
    latitude: typeof row.latitude === "number" ? row.latitude : null,
    longitude: typeof row.longitude === "number" ? row.longitude : null,
    type: asNonEmptyString(row.type) ?? null,
    name: asNonEmptyString(row.name) ?? null,
    label: asNonEmptyString(row.label) ?? null,
    number: asNonEmptyString(row.number) ?? null,
    street: asNonEmptyString(row.street) ?? null,
    postalCode: asNonEmptyString(row.postal_code) ?? null,
    locality: asNonEmptyString(row.locality) ?? null,
    county: asNonEmptyString(row.county) ?? null,
    region: asNonEmptyString(row.region) ?? null,
    regionCode: asNonEmptyString(row.region_code) ?? null,
    country: asNonEmptyString(row.country) ?? null,
    countryCode: asNonEmptyString(row.country_code) ?? null,
    continent: asNonEmptyString(row.continent) ?? null,
    confidence: typeof row.confidence === "number" ? row.confidence : null,
    distance: typeof row.distance === "number" ? row.distance : null,
  };
}

function mapPositionstackError(code: string): { status: number; code: string } {
  if (code === "invalid_access_key" || code === "missing_access_key" || code === "inactive_user") {
    return { status: 401, code: "positionstack_auth_failed" };
  }
  if (code === "https_access_restricted" || code === "function_access_restricted") {
    return { status: 403, code: "positionstack_auth_failed" };
  }
  if (code === "usage_limit_reached" || code === "rate_limit_reached") {
    return { status: 429, code: "positionstack_rate_limited" };
  }
  if (code === "validation_error") {
    return { status: 400, code: "positionstack_invalid_input" };
  }
  return { status: 502, code: "positionstack_upstream_error" };
}

export function positionstackClient(
  headers: Record<string, string>,
  request: PositionstackRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const accessKey = extractAccessKey(headers);

  const wireRequest: PositionstackRequest = (rawUrl, init) => {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set("access_key", accessKey);
    const outHeaders: Record<string, string> = {};
    const rawHeaders = init.headers;
    if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders) && !(rawHeaders instanceof Headers)) {
      for (const [key, value] of Object.entries(rawHeaders as Record<string, string>)) {
        if (key.toLowerCase() === "authorization") continue;
        outHeaders[key] = value;
      }
    }
    return request(parsed.toString(), { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: POSITIONSTACK_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "positionstack_credential_missing",
        message: "Reconnect Positionstack to restore its API key.",
      },
      invalidEndpoint: { code: "positionstack_invalid_endpoint", message: "Unexpected Positionstack endpoint." },
      deadlineExceeded: { code: "positionstack_deadline_exceeded", message: "The Positionstack request timed out." },
      inputLimit: { code: "positionstack_input_limit", message: "The Positionstack request exceeds 4 MiB." },
      outputLimit: { code: "positionstack_output_limit", message: "Positionstack's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "positionstack_outcome_unknown",
        transportMessage: () => "Positionstack could not be reached. Retry the read request.",
        serverErrorMessage: "Positionstack reported a server error.",
        interruptedMessage: "Positionstack's response was interrupted.",
        unparseableWriteMessage: "Positionstack returned an unreadable response.",
      },
      invalidResponse: { code: "positionstack_invalid_response", message: "Positionstack returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          status === 401 || status === 403 ? "positionstack_auth_failed" : "positionstack_request_failed",
          status === 401 || status === 403
            ? "Positionstack denied access. Check your API key and reconnect."
            : status === 429
              ? "Positionstack rate limited this request or reached monthly quota. Wait before retrying."
              : "Positionstack could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  async function getResults(path: string, query: Record<string, string | number | undefined>) {
    const res = await transport.send({ method: "GET", path, query });
    if (!res.body || typeof res.body !== "object" || Array.isArray(res.body)) {
      throw failure(502, "positionstack_invalid_response", "Positionstack returned an unexpected payload.");
    }
    const payload = res.body as Record<string, unknown>;
    if (payload.error && typeof payload.error === "object") {
      const errObj = record(payload.error);
      const errCode = asNonEmptyString(errObj.code) ?? "upstream_error";
      const errMsg = asNonEmptyString(errObj.message) ?? `Positionstack error (${errCode})`;
      const mapped = mapPositionstackError(errCode);
      const safeMessage = redactSensitiveText(redactAccessKey(errMsg, accessKey)).slice(0, MAX_ERROR_CHARS);
      throw failure(mapped.status, mapped.code, `Positionstack error: ${safeMessage}`);
    }
    if (!Array.isArray(payload.data)) {
      throw failure(502, "positionstack_invalid_response", "Positionstack response did not include a data array.");
    }
    return payload.data.map(summarizeLocation);
  }

  return {
    async probe(): Promise<{ ok: boolean }> {
      let response: Response;
      try {
        response = await transport.withinDeadline(() =>
          wireRequest(`${POSITIONSTACK_API_URL}/forward`, {
            method: "GET",
            headers: { Accept: "application/json", "User-Agent": "Paperclip" },
            redirect: "error",
            signal,
          }),
        );
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw failure(502, "positionstack_outcome_unknown", "Positionstack could not be reached. Retry the probe.");
      }

      if (response.status === 401 || response.status === 403) {
        throw failure(401, "positionstack_auth_failed", "Positionstack denied access. Check your API key and reconnect.");
      }
      if (response.status === 429) {
        throw failure(429, "positionstack_rate_limited", "Positionstack rate limited this probe. Wait before retrying.");
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
        await response.body?.cancel().catch(() => {});
        throw failure(502, "positionstack_output_limit", "Positionstack's response exceeded 4 MiB.");
      }

      let rawText = "";
      if (response.body) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          for (;;) {
            const part = await transport.withinDeadline(() => reader.read());
            if (part.done) break;
            length += part.value.byteLength;
            if (length > MAX_BYTES) {
              throw failure(502, "positionstack_output_limit", "Positionstack's response exceeded 4 MiB.");
            }
            chunks.push(part.value);
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw failure(502, "positionstack_outcome_unknown", "Positionstack's response was interrupted.");
        } finally {
          void reader.cancel().catch(() => {});
        }
        rawText = length ? Buffer.concat(chunks).toString("utf8") : "";
      }

      let parsed: unknown;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        throw failure(502, "positionstack_invalid_response", "Positionstack returned an invalid response.");
      }

      const payload = record(parsed);
      if (response.status === 422 && record(payload.error).code === "validation_error") {
        return { ok: true };
      }
      if (response.status === 200 && Array.isArray(payload.data)) {
        return { ok: true };
      }
      if (payload.error && typeof payload.error === "object") {
        const errObj = record(payload.error);
        const errCode = asNonEmptyString(errObj.code) ?? "upstream_error";
        const errMsg = asNonEmptyString(errObj.message) ?? `Positionstack error (${errCode})`;
        const mapped = mapPositionstackError(errCode);
        const safeMessage = redactSensitiveText(redactAccessKey(errMsg, accessKey)).slice(0, MAX_ERROR_CHARS);
        throw failure(mapped.status, mapped.code, `Positionstack error: ${safeMessage}`);
      }
      throw failure(502, "positionstack_invalid_response", "Positionstack probe returned an unexpected response.");
    },

    async invoke(name: string, parameters: unknown): Promise<unknown> {
      const params = record(parameters);

      switch (name) {
        case "positionstack_forward_geocode": {
          assertAllowedKeys(params, ["query", "country", "region", "limit"]);
          if (typeof params.query !== "string" || !params.query.trim() || params.query.trim().length > 300) {
            throw failure(400, "positionstack_invalid_input", "query must be a non-empty string up to 300 characters.");
          }
          let country: string | undefined;
          if (params.country !== undefined) {
            if (
              typeof params.country !== "string" ||
              params.country.trim().length > 50 ||
              !COUNTRY_CODES_RE.test(params.country.trim())
            ) {
              throw failure(
                400,
                "positionstack_invalid_input",
                "country must be a 2-letter ISO code or comma-separated 2-letter codes up to 50 characters.",
              );
            }
            country = params.country.trim().toUpperCase();
          }
          let region: string | undefined;
          if (params.region !== undefined) {
            if (typeof params.region !== "string" || !params.region.trim() || params.region.trim().length > 100) {
              throw failure(400, "positionstack_invalid_input", "region must be a non-empty string up to 100 characters.");
            }
            region = params.region.trim();
          }
          const limit = optionalInt(params.limit, "limit", 1, 100) ?? 5;

          const results = await getResults("/forward", {
            query: params.query.trim(),
            country,
            region,
            limit,
          });
          return transport.sanitize({
            count: results.length,
            results,
          });
        }

        case "positionstack_reverse_geocode": {
          assertAllowedKeys(params, ["latitude", "longitude", "limit"]);
          const latitude = requireCoord(params.latitude, "latitude", -90, 90);
          const longitude = requireCoord(params.longitude, "longitude", -180, 180);
          const limit = optionalInt(params.limit, "limit", 1, 100) ?? 5;

          const results = await getResults("/reverse", {
            query: `${latitude},${longitude}`,
            limit,
          });
          return transport.sanitize({
            count: results.length,
            results,
          });
        }

        default:
          throw failure(404, "positionstack_unknown_tool", `Unknown Positionstack tool "${name}".`);
      }
    },
  };
}
