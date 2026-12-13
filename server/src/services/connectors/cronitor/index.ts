import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { CRONITOR_OPERATIONS, CRONITOR_TOOLS, cronitorRisk } from "./catalog.js";

export { CRONITOR_TOOLS, cronitorRisk };

export const CRONITOR_API_BASE_URL = "https://cronitor.io/api";
export const CRONITOR_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const monitorKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      value !== "." &&
      value !== ".." &&
      !/[/?#\\\s\u0000-\u001f\u007f]/.test(value),
    { message: "Invalid Cronitor monitor key" },
  );

const monitorTypeSchema = z.enum(["job", "check", "heartbeat", "site"]);

const listMonitorsInputSchema = z
  .object({
    page: z.number().int().min(1).max(100).optional(),
    type: monitorTypeSchema.optional(),
    search: z.string().trim().min(1).max(200).optional(),
    tag: z.string().trim().min(1).max(100).optional(),
    group: z.string().trim().min(1).max(100).optional(),
    state: z.enum(["passing", "failing", "paused", "uninitialized"]).optional(),
  })
  .strict();

const getMonitorInputSchema = z
  .object({
    monitorKey: monitorKeySchema,
  })
  .strict();

const listIssuesInputSchema = z
  .object({
    page: z.number().int().min(1).max(100).optional(),
    state: z.enum(["unresolved", "investigating", "identified", "update", "resolved"]).optional(),
    search: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const listNotificationTemplatesInputSchema = z.object({}).strict();

const upsertMonitorInputSchema = z
  .object({
    key: monitorKeySchema,
    type: monitorTypeSchema,
    name: z.string().trim().min(1).max(200).optional(),
    schedule: z.string().trim().min(1).max(200).optional(),
    note: z.string().max(1000).optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
    notify: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    graceSeconds: z.number().int().min(0).max(86400).optional(),
    realertInterval: z.string().trim().min(1).max(100).optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    paused: z.boolean().optional(),
  })
  .strict();

const pauseMonitorInputSchema = z
  .object({
    monitorKey: monitorKeySchema,
    hours: z.number().int().min(0).max(8760),
  })
  .strict();

const deleteMonitorInputSchema = z
  .object({
    monitorKey: monitorKeySchema,
  })
  .strict();

const EXPECTED_CATALOG = new Map(
  CRONITOR_OPERATIONS.map((op) => {
    return [
      op.tool.name,
      {
        versionHash: descriptorHash(op.tool, op.risk),
        schemaHash: stableHash(op.tool.inputSchema),
        riskLevel: op.risk,
      },
    ] as const;
  }),
);

export function isCronitorConnection(connection: {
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
    cfg.sourceTemplateKey === "cronitor" &&
    methodKey === "cronitor-api-key" &&
    normalizedUrl === CRONITOR_API_BASE_URL
  );
}

export function isCurrentCronitorCatalogEntry(entry: {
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

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function extractApiKeyAndBasicToken(headers: Record<string, string>): {
  rawKey: string;
  basicToken: string;
} {
  let authHeader = "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string" && v.trim().length > 0) {
      authHeader = v.trim();
      break;
    }
  }
  if (!authHeader) {
    throw new HttpError(401, "Missing Cronitor API key", { code: "cronitor_auth_failed" });
  }

  if (/^basic\s+/i.test(authHeader)) {
    const basicToken = authHeader.replace(/^basic\s+/i, "").trim();
    if (!basicToken) {
      throw new HttpError(401, "Missing Cronitor API key", { code: "cronitor_auth_failed" });
    }
    const decoded = Buffer.from(basicToken, "base64").toString("utf8");
    const rawKey = decoded.includes(":") ? decoded.slice(0, decoded.indexOf(":")) : decoded;
    return { rawKey: rawKey.trim(), basicToken };
  }

  const rawKey = authHeader.replace(/^bearer\s+/i, "").trim();
  if (!rawKey) {
    throw new HttpError(401, "Missing Cronitor API key", { code: "cronitor_auth_failed" });
  }
  const basicToken = Buffer.from(`${rawKey}:`, "utf8").toString("base64");
  return { rawKey, basicToken };
}

function redactSecretStrings(value: unknown, secrets: readonly string[]): unknown {
  const needles = secrets.filter((s) => s.length >= 4);
  if (needles.length === 0) return value;

  const replaceInString = (input: string): string => {
    let out = input;
    for (const needle of needles) {
      if (out.includes(needle)) {
        out = out.split(needle).join("[redacted]");
      }
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return replaceInString(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        result[k] = walk(v);
      }
      return result;
    }
    return node;
  };

  return walk(value);
}

function summarizeMonitor(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const attrs = asRecord(obj.attributes);
  const key = asString(obj.key) ?? asString(attrs?.key);
  const code = asString(attrs?.code) ?? asString(obj.code);
  const name = asString(obj.name);
  if (!key && !code) return null;

  return {
    key,
    code,
    name,
    type: asString(obj.type),
    schedule: asString(obj.schedule),
    passing: asBoolean(obj.passing),
    paused: asBoolean(obj.paused),
    running: asBoolean(obj.running),
    disabled: asBoolean(obj.disabled),
    initialized: asBoolean(obj.initialized),
    created: asString(obj.created),
    nextExpectedAt: asNumber(obj.next_expected_at),
    graceSeconds: asNumber(obj.grace_seconds),
    realertInterval: asString(obj.realert_interval),
    timezone: asString(obj.timezone),
    group: asString(obj.group) ?? asString(attrs?.group_name),
    note: typeof obj.note === "string" ? obj.note : null,
    tags: asStringArray(obj.tags),
    notify: asStringArray(obj.notify),
    environments: asStringArray(obj.environments),
    latestIssue: asRecord(obj.latest_issue)
      ? {
          id: asString(asRecord(obj.latest_issue)?.id),
          key: asString(asRecord(obj.latest_issue)?.key),
          state: asString(asRecord(obj.latest_issue)?.state),
          startedAt: asString(asRecord(obj.latest_issue)?.started),
        }
      : null,
  };
}

function summarizeIssue(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asString(obj.id) ?? asString(obj.key);
  const name = asString(obj.name);
  if (!id && !name) return null;
  return {
    id: asString(obj.id),
    key: asString(obj.key),
    name,
    state: asString(obj.state),
    severity: asString(obj.severity),
    startedAt: asString(obj.started) ?? asString(obj.created),
    endedAt: asString(obj.ended),
    monitors: asStringArray(obj.monitors),
  };
}

function summarizeNotificationTemplate(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const key = asString(obj.key);
  const name = asString(obj.name);
  if (!key && !name) return null;

  const notifications = asRecord(obj.notifications);
  const channelCounts: Record<string, number> = {};
  if (notifications) {
    for (const [channel, entries] of Object.entries(notifications)) {
      if (Array.isArray(entries) && entries.length > 0) {
        channelCounts[channel] = entries.length;
      }
    }
  }

  const monitors = asStringArray(obj.monitors);
  return {
    key,
    name,
    status: asString(obj.status),
    monitorCount: monitors.length,
    monitors,
    channelCounts,
  };
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "Invalid Cronitor tool arguments", {
      code: "cronitor_invalid_arguments",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

export function cronitorClient(
  headers: Record<string, string>,
  request: RequestFn,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { rawKey, basicToken } = extractApiKeyAndBasicToken(headers);
  const secretNeedles = Array.from(
    new Set([rawKey, encodeURIComponent(rawKey), basicToken].filter((s) => s.length >= 4)),
  );

  let activeWriteDispatched = false;

  const redactAndSanitize = (value: unknown) =>
    transport.sanitize(redactSecretStrings(value, secretNeedles));

  const redactError = (err: unknown): never => {
    if (err instanceof HttpError) {
      const redactedMsg = redactSecretStrings(err.message, secretNeedles);
      const redactedDetails = redactSecretStrings(err.details, secretNeedles);
      throw new HttpError(
        err.status,
        typeof redactedMsg === "string" ? redactedMsg : err.message,
        redactedDetails,
      );
    }
    throw err;
  };

  const wrappedRequest: RequestFn = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.set("Authorization", `Basic ${basicToken}`);
    outgoingHeaders.set("Accept", "application/json");
    const parsedUrl = new URL(url);
    const wireMethod =
      init.method === "POST" && /\/monitors\/[^/]+\/pause\/\d+$/.test(parsedUrl.pathname)
        ? "GET"
        : init.method;
    return request(url, { ...init, method: wireMethod, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: CRONITOR_API_BASE_URL,
    headers: { Authorization: `Basic ${basicToken}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: CRONITOR_MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: {
        code: "cronitor_auth_failed",
        message: "Missing Cronitor API key. Reconnect with a valid Cronitor API key.",
        pattern: /^Basic [^\r\n]+$/,
      },
      invalidEndpoint: {
        code: "cronitor_invalid_endpoint",
        message: "Cronitor request targeted an invalid endpoint.",
      },
      deadlineExceeded: {
        code: "cronitor_deadline_exceeded",
        message: "Cronitor API request timed out.",
      },
      inputLimit: {
        code: "cronitor_invalid_arguments",
        message: "Cronitor request payload exceeded the safety limit.",
      },
      outputLimit: {
        code: "cronitor_response_too_large",
        message: "Cronitor response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "cronitor_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Cronitor write request failed after dispatch; verify monitor state before retrying."
            : "Cronitor API request failed due to a network error.",
        serverErrorMessage:
          "Cronitor write request returned a server error; verify monitor state before retrying.",
        interruptedMessage:
          "Cronitor write response was interrupted; verify monitor state before retrying.",
        unparseableWriteMessage:
          "Cronitor write returned an unparseable response; verify monitor state before retrying.",
      },
      invalidResponse: {
        code: "cronitor_invalid_response",
        message: "Cronitor returned an unexpected response payload.",
      },
      httpError: (status: number) => {
        if (status === 401) {
          return new HttpError(
            401,
            "Cronitor authentication failed. Reconnect with a valid Cronitor API key.",
            { code: "cronitor_auth_failed" },
          );
        }
        if (status === 403) {
          return new HttpError(
            403,
            "Cronitor API key does not have permission for this operation.",
            { code: "cronitor_permission_denied" },
          );
        }
        if (status === 404) {
          return new HttpError(404, "The requested Cronitor resource was not found.", {
            code: "cronitor_not_found",
          });
        }
        if (status === 429) {
          return new HttpError(429, "Cronitor API rate limit exceeded. Retry later.", {
            code: "cronitor_rate_limited",
          });
        }
        return new HttpError(502, `Cronitor API request failed with HTTP ${status}.`, {
          code: "cronitor_upstream_failed",
        });
      },
    },
  });

  async function runWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw new HttpError(504, "Cronitor API request timed out before dispatch.", {
        code: "cronitor_deadline_exceeded",
      });
    }
    if (typeof deadlineAt === "number" && Date.now() >= deadlineAt) {
      throw new HttpError(504, "Cronitor API request timed out before dispatch.", {
        code: "cronitor_deadline_exceeded",
      });
    }
    activeWriteDispatched = true;
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof HttpError &&
        err.status === 504 &&
        activeWriteDispatched
      ) {
        throw new HttpError(
          504,
          "Cronitor write request timed out after dispatch; verify monitor state before retrying.",
          { code: "cronitor_outcome_unknown" },
        );
      }
      return redactError(err);
    } finally {
      activeWriteDispatched = false;
    }
  }

  return {
    async probe() {
      try {
        const { body: raw } = await transport.send({
          path: "/monitors",
          method: "GET",
          query: { page: 1 },
        });
        const obj = asRecord(raw);
        if (!obj || !Array.isArray(obj.monitors)) {
          throw new HttpError(502, "Cronitor returned an unexpected monitors payload.", {
            code: "cronitor_invalid_response",
          });
        }
        return redactAndSanitize({
          ok: true,
          workspaceLabel: "Cronitor",
          details: {
            totalMonitorCount: asNumber(obj.total_monitor_count) ?? obj.monitors.length,
            apiVersion: asString(obj.version),
          },
        });
      } catch (err) {
        return redactError(err);
      }
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "cronitor_list_monitors": {
          const input = parseInput(listMonitorsInputSchema, parameters);
          try {
            const { body: raw } = await transport.send({
              path: "/monitors",
              method: "GET",
              query: {
                page: input.page,
                type: input.type,
                search: input.search,
                tag: input.tag,
                group: input.group,
                state: input.state,
              },
            });
            const obj = asRecord(raw);
            if (!obj || !Array.isArray(obj.monitors)) {
              throw new HttpError(502, "Cronitor returned an unexpected monitors payload.", {
                code: "cronitor_invalid_response",
              });
            }
            const monitors = obj.monitors.map((item) => {
              const summary = summarizeMonitor(item);
              if (!summary) {
                throw new HttpError(502, "Cronitor returned an invalid monitor entry.", {
                  code: "cronitor_invalid_response",
                });
              }
              return summary;
            });
            return redactAndSanitize({
              page: asNumber(obj.page) ?? input.page ?? 1,
              pageSize: asNumber(obj.page_size),
              totalMonitorCount: asNumber(obj.total_monitor_count) ?? monitors.length,
              monitors,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "cronitor_get_monitor": {
          const input = parseInput(getMonitorInputSchema, parameters);
          try {
            const { body: raw } = await transport.send({
              path: `/monitors/${encodeURIComponent(input.monitorKey)}`,
              method: "GET",
            });
            const monitor = summarizeMonitor(raw);
            if (!monitor) {
              throw new HttpError(502, "Cronitor returned an unexpected monitor payload.", {
                code: "cronitor_invalid_response",
              });
            }
            return redactAndSanitize({ monitor });
          } catch (err) {
            return redactError(err);
          }
        }

        case "cronitor_list_issues": {
          const input = parseInput(listIssuesInputSchema, parameters);
          try {
            const { body: raw } = await transport.send({
              path: "/issues",
              method: "GET",
              query: {
                page: input.page,
                state: input.state,
                search: input.search,
              },
            });
            const obj = asRecord(raw);
            if (!obj || !Array.isArray(obj.data)) {
              throw new HttpError(502, "Cronitor returned an unexpected issues payload.", {
                code: "cronitor_invalid_response",
              });
            }
            const issues = obj.data.map((item) => {
              const summary = summarizeIssue(item);
              if (!summary) {
                throw new HttpError(502, "Cronitor returned an invalid issue entry.", {
                  code: "cronitor_invalid_response",
                });
              }
              return summary;
            });
            return redactAndSanitize({
              page: asNumber(obj.page) ?? input.page ?? 1,
              pageCount: asNumber(obj.page_count),
              pageSize: asNumber(obj.page_size),
              totalCount: asNumber(obj.total_count) ?? issues.length,
              issues,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "cronitor_list_notification_templates": {
          parseInput(listNotificationTemplatesInputSchema, parameters);
          try {
            const { body: raw } = await transport.send({
              path: "/notifications",
              method: "GET",
            });
            const obj = asRecord(raw);
            if (!obj || !Array.isArray(obj.templates)) {
              throw new HttpError(
                502,
                "Cronitor returned an unexpected notification templates payload.",
                { code: "cronitor_invalid_response" },
              );
            }
            const templates = obj.templates.map((item) => {
              const summary = summarizeNotificationTemplate(item);
              if (!summary) {
                throw new HttpError(
                  502,
                  "Cronitor returned an invalid notification template entry.",
                  { code: "cronitor_invalid_response" },
                );
              }
              return summary;
            });
            return redactAndSanitize({
              count: templates.length,
              templates,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "cronitor_upsert_monitor": {
          const input = parseInput(upsertMonitorInputSchema, parameters);
          const monitorBody: Record<string, unknown> = {
            key: input.key,
            type: input.type,
          };
          if (input.name !== undefined) monitorBody.name = input.name;
          if (input.schedule !== undefined) monitorBody.schedule = input.schedule;
          if (input.note !== undefined) monitorBody.note = input.note;
          if (input.tags !== undefined) monitorBody.tags = input.tags;
          if (input.notify !== undefined) monitorBody.notify = input.notify;
          if (input.graceSeconds !== undefined) monitorBody.grace_seconds = input.graceSeconds;
          if (input.realertInterval !== undefined) {
            monitorBody.realert_interval = input.realertInterval;
          }
          if (input.timezone !== undefined) monitorBody.timezone = input.timezone;
          if (input.paused !== undefined) monitorBody.paused = input.paused;

          return runWrite(async () => {
            const { body: raw } = await transport.send({
              path: "/monitors",
              method: "PUT",
              jsonBody: { monitors: [monitorBody] },
            });
            const candidates = Array.isArray(raw)
              ? raw
              : Array.isArray(asRecord(raw)?.monitors)
                ? (asRecord(raw)?.monitors as unknown[])
                : asRecord(raw)
                  ? [raw]
                  : [];
            const first = candidates.length > 0 ? summarizeMonitor(candidates[0]) : null;
            if (!first) {
              throw new HttpError(
                502,
                "Cronitor upsert returned an unexpected response; verify monitor state before retrying.",
                { code: "cronitor_outcome_unknown" },
              );
            }
            return redactAndSanitize({ monitor: first });
          });
        }

        case "cronitor_pause_monitor": {
          const input = parseInput(pauseMonitorInputSchema, parameters);
          return runWrite(async () => {
            await transport.send({
              path: `/monitors/${encodeURIComponent(input.monitorKey)}/pause/${input.hours}`,
              method: "POST",
            });
            return redactAndSanitize({
              monitorKey: input.monitorKey,
              hours: input.hours,
              paused: input.hours > 0,
            });
          });
        }

        case "cronitor_delete_monitor": {
          const input = parseInput(deleteMonitorInputSchema, parameters);
          return runWrite(async () => {
            await transport.send({
              path: `/monitors/${encodeURIComponent(input.monitorKey)}`,
              method: "DELETE",
            });
            return redactAndSanitize({
              deleted: true,
              monitorKey: input.monitorKey,
            });
          });
        }

        default:
          throw new HttpError(404, `Unknown Cronitor tool: ${name}`, {
            code: "cronitor_unknown_tool",
          });
      }
    },
  };
}
