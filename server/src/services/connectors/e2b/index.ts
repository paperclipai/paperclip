import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { E2B_API_URL, SANDBOX_STATES } from "./catalog.js";

export {
  E2B_API_URL,
  E2B_METHOD,
  E2B_TOOLS,
  e2bRisk,
  isCurrentE2bCatalogEntry,
  isE2bConnection,
} from "./catalog.js";

export type E2bRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const SANDBOX_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const TEMPLATE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const STATE_SET = new Set<string>(SANDBOX_STATES);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "e2b_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "e2b_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requireSandboxId(value: unknown): string {
  if (typeof value !== "string" || !SANDBOX_ID_RE.test(value.trim())) {
    throw failure(422, "e2b_invalid_input", "sandboxId must be a valid E2B sandbox ID.");
  }
  return value.trim();
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw failure(422, "e2b_invalid_input", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "e2b_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function requireInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "e2b_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function optionalEnum(value: unknown, field: string, allowed: ReadonlySet<string>): string | undefined {
  const s = optionalNonEmptyString(value, field);
  if (s !== undefined && !allowed.has(s)) {
    throw failure(422, "e2b_invalid_input", `${field} must be one of: ${[...allowed].join(", ")}.`);
  }
  return s;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "e2b_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function optionalStringRecord(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "e2b_invalid_input", `${field} must be an object mapping strings to strings.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw failure(422, "e2b_invalid_input", `${field}.${k} must be a string.`);
    }
    out[k] = v;
  }
  return out;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "x-api-key" && v.trim()) return v.trim();
    if (lower === "authorization" && v.trim()) {
      return v.trim().replace(/^Bearer\s+/i, "").trim();
    }
  }
  return "";
}

function summarizeSandbox(raw: unknown) {
  const s = record(raw);
  return {
    sandboxId: typeof s.sandboxID === "string" ? s.sandboxID : null,
    templateId: typeof s.templateID === "string" ? s.templateID : null,
    alias: typeof s.alias === "string" ? s.alias : null,
    clientId: typeof s.clientID === "string" ? s.clientID : null,
    state: typeof s.state === "string" ? s.state : null,
    cpuCount: typeof s.cpuCount === "number" ? s.cpuCount : null,
    memoryMB: typeof s.memoryMB === "number" ? s.memoryMB : null,
    diskSizeMB: typeof s.diskSizeMB === "number" ? s.diskSizeMB : null,
    startedAt: typeof s.startedAt === "string" ? s.startedAt : null,
    endAt: typeof s.endAt === "string" ? s.endAt : null,
    metadata: s.metadata && typeof s.metadata === "object" && !Array.isArray(s.metadata) ? s.metadata : null,
  };
}

function summarizeTemplate(raw: unknown) {
  const t = record(raw);
  return {
    templateId: typeof t.templateID === "string" ? t.templateID : null,
    buildId: typeof t.buildID === "string" ? t.buildID : null,
    aliases: Array.isArray(t.aliases) ? t.aliases.filter((a): a is string => typeof a === "string") : [],
    cpuCount: typeof t.cpuCount === "number" ? t.cpuCount : null,
    memoryMB: typeof t.memoryMB === "number" ? t.memoryMB : null,
    diskSizeMB: typeof t.diskSizeMB === "number" ? t.diskSizeMB : null,
    public: typeof t.public === "boolean" ? t.public : null,
    createdAt: typeof t.createdAt === "string" ? t.createdAt : null,
    updatedAt: typeof t.updatedAt === "string" ? t.updatedAt : null,
  };
}

export function e2bClient(
  headers: Record<string, string>,
  request: E2bRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);

  // Swap Authorization -> X-API-Key on the wire while letting createGovernedRestTransport
  // handle secret redaction, deadlines, 4 MiB caps, and write uncertainty semantics.
  const e2bRequest: E2bRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing["X-API-Key"] = apiKey;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    request: e2bRequest,
    baseUrl: E2B_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "e2b_credential_missing",
        message: "E2B API key is missing. Reconnect E2B with a valid API key.",
      },
      invalidEndpoint: {
        code: "e2b_invalid_endpoint",
        message: "Unexpected E2B API endpoint.",
      },
      deadlineExceeded: {
        code: "e2b_deadline_exceeded",
        message: "The E2B request timed out.",
      },
      inputLimit: {
        code: "e2b_input_limit",
        message: "The E2B request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "e2b_output_limit",
        message: "E2B response exceeded 4 MiB. Pass a smaller limit.",
      },
      outcomeUnknown: {
        code: "e2b_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "E2B did not confirm the sandbox mutation. Call e2b_list_sandboxes or e2b_get_sandbox before retrying."
            : "E2B did not return a result.",
        serverErrorMessage:
          "E2B reported a server error during a write. Call e2b_list_sandboxes before retrying.",
        interruptedMessage:
          "E2B response was interrupted. Call e2b_list_sandboxes before retrying writes.",
        unparseableWriteMessage:
          "E2B returned an unreadable write response. Call e2b_list_sandboxes before retrying.",
      },
      invalidResponse: {
        code: "e2b_invalid_response",
        message: "E2B returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "e2b_unauthorized", "E2B rejected the API key. Verify your E2B API key.");
        }
        if (status === 404) return failure(404, "e2b_not_found", "E2B sandbox or template was not found.");
        if (status === 429) return failure(429, "e2b_rate_limited", "E2B rate limit exceeded.");
        if (status === 400) return failure(400, "e2b_bad_request", "E2B rejected the request parameters.");
        return failure(status >= 500 ? 502 : status, "e2b_http_error", `E2B returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/v2/sandboxes", method: "GET", query: { limit: 1 } });
    if (!Array.isArray(res.body)) {
      throw failure(502, "e2b_invalid_response", "Invalid E2B sandboxes probe response.");
    }
    return transport.sanitize({
      connected: true,
      runningSampleCount: res.body.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "e2b_list_sandboxes": {
        const args = assertPlainObject(parameters, ["state", "limit", "nextToken"]);
        const state = optionalEnum(args.state, "state", STATE_SET);
        const limit = optionalInt(args.limit, "limit", 1, 100) ?? 20;
        const nextToken = optionalNonEmptyString(args.nextToken, "nextToken");

        const res = await transport.send({
          path: "/v2/sandboxes",
          method: "GET",
          query: {
            state,
            limit,
            nextToken,
          },
        });
        if (!Array.isArray(res.body)) {
          throw failure(502, "e2b_invalid_response", "Invalid E2B sandboxes list.");
        }
        result = {
          count: res.body.length,
          nextToken: res.headers.get("x-next-token") || null,
          sandboxes: res.body.map(summarizeSandbox),
        };
        break;
      }

      case "e2b_get_sandbox": {
        const args = assertPlainObject(parameters, ["sandboxId"]);
        const sandboxId = requireSandboxId(args.sandboxId);
        const res = await transport.send({
          path: `/sandboxes/${encodeURIComponent(sandboxId)}`,
          method: "GET",
        });
        const s = record(res.body);
        if (typeof s.sandboxID !== "string") {
          throw failure(502, "e2b_invalid_response", "Invalid E2B sandbox detail payload.");
        }
        result = summarizeSandbox(s);
        break;
      }

      case "e2b_list_templates": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/templates", method: "GET" });
        if (!Array.isArray(res.body)) {
          throw failure(502, "e2b_invalid_response", "Invalid E2B templates list.");
        }
        result = {
          count: res.body.length,
          templates: res.body.map(summarizeTemplate),
        };
        break;
      }

      case "e2b_create_sandbox": {
        const args = assertPlainObject(parameters, [
          "templateId",
          "timeout",
          "metadata",
          "envVars",
          "allowInternetAccess",
        ]);
        const templateId = optionalNonEmptyString(args.templateId, "templateId") ?? "base";
        if (!TEMPLATE_ID_RE.test(templateId)) {
          throw failure(422, "e2b_invalid_input", "templateId contains invalid characters.");
        }
        const timeout = optionalInt(args.timeout, "timeout", 15, 3600) ?? 300;
        const metadata = optionalStringRecord(args.metadata, "metadata");
        const envVars = optionalStringRecord(args.envVars, "envVars");
        const allowInternetAccess = optionalBoolean(args.allowInternetAccess, "allowInternetAccess");

        const payload: Record<string, unknown> = { templateID: templateId, timeout };
        if (metadata) payload.metadata = metadata;
        if (envVars) payload.envVars = envVars;
        if (allowInternetAccess !== undefined) payload.allow_internet_access = allowInternetAccess;

        const res = await transport.send({
          path: "/sandboxes",
          method: "POST",
          jsonBody: payload,
        });
        const created = record(res.body);
        if (typeof created.sandboxID !== "string" || created.sandboxID.trim().length === 0) {
          throw failure(
            502,
            "e2b_outcome_unknown",
            "E2B returned an incomplete create_sandbox response without sandboxID. Call e2b_list_sandboxes before retrying.",
          );
        }
        result = {
          sandboxId: created.sandboxID,
          templateId: typeof created.templateID === "string" ? created.templateID : templateId,
          clientId: typeof created.clientID === "string" ? created.clientID : null,
          alias: typeof created.alias === "string" ? created.alias : null,
          envdVersion: typeof created.envdVersion === "string" ? created.envdVersion : null,
        };
        break;
      }

      case "e2b_set_sandbox_timeout": {
        const args = assertPlainObject(parameters, ["sandboxId", "timeout"]);
        const sandboxId = requireSandboxId(args.sandboxId);
        const timeout = requireInt(args.timeout, "timeout", 15, 3600);
        await transport.send({
          path: `/sandboxes/${encodeURIComponent(sandboxId)}/timeout`,
          method: "POST",
          jsonBody: { timeout },
        });
        result = { sandboxId, timeout, updated: true };
        break;
      }

      case "e2b_kill_sandbox": {
        const args = assertPlainObject(parameters, ["sandboxId"]);
        const sandboxId = requireSandboxId(args.sandboxId);
        await transport.send({
          path: `/sandboxes/${encodeURIComponent(sandboxId)}`,
          method: "DELETE",
        });
        result = { sandboxId, killed: true };
        break;
      }

      default:
        throw failure(404, "e2b_unknown_tool", `Unknown E2B tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
