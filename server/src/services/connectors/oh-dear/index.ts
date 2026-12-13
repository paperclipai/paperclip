import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { OH_DEAR_OPERATIONS, OH_DEAR_TOOLS, ohDearRisk } from "./catalog.js";

export { OH_DEAR_TOOLS, ohDearRisk };

export const OH_DEAR_API_BASE_URL = "https://ohdear.app/api";
export const OH_DEAR_METHOD = "oh-dear-api-key";
export const OH_DEAR_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

function isValidOhDearTimestamp(value: string): boolean {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  if (hour > 23 || min > 59 || sec > 59) return false;
  const dt = new Date(Date.UTC(year, month - 1, day, hour, min, sec));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

const timestampSchema = z
  .string()
  .trim()
  .refine(isValidOhDearTimestamp, { message: "Timestamp must be a valid UTC YYYYMMDDHHmmss value" });

const positiveIdSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const pageSchema = z.number().int().min(1).max(1000);

const listMonitorsInputSchema = z
  .object({
    page: pageSchema.optional(),
    teamId: positiveIdSchema.optional(),
    groupName: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const getMonitorInputSchema = z
  .object({
    monitorId: positiveIdSchema,
  })
  .strict();

const getUptimeInputSchema = z
  .object({
    monitorId: positiveIdSchema,
    startedAt: timestampSchema,
    endedAt: timestampSchema,
    split: z.enum(["hour", "day", "month"]).optional(),
  })
  .strict()
  .refine((v) => v.startedAt <= v.endedAt, {
    message: "startedAt must be less than or equal to endedAt",
    path: ["endedAt"],
  });

const getDowntimeInputSchema = z
  .object({
    monitorId: positiveIdSchema,
    startedAt: timestampSchema,
    endedAt: timestampSchema,
    page: pageSchema.optional(),
  })
  .strict()
  .refine((v) => v.startedAt <= v.endedAt, {
    message: "startedAt must be less than or equal to endedAt",
    path: ["endedAt"],
  });

const listBrokenLinksInputSchema = z
  .object({
    monitorId: positiveIdSchema,
    page: pageSchema.optional(),
  })
  .strict();

const getCertificateHealthInputSchema = z
  .object({
    monitorId: positiveIdSchema,
  })
  .strict();

const listStatusPagesInputSchema = z
  .object({
    page: pageSchema.optional(),
  })
  .strict();

const requestCheckRunInputSchema = z
  .object({
    checkId: positiveIdSchema,
  })
  .strict();

const snoozeCheckInputSchema = z
  .object({
    checkId: positiveIdSchema,
    minutes: z.number().int().min(1).max(43200),
  })
  .strict();

const EXPECTED_CATALOG = new Map(
  OH_DEAR_OPERATIONS.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function isOhDearConnection(connection: {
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
    cfg.sourceTemplateKey === "oh-dear" &&
    methodKey === OH_DEAR_METHOD &&
    normalizedUrl === OH_DEAR_API_BASE_URL
  );
}

export function isCurrentOhDearCatalogEntry(entry: {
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

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function summarizeCheck(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.id);
  const type = asString(obj.type);
  if (id === null || !type) return null;
  return {
    id,
    type,
    label: asString(obj.label),
    enabled: asBoolean(obj.enabled),
    latestRunEndedAt: asString(obj.latest_run_ended_at),
    latestRunResult: asString(obj.latest_run_result),
    summary: asString(obj.summary),
    activeSnooze: asRecord(obj.active_snooze),
  };
}

function summarizeMonitor(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.id);
  const url = asString(obj.url);
  if (id === null || !url) return null;
  const checks = Array.isArray(obj.checks)
    ? obj.checks.map(summarizeCheck).filter((c): c is Record<string, unknown> => c !== null)
    : [];
  return {
    id,
    teamId: asNumber(obj.team_id),
    type: asString(obj.type),
    url,
    usesHttps: asBoolean(obj.uses_https),
    label: asString(obj.label),
    groupName: typeof obj.group_name === "string" ? obj.group_name : null,
    tags: asStringArray(obj.tags),
    latestRunDate: asString(obj.latest_run_date),
    summarizedCheckResult: asString(obj.summarized_check_result),
    checks,
  };
}

function extractPageMeta(obj: Record<string, unknown>, fallbackPage: number) {
  const meta = asRecord(obj.meta);
  const currentPage = asNumber(meta?.current_page) ?? fallbackPage;
  const lastPage = asNumber(meta?.last_page);
  const total = asNumber(meta?.total);
  return {
    currentPage,
    lastPage,
    total,
    hasMore: lastPage !== null ? currentPage < lastPage : false,
  };
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "Invalid Oh Dear tool arguments.", {
      code: "oh_dear_invalid_arguments",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

export function ohDearClient(
  headers: Record<string, string>,
  request: RequestFn,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  let activeWriteDispatched = false;

  const transport = createGovernedRestTransport({
    baseUrl: OH_DEAR_API_BASE_URL,
    headers,
    defaultHeaders: { Accept: "application/json" },
    request,
    signal,
    deadlineAt,
    maxBytes: OH_DEAR_MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: {
        code: "oh_dear_auth_failed",
        message: "Missing Oh Dear API token. Reconnect with a valid Oh Dear API token.",
      },
      invalidEndpoint: {
        code: "oh_dear_invalid_endpoint",
        message: "Oh Dear request targeted an invalid endpoint.",
      },
      deadlineExceeded: {
        code: "oh_dear_deadline_exceeded",
        message: "Oh Dear API request timed out.",
      },
      inputLimit: {
        code: "oh_dear_invalid_arguments",
        message: "Oh Dear request exceeded the safety limit.",
      },
      outputLimit: {
        code: "oh_dear_response_too_large",
        message: "Oh Dear response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "oh_dear_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Oh Dear write request failed after dispatch; verify check state before retrying."
            : "Oh Dear API request failed due to a network error.",
        serverErrorMessage:
          "Oh Dear write request returned a server error; verify check state before retrying.",
        interruptedMessage:
          "Oh Dear write response was interrupted; verify check state before retrying.",
        unparseableWriteMessage:
          "Oh Dear write returned an unparseable response; verify check state before retrying.",
      },
      invalidResponse: {
        code: "oh_dear_invalid_response",
        message: "Oh Dear returned an unexpected response payload.",
      },
      httpError: (status: number) => {
        if (status === 401) {
          return new HttpError(401, "Oh Dear authentication failed. Check your API token.", {
            code: "oh_dear_auth_failed",
          });
        }
        if (status === 403) {
          return new HttpError(403, "Oh Dear API token does not have permission for this resource.", {
            code: "oh_dear_permission_denied",
          });
        }
        if (status === 404) {
          return new HttpError(404, "Requested Oh Dear resource was not found.", {
            code: "oh_dear_not_found",
          });
        }
        if (status === 429) {
          return new HttpError(429, "Oh Dear API rate limit exceeded. Retry later.", {
            code: "oh_dear_rate_limited",
          });
        }
        return new HttpError(502, `Oh Dear API request failed with HTTP ${status}.`, {
          code: "oh_dear_upstream_failed",
        });
      },
    },
  });

  async function runWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw new HttpError(504, "Oh Dear API request timed out before dispatch.", {
        code: "oh_dear_deadline_exceeded",
      });
    }
    if (typeof deadlineAt === "number" && Date.now() >= deadlineAt) {
      throw new HttpError(504, "Oh Dear API request timed out before dispatch.", {
        code: "oh_dear_deadline_exceeded",
      });
    }
    activeWriteDispatched = true;
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError && err.status === 504 && activeWriteDispatched) {
        throw new HttpError(
          504,
          "Oh Dear write request timed out after dispatch; verify check state before retrying.",
          { code: "oh_dear_outcome_unknown" },
        );
      }
      throw err;
    } finally {
      activeWriteDispatched = false;
    }
  }

  return {
    async probe() {
      const { body } = await transport.send({ path: "/me", method: "GET" });
      const obj = asRecord(body);
      const id = asNumber(obj?.id);
      const name = asString(obj?.name);
      if (!obj || id === null || !name) {
        throw new HttpError(502, "Oh Dear /me response is missing user identity fields.", {
          code: "oh_dear_invalid_response",
        });
      }
      const teams = Array.isArray(obj.teams) ? obj.teams : [];
      return transport.sanitize({
        ok: true,
        workspaceLabel: name,
        accountId: String(id),
        details: {
          teamCount: teams.length,
        },
      });
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "oh_dear_list_monitors": {
          const input = parseInput(listMonitorsInputSchema, parameters);
          const { body } = await transport.send({
            path: "/monitors",
            method: "GET",
            query: {
              "page[number]": input.page,
              "filter[team_id]": input.teamId,
              "filter[group_name]": input.groupName,
            },
          });
          const obj = asRecord(body);
          if (!obj || !Array.isArray(obj.data)) {
            throw new HttpError(502, "Oh Dear monitors response is missing data array.", {
              code: "oh_dear_invalid_response",
            });
          }
          const monitors = obj.data.map((entry) => {
            const summary = summarizeMonitor(entry);
            if (!summary) {
              throw new HttpError(502, "Oh Dear returned an invalid monitor entry.", {
                code: "oh_dear_invalid_response",
              });
            }
            return summary;
          });
          return transport.sanitize({
            pagination: extractPageMeta(obj, input.page ?? 1),
            count: monitors.length,
            monitors,
          });
        }

        case "oh_dear_get_monitor": {
          const input = parseInput(getMonitorInputSchema, parameters);
          const { body } = await transport.send({
            path: `/monitors/${input.monitorId}`,
            method: "GET",
          });
          const monitor = summarizeMonitor(body);
          if (!monitor) {
            throw new HttpError(502, "Oh Dear monitor response is missing required fields.", {
              code: "oh_dear_invalid_response",
            });
          }
          return transport.sanitize({ monitor });
        }

        case "oh_dear_get_uptime": {
          const input = parseInput(getUptimeInputSchema, parameters);
          const { body } = await transport.send({
            path: `/monitors/${input.monitorId}/uptime`,
            method: "GET",
            query: {
              "filter[started_at]": input.startedAt,
              "filter[ended_at]": input.endedAt,
              split: input.split ?? "day",
            },
          });
          if (!Array.isArray(body)) {
            throw new HttpError(502, "Oh Dear uptime response is not an array.", {
              code: "oh_dear_invalid_response",
            });
          }
          const intervals = body.map((entry) => {
            const rec = asRecord(entry);
            const datetime = asString(rec?.datetime);
            const uptimePercentage = asNumber(rec?.uptime_percentage);
            if (!datetime || uptimePercentage === null) {
              throw new HttpError(502, "Oh Dear returned an invalid uptime interval.", {
                code: "oh_dear_invalid_response",
              });
            }
            return { datetime, uptimePercentage };
          });
          return transport.sanitize({
            monitorId: input.monitorId,
            split: input.split ?? "day",
            count: intervals.length,
            intervals,
          });
        }

        case "oh_dear_get_downtime": {
          const input = parseInput(getDowntimeInputSchema, parameters);
          const { body } = await transport.send({
            path: `/monitors/${input.monitorId}/downtime`,
            method: "GET",
            query: {
              "filter[started_at]": input.startedAt,
              "filter[ended_at]": input.endedAt,
              "page[number]": input.page,
            },
          });
          const obj = asRecord(body);
          if (!obj || !Array.isArray(obj.data)) {
            throw new HttpError(502, "Oh Dear downtime response is missing data array.", {
              code: "oh_dear_invalid_response",
            });
          }
          const periods = obj.data.map((entry) => {
            const rec = asRecord(entry);
            const startedAt = asString(rec?.started_at);
            if (!rec || !startedAt) {
              throw new HttpError(502, "Oh Dear returned an invalid downtime entry.", {
                code: "oh_dear_invalid_response",
              });
            }
            return {
              id: asNumber(rec.id),
              startedAt,
              endedAt: asString(rec.ended_at),
              notesHtml: asString(rec.notes_html),
              notesMarkdown: asString(rec.notes_markdown),
            };
          });
          return transport.sanitize({
            monitorId: input.monitorId,
            pagination: extractPageMeta(obj, input.page ?? 1),
            count: periods.length,
            downtime: periods,
          });
        }

        case "oh_dear_list_broken_links": {
          const input = parseInput(listBrokenLinksInputSchema, parameters);
          const { body } = await transport.send({
            path: `/broken-links/${input.monitorId}`,
            method: "GET",
            query: { "page[number]": input.page },
          });
          const obj = asRecord(body);
          if (!obj || !Array.isArray(obj.data)) {
            throw new HttpError(502, "Oh Dear broken-links response is missing data array.", {
              code: "oh_dear_invalid_response",
            });
          }
          const links = obj.data.map((entry) => {
            const rec = asRecord(entry);
            const crawledUrl = asString(rec?.crawled_url);
            if (!rec || !crawledUrl) {
              throw new HttpError(502, "Oh Dear returned an invalid broken link entry.", {
                code: "oh_dear_invalid_response",
              });
            }
            return {
              statusCode: asNumber(rec.status_code),
              crawledUrl,
              foundOnUrl: asString(rec.found_on_url),
              linkText: asString(rec.link_text),
              internal: asBoolean(rec.internal),
            };
          });
          return transport.sanitize({
            monitorId: input.monitorId,
            pagination: extractPageMeta(obj, input.page ?? 1),
            count: links.length,
            brokenLinks: links,
          });
        }

        case "oh_dear_get_certificate_health": {
          const input = parseInput(getCertificateHealthInputSchema, parameters);
          const { body } = await transport.send({
            path: `/certificate-health/${input.monitorId}`,
            method: "GET",
          });
          const obj = asRecord(body);
          const details = asRecord(obj?.certificate_details);
          const checks = Array.isArray(obj?.certificate_checks) ? obj.certificate_checks : null;
          if (!obj || (!details && !checks)) {
            throw new HttpError(502, "Oh Dear certificate health response is missing details.", {
              code: "oh_dear_invalid_response",
            });
          }
          return transport.sanitize({
            monitorId: input.monitorId,
            certificateDetails: details
              ? {
                  issuer: asString(details.issuer),
                  validFrom: asString(details.valid_from),
                  validUntil: asString(details.valid_until),
                }
              : null,
            certificateChecks: (checks ?? []).map((item) => {
              const rec = asRecord(item);
              return {
                type: asString(rec?.type),
                label: asString(rec?.label),
                passed: asBoolean(rec?.passed),
              };
            }),
            certificateChainIssuers: asStringArray(obj.certificate_chain_issuers),
          });
        }

        case "oh_dear_list_status_pages": {
          const input = parseInput(listStatusPagesInputSchema, parameters);
          const { body } = await transport.send({
            path: "/status-pages",
            method: "GET",
            query: { "page[number]": input.page },
          });
          const obj = asRecord(body);
          if (!obj || !Array.isArray(obj.data)) {
            throw new HttpError(502, "Oh Dear status pages response is missing data array.", {
              code: "oh_dear_invalid_response",
            });
          }
          const statusPages = obj.data.map((entry) => {
            const rec = asRecord(entry);
            const id = asNumber(rec?.id);
            const title = asString(rec?.title);
            if (!rec || id === null || !title) {
              throw new HttpError(502, "Oh Dear returned an invalid status page entry.", {
                code: "oh_dear_invalid_response",
              });
            }
            return {
              id,
              teamId: asNumber(rec.team_id),
              title,
              domain: asString(rec.domain),
              fullUrl: asString(rec.full_url),
              summarizedStatus: asString(rec.summarized_status),
            };
          });
          return transport.sanitize({
            pagination: extractPageMeta(obj, input.page ?? 1),
            count: statusPages.length,
            statusPages,
          });
        }

        case "oh_dear_request_check_run": {
          const input = parseInput(requestCheckRunInputSchema, parameters);
          return runWrite(async () => {
            const { body } = await transport.send({
              path: `/checks/${input.checkId}/request-run`,
              method: "POST",
            });
            const check = body === null ? null : summarizeCheck(body);
            if (body !== null && !check) {
              throw new HttpError(
                502,
                "Oh Dear check run request returned an unexpected response; verify check state before retrying.",
                { code: "oh_dear_outcome_unknown" },
              );
            }
            return transport.sanitize({
              requested: true,
              checkId: input.checkId,
              check,
            });
          });
        }

        case "oh_dear_snooze_check": {
          const input = parseInput(snoozeCheckInputSchema, parameters);
          return runWrite(async () => {
            const { body } = await transport.send({
              path: `/checks/${input.checkId}/snooze`,
              method: "POST",
              jsonBody: { minutes: input.minutes },
            });
            const check = summarizeCheck(body);
            if (!check) {
              throw new HttpError(
                502,
                "Oh Dear snooze returned an unexpected response; verify check state before retrying.",
                { code: "oh_dear_outcome_unknown" },
              );
            }
            return transport.sanitize({
              snoozed: true,
              checkId: input.checkId,
              minutes: input.minutes,
              check,
            });
          });
        }

        default:
          throw new HttpError(404, `Unknown Oh Dear tool: ${name}`, {
            code: "oh_dear_unknown_tool",
          });
      }
    },
  };
}
