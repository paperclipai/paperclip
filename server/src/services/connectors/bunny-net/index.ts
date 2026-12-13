import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { BUNNY_NET_OPERATIONS, BUNNY_NET_TOOLS, bunnyNetRisk } from "./catalog.js";

export { BUNNY_NET_TOOLS, bunnyNetRisk };

export const BUNNY_NET_API_BASE_URL = "https://api.bunny.net";
export const BUNNY_NET_METHOD = "bunny-net-api-key";
export const BUNNY_NET_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const positiveIdSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const paginationInputSchema = z
  .object({
    page: z.number().int().min(1).max(1000).optional(),
    perPage: z.number().int().min(1).max(1000).optional(),
    search: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const getStorageZoneInputSchema = z
  .object({
    storageZoneId: positiveIdSchema,
  })
  .strict();

const listRegionsInputSchema = z.object({}).strict();

const purgePullZoneCacheInputSchema = z
  .object({
    pullZoneId: positiveIdSchema,
    cacheTag: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const purgeUrlInputSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(8)
      .max(2048)
      .refine((raw) => {
        try {
          const parsed = new URL(raw);
          return (
            (parsed.protocol === "https:" || parsed.protocol === "http:") &&
            !parsed.username &&
            !parsed.password &&
            parsed.hostname.length > 0
          );
        } catch {
          return false;
        }
      }, { message: "URL must be a valid HTTP(S) URL without embedded credentials" }),
  })
  .strict();

const EXPECTED_CATALOG = new Map(
  BUNNY_NET_OPERATIONS.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function isBunnyNetConnection(connection: {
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
    cfg.sourceTemplateKey === "bunny-net" &&
    methodKey === BUNNY_NET_METHOD &&
    normalizedUrl === BUNNY_NET_API_BASE_URL
  );
}

export function isCurrentBunnyNetCatalogEntry(entry: {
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

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if ((lower === "authorization" || lower === "accesskey") && typeof v === "string") {
      const stripped = v.replace(/^bearer\s+/i, "").trim();
      if (stripped.length > 0 && !/[\r\n]/.test(stripped)) {
        return stripped;
      }
    }
  }
  throw new HttpError(401, "Missing Bunny.net API key.", {
    code: "bunny_net_auth_failed",
  });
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
        Object.defineProperty(result, k, {
          value: walk(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }
    return node;
  };

  return walk(value);
}

function unwrapPaginatedOrArray(raw: unknown): {
  items: unknown[];
  currentPage: number | null;
  totalItems: number | null;
  hasMoreItems: boolean;
} | null {
  if (Array.isArray(raw)) {
    return {
      items: raw,
      currentPage: 1,
      totalItems: raw.length,
      hasMoreItems: false,
    };
  }
  const obj = asRecord(raw);
  if (obj && Array.isArray(obj.Items)) {
    return {
      items: obj.Items,
      currentPage: asNumber(obj.CurrentPage),
      totalItems: asNumber(obj.TotalItems) ?? obj.Items.length,
      hasMoreItems: asBoolean(obj.HasMoreItems) ?? false,
    };
  }
  return null;
}

function summarizePullZone(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.Id);
  const name = asString(obj.Name);
  if (id === null || !name) return null;
  return {
    id,
    name,
    originUrl: asString(obj.OriginUrl),
    enabled: asBoolean(obj.Enabled),
    storageZoneId: asNumber(obj.StorageZoneId),
    monthlyBandwidthUsed: asNumber(obj.MonthlyBandwidthUsed),
    monthlyBandwidthLimit: asNumber(obj.MonthlyBandwidthLimit),
    hostnames: Array.isArray(obj.Hostnames)
      ? obj.Hostnames.map((h) => {
          const rec = asRecord(h);
          return rec ? asString(rec.Value) : null;
        }).filter((v): v is string => v !== null)
      : [],
  };
}

function summarizeStorageZone(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.Id);
  const name = asString(obj.Name);
  if (id === null || !name) return null;
  return {
    id,
    name,
    region: asString(obj.Region),
    replicationRegions: asStringArray(obj.ReplicationRegions),
    storageHostname: asString(obj.StorageHostname),
    s3Hostname: asString(obj.S3Hostname),
    storageUsed: asNumber(obj.StorageUsed),
    filesStored: asNumber(obj.FilesStored),
    deleted: asBoolean(obj.Deleted),
    dateModified: asString(obj.DateModified),
    zoneTier: asNumber(obj.ZoneTier),
  };
}

function summarizeDnsZone(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.Id);
  const domain = asString(obj.Domain);
  if (id === null || !domain) return null;
  return {
    id,
    domain,
    dateModified: asString(obj.DateModified),
    dateCreated: asString(obj.DateCreated),
    nameserver1: asString(obj.Nameserver1),
    nameserver2: asString(obj.Nameserver2),
    recordsCount: Array.isArray(obj.Records) ? obj.Records.length : asNumber(obj.RecordsCount),
  };
}

function summarizeRegion(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.Id);
  const name = asString(obj.Name);
  const regionCode = asString(obj.RegionCode);
  if (id === null || !name || !regionCode) return null;
  return {
    id,
    name,
    regionCode,
    continentCode: asString(obj.ContinentCode),
    countryCode: asString(obj.CountryCode),
    pricePerGigabyte: asNumber(obj.PricePerGigabyte),
    allowLatencyRouting: asBoolean(obj.AllowLatencyRouting),
  };
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "Invalid Bunny.net tool arguments.", {
      code: "bunny_net_invalid_arguments",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

export function bunnyNetClient(
  headers: Record<string, string>,
  request: RequestFn,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  const secretNeedles = Array.from(
    new Set([apiKey, encodeURIComponent(apiKey)].filter((s) => s.length >= 4)),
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
    outgoingHeaders.delete("Authorization");
    outgoingHeaders.set("AccessKey", apiKey);
    outgoingHeaders.set("Accept", "application/json");
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: BUNNY_NET_API_BASE_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: BUNNY_NET_MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: {
        code: "bunny_net_auth_failed",
        message: "Missing Bunny.net API key.",
      },
      invalidEndpoint: {
        code: "bunny_net_invalid_endpoint",
        message: "Bunny.net request targeted an invalid endpoint.",
      },
      deadlineExceeded: {
        code: "bunny_net_deadline_exceeded",
        message: "Bunny.net API request timed out.",
      },
      inputLimit: {
        code: "bunny_net_invalid_arguments",
        message: "Bunny.net request exceeded the safety limit.",
      },
      outputLimit: {
        code: "bunny_net_response_too_large",
        message: "Bunny.net response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "bunny_net_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Bunny.net write request failed after dispatch; verify zone state before retrying."
            : "Bunny.net API request failed due to a network error.",
        serverErrorMessage:
          "Bunny.net write request returned a server error; verify zone state before retrying.",
        interruptedMessage:
          "Bunny.net write response was interrupted; verify zone state before retrying.",
        unparseableWriteMessage:
          "Bunny.net write returned an unparseable response; verify zone state before retrying.",
      },
      invalidResponse: {
        code: "bunny_net_invalid_response",
        message: "Bunny.net returned an unexpected response payload.",
      },
      httpError: (status: number) => {
        if (status === 401) {
          return new HttpError(401, "Bunny.net authentication failed. Check your API AccessKey.", {
            code: "bunny_net_auth_failed",
          });
        }
        if (status === 403) {
          return new HttpError(403, "Bunny.net API key does not have permission for this operation.", {
            code: "bunny_net_permission_denied",
          });
        }
        if (status === 404) {
          return new HttpError(404, "Requested Bunny.net resource was not found.", {
            code: "bunny_net_not_found",
          });
        }
        if (status === 429) {
          return new HttpError(429, "Bunny.net API rate limit exceeded. Retry later.", {
            code: "bunny_net_rate_limited",
          });
        }
        return new HttpError(502, `Bunny.net API request failed with HTTP ${status}.`, {
          code: "bunny_net_upstream_failed",
        });
      },
    },
  });

  async function runWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw new HttpError(504, "Bunny.net API request timed out before dispatch.", {
        code: "bunny_net_deadline_exceeded",
      });
    }
    if (typeof deadlineAt === "number" && Date.now() >= deadlineAt) {
      throw new HttpError(504, "Bunny.net API request timed out before dispatch.", {
        code: "bunny_net_deadline_exceeded",
      });
    }
    activeWriteDispatched = true;
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError && err.status === 504 && activeWriteDispatched) {
        throw new HttpError(
          504,
          "Bunny.net write request timed out after dispatch; verify zone state before retrying.",
          { code: "bunny_net_outcome_unknown" },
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
        const { body } = await transport.send({
          path: "/pullzone",
          method: "GET",
          query: { page: 1, perPage: 1 },
        });
        const unwrapped = unwrapPaginatedOrArray(body);
        if (!unwrapped) {
          throw new HttpError(502, "Bunny.net probe returned an unexpected payload.", {
            code: "bunny_net_invalid_response",
          });
        }
        return redactAndSanitize({
          ok: true,
          workspaceLabel: "Bunny.net",
          details: {
            pullZoneCount: unwrapped.totalItems ?? unwrapped.items.length,
          },
        });
      } catch (err) {
        return redactError(err);
      }
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "bunny_net_list_pull_zones": {
          const input = parseInput(paginationInputSchema, parameters);
          try {
            const { body } = await transport.send({
              path: "/pullzone",
              method: "GET",
              query: {
                page: input.page,
                perPage: input.perPage,
                search: input.search,
              },
            });
            const unwrapped = unwrapPaginatedOrArray(body);
            if (!unwrapped) {
              throw new HttpError(502, "Bunny.net pull zones response is invalid.", {
                code: "bunny_net_invalid_response",
              });
            }
            const pullZones = unwrapped.items.map((item) => {
              const summary = summarizePullZone(item);
              if (!summary) {
                throw new HttpError(502, "Bunny.net returned an invalid pull zone entry.", {
                  code: "bunny_net_invalid_response",
                });
              }
              return summary;
            });
            return redactAndSanitize({
              currentPage: unwrapped.currentPage ?? input.page ?? 1,
              totalItems: unwrapped.totalItems ?? pullZones.length,
              hasMoreItems: unwrapped.hasMoreItems,
              count: pullZones.length,
              pullZones,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "bunny_net_list_storage_zones": {
          const input = parseInput(paginationInputSchema, parameters);
          try {
            const { body } = await transport.send({
              path: "/storagezone",
              method: "GET",
              query: {
                page: input.page,
                perPage: input.perPage,
                search: input.search,
              },
            });
            const unwrapped = unwrapPaginatedOrArray(body);
            if (!unwrapped) {
              throw new HttpError(502, "Bunny.net storage zones response is invalid.", {
                code: "bunny_net_invalid_response",
              });
            }
            const storageZones = unwrapped.items.map((item) => {
              const summary = summarizeStorageZone(item);
              if (!summary) {
                throw new HttpError(502, "Bunny.net returned an invalid storage zone entry.", {
                  code: "bunny_net_invalid_response",
                });
              }
              return summary;
            });
            return redactAndSanitize({
              currentPage: unwrapped.currentPage ?? input.page ?? 1,
              totalItems: unwrapped.totalItems ?? storageZones.length,
              hasMoreItems: unwrapped.hasMoreItems,
              count: storageZones.length,
              storageZones,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "bunny_net_get_storage_zone": {
          const input = parseInput(getStorageZoneInputSchema, parameters);
          try {
            const { body } = await transport.send({
              path: `/storagezone/${input.storageZoneId}`,
              method: "GET",
            });
            const storageZone = summarizeStorageZone(body);
            if (!storageZone) {
              throw new HttpError(502, "Bunny.net storage zone response is invalid.", {
                code: "bunny_net_invalid_response",
              });
            }
            return redactAndSanitize({ storageZone });
          } catch (err) {
            return redactError(err);
          }
        }

        case "bunny_net_list_dns_zones": {
          const input = parseInput(paginationInputSchema, parameters);
          try {
            const { body } = await transport.send({
              path: "/dnszone",
              method: "GET",
              query: {
                page: input.page,
                perPage: input.perPage,
                search: input.search,
              },
            });
            const unwrapped = unwrapPaginatedOrArray(body);
            if (!unwrapped) {
              throw new HttpError(502, "Bunny.net DNS zones response is invalid.", {
                code: "bunny_net_invalid_response",
              });
            }
            const dnsZones = unwrapped.items.map((item) => {
              const summary = summarizeDnsZone(item);
              if (!summary) {
                throw new HttpError(502, "Bunny.net returned an invalid DNS zone entry.", {
                  code: "bunny_net_invalid_response",
                });
              }
              return summary;
            });
            return redactAndSanitize({
              currentPage: unwrapped.currentPage ?? input.page ?? 1,
              totalItems: unwrapped.totalItems ?? dnsZones.length,
              hasMoreItems: unwrapped.hasMoreItems,
              count: dnsZones.length,
              dnsZones,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "bunny_net_list_regions": {
          parseInput(listRegionsInputSchema, parameters);
          try {
            const { body } = await transport.send({
              path: "/region",
              method: "GET",
            });
            if (!Array.isArray(body)) {
              throw new HttpError(502, "Bunny.net regions response is not an array.", {
                code: "bunny_net_invalid_response",
              });
            }
            const regions = body.map((item) => {
              const summary = summarizeRegion(item);
              if (!summary) {
                throw new HttpError(502, "Bunny.net returned an invalid region entry.", {
                  code: "bunny_net_invalid_response",
                });
              }
              return summary;
            });
            return redactAndSanitize({
              count: regions.length,
              regions,
            });
          } catch (err) {
            return redactError(err);
          }
        }

        case "bunny_net_purge_pull_zone_cache": {
          const input = parseInput(purgePullZoneCacheInputSchema, parameters);
          return runWrite(async () => {
            const { body } = await transport.send({
              path: `/pullzone/${input.pullZoneId}/purgeCache`,
              method: "POST",
              jsonBody: input.cacheTag ? { CacheTag: input.cacheTag } : undefined,
            });
            if (body !== null && !asRecord(body)) {
              throw new HttpError(
                502,
                "Bunny.net purge returned an unexpected response; verify cache state before retrying.",
                { code: "bunny_net_outcome_unknown" },
              );
            }
            return redactAndSanitize({
              purged: true,
              pullZoneId: input.pullZoneId,
              cacheTag: input.cacheTag ?? null,
            });
          });
        }

        case "bunny_net_purge_url": {
          const input = parseInput(purgeUrlInputSchema, parameters);
          return runWrite(async () => {
            const { body } = await transport.send({
              path: "/purge",
              method: "POST",
              query: { url: input.url },
            });
            if (body !== null && !asRecord(body)) {
              throw new HttpError(
                502,
                "Bunny.net URL purge returned an unexpected response; verify cache state before retrying.",
                { code: "bunny_net_outcome_unknown" },
              );
            }
            return redactAndSanitize({
              purged: true,
              url: input.url,
            });
          });
        }

        default:
          throw new HttpError(404, `Unknown Bunny.net tool: ${name}`, {
            code: "bunny_net_unknown_tool",
          });
      }
    },
  };
}
