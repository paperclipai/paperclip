import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  NGROK_API_URL,
  NGROK_METHOD,
  NGROK_OPERATION_MAP,
  NGROK_TOOLS,
  isCurrentNgrokCatalogEntry,
  ngrokRisk,
} from "./catalog.js";

export { NGROK_API_URL, NGROK_METHOD, NGROK_TOOLS, isCurrentNgrokCatalogEntry, ngrokRisk };
export type NgrokRequest = GovernedRestRequest;

const NGROK_API_VERSION = "2";
const MAX_BYTES = 4 * 1024 * 1024;

type RecordObject = Record<string, unknown>;

function asRecord(value: unknown): RecordObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordObject) : {};
}

function requireArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `ngrok returned an invalid response: expected '${field}' array.`, {
      code: "ngrok_invalid_response",
      field,
    });
  }
  return value;
}

function extractApiKey(headers: Record<string, string>): string {
  const authKey = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
  const raw = (authKey ? headers[authKey] : "").trim();
  const token = raw.replace(/^Bearer\s+/i, "").trim();
  if (!token || token.length < 8 || /\s/.test(token)) {
    throw new HttpError(401, "ngrok API key is missing or malformed. Provide a valid ngrok API key.", {
      code: "ngrok_invalid_api_key",
    });
  }
  return token;
}

function redactSecret(value: unknown, secret: string): unknown {
  if (!secret) return value;
  const scrub = (text: string) => text.split(secret).join("[REDACTED]");
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map((item) => redactSecret(item, secret));
  if (value && typeof value === "object") {
    const out: RecordObject = {};
    for (const [k, v] of Object.entries(value as RecordObject)) {
      out[scrub(k)] = redactSecret(v, secret);
    }
    return out;
  }
  return value;
}

export function isNgrokConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = asRecord(connection.config);
  const slug = String(cfg.sourceTemplateKey ?? cfg.appSlug ?? cfg.galleryKey ?? "").toLowerCase();
  if (slug !== "ngrok") return false;
  const methodKey =
    typeof cfg.connectionMethodKey === "string"
      ? cfg.connectionMethodKey
      : typeof cfg.methodKey === "string"
        ? cfg.methodKey
        : undefined;
  if (methodKey && methodKey !== NGROK_METHOD) return false;
  const rawUrl = cfg.serverUrl ?? cfg.url;
  if (typeof rawUrl === "string" && rawUrl.trim().length > 0) {
    const normalized = rawUrl.trim().replace(/\/+$/, "").toLowerCase();
    if (normalized !== NGROK_API_URL) return false;
  }
  return true;
}

function queryParams(args: { limit?: number; beforeId?: string }): Record<string, string | number | undefined> {
  return {
    limit: args.limit ?? 25,
    before_id: args.beforeId,
  };
}

export function ngrokClient(
  headers: Record<string, string>,
  request: NgrokRequest,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  const transport = createGovernedRestTransport({
    baseUrl: NGROK_API_URL,
    maxBytes: MAX_BYTES,
    headers: { Authorization: `Bearer ${apiKey}` },
    defaultHeaders: {
      "ngrok-version": NGROK_API_VERSION,
      Accept: "application/json",
    },
    request,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "ngrok_invalid_api_key",
        message: "ngrok API key is missing or malformed.",
      },
      invalidEndpoint: {
        code: "ngrok_invalid_endpoint",
        message: "ngrok API endpoint URL is invalid.",
      },
      deadlineExceeded: {
        code: "ngrok_deadline_exceeded",
        message: "ngrok API request timed out.",
      },
      inputLimit: {
        code: "ngrok_input_limit",
        message: "ngrok API request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "ngrok_output_limit",
        message: "ngrok API response exceeded 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "ngrok_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "ngrok write request failed before receiving a response; re-list resources before retrying."
            : "ngrok read request failed due to a network or transport error.",
        serverErrorMessage: "ngrok returned a server error.",
        interruptedMessage: "ngrok response stream was interrupted.",
        unparseableWriteMessage: "ngrok returned an unparseable response to a write request.",
      },
      invalidResponse: {
        code: "ngrok_invalid_response",
        message: "ngrok returned an invalid JSON response.",
      },
      httpError: (status) =>
        new HttpError(status, `ngrok API returned HTTP ${status}.`, { code: "ngrok_http_error", status }),
    },
  });

  async function call<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    opts?: { query?: Record<string, string | number | undefined>; body?: unknown },
  ): Promise<T> {
    try {
      const res = await transport.send({
        method,
        path,
        query: opts?.query,
        jsonBody: opts?.body,
      });
      return redactSecret(res.body, apiKey) as T;
    } catch (err) {
      if (err instanceof HttpError) {
        const safeMessage = err.message.split(apiKey).join("[REDACTED]");
        throw new HttpError(err.status, safeMessage, redactSecret(err.details, apiKey) as RecordObject | undefined);
      }
      throw err;
    }
  }

  return {
    async probe() {
      const data = await call<RecordObject>("GET", "/api_keys", { query: { limit: 1 } });
      const keys = requireArray(data.keys, "keys");
      const first = keys.length > 0 ? asRecord(keys[0]) : null;
      return {
        ok: true,
        apiVersion: NGROK_API_VERSION,
        ownerId: first?.owner_id ?? null,
        apiKeyCountSample: keys.length,
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = NGROK_OPERATION_MAP.get(name);
      if (!op) {
        throw new HttpError(404, `Unknown ngrok tool '${name}'.`, { code: "tool_not_found", toolName: name });
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw new HttpError(422, `Invalid parameters for '${name}': ${parsed.error.issues[0]?.message ?? "validation failed"}`, {
          code: "invalid_parameters",
          issues: parsed.error.issues,
        });
      }
      const args = parsed.data as RecordObject;

      switch (name) {
        case "ngrok_list_reserved_domains": {
          const data = await call<RecordObject>("GET", "/reserved_domains", {
            query: queryParams(args as { limit?: number; beforeId?: string }),
          });
          const items = requireArray(data.reserved_domains, "reserved_domains");
          return {
            reservedDomains: items.map((d) => {
              const r = asRecord(d);
              return {
                id: r.id,
                domain: r.domain,
                region: r.region,
                description: r.description,
                metadata: r.metadata,
                createdAt: r.created_at,
                cnameTarget: r.cname_target,
              };
            }),
            nextPageUri: data.next_page_uri ?? null,
          };
        }
        case "ngrok_get_reserved_domain": {
          const id = encodeURIComponent(String(args.id));
          return await call<RecordObject>("GET", `/reserved_domains/${id}`);
        }
        case "ngrok_list_endpoints": {
          const data = await call<RecordObject>("GET", "/endpoints", {
            query: queryParams(args as { limit?: number; beforeId?: string }),
          });
          const items = requireArray(data.endpoints, "endpoints");
          return {
            endpoints: items.map((e) => {
              const r = asRecord(e);
              return {
                id: r.id,
                publicUrl: r.public_url,
                proto: r.proto,
                hostport: r.hostport,
                type: r.type,
                region: r.region,
                createdAt: r.created_at,
              };
            }),
            nextPageUri: data.next_page_uri ?? null,
          };
        }
        case "ngrok_get_endpoint": {
          const id = encodeURIComponent(String(args.id));
          return await call<RecordObject>("GET", `/endpoints/${id}`);
        }
        case "ngrok_list_tunnels": {
          const data = await call<RecordObject>("GET", "/tunnels", {
            query: queryParams(args as { limit?: number; beforeId?: string }),
          });
          const items = requireArray(data.tunnels, "tunnels");
          return {
            tunnels: items.map((t) => {
              const r = asRecord(t);
              return {
                id: r.id,
                publicUrl: r.public_url,
                proto: r.proto,
                region: r.region,
                startedAt: r.started_at,
                forwardsTo: r.forwards_to,
              };
            }),
            nextPageUri: data.next_page_uri ?? null,
          };
        }
        case "ngrok_list_tunnel_sessions": {
          const data = await call<RecordObject>("GET", "/tunnel_sessions", {
            query: queryParams(args as { limit?: number; beforeId?: string }),
          });
          const items = requireArray(data.tunnel_sessions, "tunnel_sessions");
          return {
            tunnelSessions: items.map((s) => {
              const r = asRecord(s);
              return {
                id: r.id,
                agentVersion: r.agent_version,
                ip: r.ip,
                os: r.os,
                region: r.region,
                startedAt: r.started_at,
              };
            }),
            nextPageUri: data.next_page_uri ?? null,
          };
        }
        case "ngrok_list_ip_policies": {
          const data = await call<RecordObject>("GET", "/ip_policies", {
            query: queryParams(args as { limit?: number; beforeId?: string }),
          });
          const items = requireArray(data.ip_policies, "ip_policies");
          return {
            ipPolicies: items.map((p) => {
              const r = asRecord(p);
              return {
                id: r.id,
                description: r.description,
                metadata: r.metadata,
                createdAt: r.created_at,
              };
            }),
            nextPageUri: data.next_page_uri ?? null,
          };
        }
        case "ngrok_create_ip_policy": {
          const created = asRecord(await call<RecordObject>("POST", "/ip_policies", {
            body: {
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
            },
          }));
          if (typeof created.id !== "string" || created.id.trim().length === 0) {
            throw new HttpError(504, "ngrok create IP policy returned no record ID; outcome is unknown.", {
              code: "ngrok_outcome_unknown",
            });
          }
          return created;
        }
        case "ngrok_update_ip_policy": {
          const id = encodeURIComponent(String(args.id));
          return await call<RecordObject>("PATCH", `/ip_policies/${id}`, {
            body: {
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
            },
          });
        }
        case "ngrok_create_ip_policy_rule": {
          const created = asRecord(await call<RecordObject>("POST", "/ip_policy_rules", {
            body: {
              ip_policy_id: args.ipPolicyId,
              cidr: args.cidr,
              action: args.action,
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
            },
          }));
          if (typeof created.id !== "string" || created.id.trim().length === 0) {
            throw new HttpError(504, "ngrok create IP policy rule returned no record ID; outcome is unknown.", {
              code: "ngrok_outcome_unknown",
            });
          }
          return created;
        }
        case "ngrok_update_reserved_domain": {
          const id = encodeURIComponent(String(args.id));
          return await call<RecordObject>("PATCH", `/reserved_domains/${id}`, {
            body: {
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
            },
          });
        }
        default:
          throw new HttpError(404, `Unknown ngrok tool '${name}'.`, { code: "tool_not_found", toolName: name });
      }
    },
  };
}
