import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  PLAUSIBLE_METRICS,
  PLAUSIBLE_OPERATIONS,
  PLAUSIBLE_PERIODS,
  PLAUSIBLE_PROPERTIES,
  PLAUSIBLE_TOOLS,
  plausibleRisk,
} from "./catalog.js";

export { PLAUSIBLE_TOOLS, plausibleRisk };

export const PLAUSIBLE_API_BASE_URL = "https://plausible.io/api/v1/stats";
export const PLAUSIBLE_METHOD = "plausible-api-key";
export const PLAUSIBLE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const siteIdSchema = z
  .string()
  .trim()
  .min(2)
  .max(253)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.-]{1,252}$/, "Invalid Plausible site domain");

function isValidCalendarDate(dateStr: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

const dateFilterSchema = z
  .string()
  .trim()
  .refine((value) => {
    const parts = value.split(",");
    if (parts.length === 1) return isValidCalendarDate(parts[0]!);
    if (parts.length === 2) {
      return (
        isValidCalendarDate(parts[0]!) &&
        isValidCalendarDate(parts[1]!) &&
        parts[0]! <= parts[1]!
      );
    }
    return false;
  }, { message: "Date must be YYYY-MM-DD or an ordered range YYYY-MM-DD,YYYY-MM-DD" });

const periodSchema = z.enum(PLAUSIBLE_PERIODS);
const metricSchema = z.enum(PLAUSIBLE_METRICS);
const propertySchema = z.enum(PLAUSIBLE_PROPERTIES);

const realtimeInputSchema = z.object({}).strict();

function validateCustomPeriodDate(
  v: { period?: string; date?: string },
  ctx: z.RefinementCtx,
) {
  if (v.period === "custom") {
    if (!v.date || !v.date.includes(",")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["date"],
        message: "period='custom' requires date formatted as YYYY-MM-DD,YYYY-MM-DD",
      });
    }
  }
}

const aggregateInputSchema = z
  .object({
    period: periodSchema.optional(),
    date: dateFilterSchema.optional(),
    metrics: z.array(metricSchema).min(1).max(8).optional(),
    compare: z.enum(["previous_period"]).optional(),
    filters: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine(validateCustomPeriodDate);

const timeseriesInputSchema = z
  .object({
    period: periodSchema.optional(),
    date: dateFilterSchema.optional(),
    metrics: z.array(metricSchema).min(1).max(8).optional(),
    interval: z.enum(["date", "month"]).optional(),
    filters: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine(validateCustomPeriodDate);

const breakdownInputSchema = z
  .object({
    property: propertySchema,
    period: periodSchema.optional(),
    date: dateFilterSchema.optional(),
    metrics: z.array(metricSchema).min(1).max(8).optional(),
    filters: z.string().trim().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    page: z.number().int().min(1).max(1000).optional(),
  })
  .strict()
  .superRefine(validateCustomPeriodDate);

const EXPECTED_CATALOG = new Map(
  PLAUSIBLE_OPERATIONS.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function isPlausibleConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config ?? {};
  const url =
    typeof cfg.url === "string"
      ? cfg.url
      : typeof cfg.serverUrl === "string"
        ? cfg.serverUrl
        : "";
  const methodKey =
    typeof cfg.connectionMethodKey === "string"
      ? cfg.connectionMethodKey
      : typeof cfg.methodKey === "string"
        ? cfg.methodKey
        : "";
  const normalizedUrl = url.replace(/\/+$/, "").toLowerCase();
  return (
    cfg.sourceTemplateKey === "plausible" &&
    methodKey === PLAUSIBLE_METHOD &&
    normalizedUrl === PLAUSIBLE_API_BASE_URL
  );
}

export function isCurrentPlausibleCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = EXPECTED_CATALOG.get(entry.toolName);
  return (
    expected !== undefined &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "Invalid Plausible tool arguments.", {
      code: "plausible_invalid_arguments",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

export function plausibleClient(
  headers: Record<string, string>,
  request: RequestFn,
  rawSiteId: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const parsedSite = siteIdSchema.safeParse(rawSiteId);
  if (!parsedSite.success) {
    throw new HttpError(422, "Plausible site domain (siteId) is missing or invalid.", {
      code: "plausible_invalid_site_id",
    });
  }
  const siteId = parsedSite.data;

  const transport = createGovernedRestTransport({
    baseUrl: PLAUSIBLE_API_BASE_URL,
    headers,
    defaultHeaders: { Accept: "application/json" },
    request,
    signal,
    deadlineAt,
    maxBytes: PLAUSIBLE_MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: {
        code: "plausible_auth_failed",
        message: "Missing Plausible API key. Reconnect with a valid Plausible Stats API key.",
      },
      invalidEndpoint: {
        code: "plausible_invalid_endpoint",
        message: "Plausible request targeted an invalid endpoint.",
      },
      deadlineExceeded: {
        code: "plausible_deadline_exceeded",
        message: "Plausible API request timed out.",
      },
      inputLimit: {
        code: "plausible_invalid_arguments",
        message: "Plausible request exceeded the safety limit.",
      },
      outputLimit: {
        code: "plausible_response_too_large",
        message: "Plausible response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "plausible_upstream_failed",
        transportMessage: () => "Plausible API request failed due to a network error.",
        serverErrorMessage: "Plausible API returned a server error.",
        interruptedMessage: "Plausible API response was interrupted.",
        unparseableWriteMessage: "Plausible API returned an unparseable response.",
      },
      invalidResponse: {
        code: "plausible_invalid_response",
        message: "Plausible returned an unexpected response payload.",
      },
      httpError: (status: number) => {
        if (status === 401) {
          return new HttpError(401, "Plausible authentication failed. Check your Stats API key.", {
            code: "plausible_auth_failed",
          });
        }
        if (status === 403) {
          return new HttpError(403, "Plausible API key does not have access to this site.", {
            code: "plausible_permission_denied",
          });
        }
        if (status === 404) {
          return new HttpError(404, "Configured Plausible site was not found.", {
            code: "plausible_not_found",
          });
        }
        if (status === 429) {
          return new HttpError(429, "Plausible API rate limit exceeded. Retry later.", {
            code: "plausible_rate_limited",
          });
        }
        return new HttpError(502, `Plausible API request failed with HTTP ${status}.`, {
          code: "plausible_upstream_failed",
        });
      },
    },
  });

  return {
    async probe() {
      const { body } = await transport.send({
        path: "/realtime/visitors",
        method: "GET",
        query: { site_id: siteId },
      });
      if (typeof body !== "number" || !Number.isInteger(body) || body < 0) {
        throw new HttpError(502, "Plausible realtime visitors probe returned an unexpected payload.", {
          code: "plausible_invalid_response",
        });
      }
      return transport.sanitize({
        ok: true,
        workspaceLabel: siteId,
        details: { realtimeVisitors: body },
      });
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "plausible_get_realtime_visitors": {
          parseInput(realtimeInputSchema, parameters);
          const { body } = await transport.send({
            path: "/realtime/visitors",
            method: "GET",
            query: { site_id: siteId },
          });
          if (typeof body !== "number" || !Number.isInteger(body) || body < 0) {
            throw new HttpError(502, "Plausible realtime visitors response is invalid.", {
              code: "plausible_invalid_response",
            });
          }
          return transport.sanitize({
            siteId,
            realtimeVisitors: body,
          });
        }

        case "plausible_get_aggregate": {
          const input = parseInput(aggregateInputSchema, parameters);
          const period = input.period ?? "30d";
          const metrics = input.metrics ?? [
            "visitors",
            "pageviews",
            "bounce_rate",
            "visit_duration",
          ];
          const { body } = await transport.send({
            path: "/aggregate",
            method: "GET",
            query: {
              site_id: siteId,
              period,
              date: input.date,
              metrics: metrics.join(","),
              compare: input.compare,
              filters: input.filters,
            },
          });
          const root = asRecord(body);
          const results = asRecord(root?.results);
          if (!results || Object.keys(results).length === 0) {
            throw new HttpError(502, "Plausible aggregate response is missing results.", {
              code: "plausible_invalid_response",
            });
          }
          const normalized: Record<string, { value: number | null; change?: number | null }> = {};
          for (const [metricKey, metricObj] of Object.entries(results)) {
            const rec = asRecord(metricObj);
            if (!rec) {
              throw new HttpError(502, "Plausible aggregate metric entry is invalid.", {
                code: "plausible_invalid_response",
              });
            }
            const value =
              typeof rec.value === "number" && Number.isFinite(rec.value)
                ? rec.value
                : rec.value === null
                  ? null
                  : undefined;
            if (value === undefined) {
              throw new HttpError(502, "Plausible aggregate metric value is invalid.", {
                code: "plausible_invalid_response",
              });
            }
            const entry: { value: number | null; change?: number | null } = { value };
            if ("change" in rec) {
              entry.change =
                typeof rec.change === "number" && Number.isFinite(rec.change) ? rec.change : null;
            }
            Object.defineProperty(normalized, metricKey, {
              value: entry,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          return transport.sanitize({
            siteId,
            period,
            results: normalized,
          });
        }

        case "plausible_get_timeseries": {
          const input = parseInput(timeseriesInputSchema, parameters);
          const period = input.period ?? "30d";
          const metrics = input.metrics ?? ["visitors", "pageviews"];
          const { body } = await transport.send({
            path: "/timeseries",
            method: "GET",
            query: {
              site_id: siteId,
              period,
              date: input.date,
              metrics: metrics.join(","),
              interval: input.interval,
              filters: input.filters,
            },
          });
          const root = asRecord(body);
          if (!root || !Array.isArray(root.results)) {
            throw new HttpError(502, "Plausible timeseries response is missing results array.", {
              code: "plausible_invalid_response",
            });
          }
          const series = root.results.map((entry) => {
            const rec = asRecord(entry);
            const date = asString(rec?.date);
            if (!rec || !date) {
              throw new HttpError(502, "Plausible timeseries entry is missing date.", {
                code: "plausible_invalid_response",
              });
            }
            return rec;
          });
          return transport.sanitize({
            siteId,
            period,
            count: series.length,
            series,
          });
        }

        case "plausible_get_breakdown": {
          const input = parseInput(breakdownInputSchema, parameters);
          const period = input.period ?? "30d";
          const metrics = input.metrics ?? ["visitors", "pageviews"];
          const limit = input.limit ?? 25;
          const page = input.page ?? 1;
          const { body } = await transport.send({
            path: "/breakdown",
            method: "GET",
            query: {
              site_id: siteId,
              property: input.property,
              period,
              date: input.date,
              metrics: metrics.join(","),
              filters: input.filters,
              limit,
              page,
            },
          });
          const root = asRecord(body);
          if (!root || !Array.isArray(root.results)) {
            throw new HttpError(502, "Plausible breakdown response is missing results array.", {
              code: "plausible_invalid_response",
            });
          }
          const results = root.results.map((entry) => {
            const rec = asRecord(entry);
            if (!rec) {
              throw new HttpError(502, "Plausible breakdown entry is invalid.", {
                code: "plausible_invalid_response",
              });
            }
            return rec;
          });
          return transport.sanitize({
            siteId,
            period,
            property: input.property,
            page,
            limit,
            count: results.length,
            results,
          });
        }

        default:
          throw new HttpError(404, `Unknown Plausible tool: ${name}`, {
            code: "plausible_unknown_tool",
          });
      }
    },
  };
}
