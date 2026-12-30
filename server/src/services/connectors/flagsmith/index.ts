import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { FLAGSMITH_API_URL } from "./catalog.js";

export {
  FLAGSMITH_API_URL,
  FLAGSMITH_METHOD,
  FLAGSMITH_TOOLS,
  FLAGSMITH_CATALOG_TOOLS,
  flagsmithRisk,
  isFlagsmithConnection,
  isCurrentFlagsmithCatalogEntry,
} from "./catalog.js";

export type FlagsmithRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const ENV_KEY_RE = /^[A-Za-z0-9._-]{4,128}$/;
const FEATURE_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "flagsmith_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "flagsmith_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw failure(422, "flagsmith_invalid_input", `${field} must be a positive integer.`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "flagsmith_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function optionalNonEmptyString(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLen) {
    throw failure(422, "flagsmith_invalid_input", `${field} must be a non-empty string (max ${maxLen} chars).`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLen) {
    throw failure(422, "flagsmith_invalid_input", `${field} must be a string (max ${maxLen} chars).`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "flagsmith_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function requireEnvKey(value: unknown): string {
  if (typeof value !== "string" || !ENV_KEY_RE.test(value.trim()) || value.trim() === "." || value.trim() === "..") {
    throw failure(422, "flagsmith_invalid_input", "environmentKey must be a valid Flagsmith environment key.");
  }
  return value.trim();
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" && v.trim()) {
      return v.trim().replace(/^(?:Bearer|Api-Key)\s+/i, "").trim();
    }
    if (lower === "x-api-key" && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

function summarizeOrg(raw: unknown) {
  const o = record(raw);
  const sub = record(o.subscription);
  return {
    id: typeof o.id === "number" ? o.id : null,
    uuid: typeof o.uuid === "string" ? o.uuid : null,
    name: typeof o.name === "string" ? o.name : null,
    role: typeof o.role === "string" ? o.role : null,
    plan: typeof sub.plan === "string" ? sub.plan : null,
    maxApiCalls: typeof sub.max_api_calls === "number" ? sub.max_api_calls : null,
    createdDate: typeof o.created_date === "string" ? o.created_date : null,
  };
}

function summarizeProject(raw: unknown) {
  const p = record(raw);
  return {
    id: typeof p.id === "number" ? p.id : null,
    uuid: typeof p.uuid === "string" ? p.uuid : null,
    name: typeof p.name === "string" ? p.name : null,
    organisationId: typeof p.organisation === "number" ? p.organisation : null,
    hideDisabledFlags: typeof p.hide_disabled_flags === "boolean" ? p.hide_disabled_flags : null,
    staleFlagsLimitDays: typeof p.stale_flags_limit_days === "number" ? p.stale_flags_limit_days : null,
  };
}

function summarizeEnvironment(raw: unknown) {
  const e = record(raw);
  return {
    id: typeof e.id === "number" ? e.id : null,
    uuid: typeof e.uuid === "string" ? e.uuid : null,
    name: typeof e.name === "string" ? e.name : null,
    environmentKey: typeof e.api_key === "string" ? e.api_key : null,
    projectId: typeof e.project === "number" ? e.project : null,
    description: typeof e.description === "string" ? e.description : null,
  };
}

function summarizeFeature(raw: unknown) {
  const f = record(raw);
  return {
    id: typeof f.id === "number" ? f.id : null,
    name: typeof f.name === "string" ? f.name : null,
    type: typeof f.type === "string" ? f.type : null,
    defaultEnabled: typeof f.default_enabled === "boolean" ? f.default_enabled : null,
    initialValue: f.initial_value ?? null,
    description: typeof f.description === "string" ? f.description : null,
    isArchived: typeof f.is_archived === "boolean" ? f.is_archived : null,
    createdDate: typeof f.created_date === "string" ? f.created_date : null,
  };
}

function summarizeFeatureState(raw: unknown) {
  const fs = record(raw);
  return {
    id: typeof fs.id === "number" ? fs.id : null,
    uuid: typeof fs.uuid === "string" ? fs.uuid : null,
    featureId: typeof fs.feature === "number" ? fs.feature : null,
    environmentId: typeof fs.environment === "number" ? fs.environment : null,
    enabled: typeof fs.enabled === "boolean" ? fs.enabled : null,
    featureStateValue: fs.feature_state_value ?? null,
    version: typeof fs.version === "number" ? fs.version : null,
    updatedAt: typeof fs.updated_at === "string" ? fs.updated_at : null,
  };
}

function summarizeSegment(raw: unknown) {
  const s = record(raw);
  return {
    id: typeof s.id === "number" ? s.id : null,
    uuid: typeof s.uuid === "string" ? s.uuid : null,
    name: typeof s.name === "string" ? s.name : null,
    description: typeof s.description === "string" ? s.description : null,
    projectId: typeof s.project === "number" ? s.project : null,
  };
}

export function flagsmithClient(
  headers: Record<string, string>,
  request: FlagsmithRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);

  const flagsmithRequest: FlagsmithRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing.Authorization = `Api-Key ${apiKey}`;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    request: flagsmithRequest,
    baseUrl: FLAGSMITH_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "flagsmith_credential_missing",
        message: "Flagsmith Organisation Admin API key is missing. Reconnect Flagsmith with a valid API key.",
      },
      invalidEndpoint: {
        code: "flagsmith_invalid_endpoint",
        message: "Unexpected Flagsmith API endpoint.",
      },
      deadlineExceeded: {
        code: "flagsmith_deadline_exceeded",
        message: "The Flagsmith request timed out.",
      },
      inputLimit: {
        code: "flagsmith_input_limit",
        message: "The Flagsmith request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "flagsmith_output_limit",
        message: "Flagsmith response exceeded 4 MiB. Pass a smaller pageSize.",
      },
      outcomeUnknown: {
        code: "flagsmith_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Flagsmith did not confirm the flag write. Call flagsmith_list_features or flagsmith_list_feature_states before retrying."
            : "Flagsmith did not return a result.",
        serverErrorMessage: "Flagsmith reported a server error during a write. Inspect existing flags before retrying.",
        interruptedMessage: "Flagsmith response was interrupted. Inspect existing flags before retrying writes.",
        unparseableWriteMessage: "Flagsmith returned an unreadable write response. Inspect existing flags before retrying.",
      },
      invalidResponse: {
        code: "flagsmith_invalid_response",
        message: "Flagsmith returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "flagsmith_unauthorized", "Flagsmith rejected the Organisation Admin API key.");
        }
        if (status === 404) return failure(404, "flagsmith_not_found", "Flagsmith project, environment, or feature was not found.");
        if (status === 429) return failure(429, "flagsmith_rate_limited", "Flagsmith rate limit exceeded.");
        if (status === 400 || status === 422) {
          return failure(status, "flagsmith_bad_request", "Flagsmith rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "flagsmith_http_error", `Flagsmith returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/organisations/", method: "GET" });
    const results = record(res.body).results;
    if (!Array.isArray(results)) {
      throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith organisations probe response.");
    }
    return transport.sanitize({
      connected: true,
      organisationCount: results.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "flagsmith_list_organisations": {
        const args = assertPlainObject(parameters, ["page", "pageSize"]);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/organisations/",
          method: "GET",
          query: { page, page_size: pageSize },
        });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith organisations list.");
        }
        result = {
          page,
          pageSize,
          hasNext: typeof body.next === "string" && body.next.length > 0,
          count: typeof body.count === "number" ? body.count : body.results.length,
          organisations: body.results.map(summarizeOrg),
        };
        break;
      }

      case "flagsmith_list_projects": {
        const args = assertPlainObject(parameters, ["organisationId"]);
        const organisationId = args.organisationId !== undefined ? requirePositiveInt(args.organisationId, "organisationId") : undefined;
        const res = await transport.send({
          path: "/projects/",
          method: "GET",
          query: { organisation: organisationId },
        });
        if (!Array.isArray(res.body)) {
          throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith projects list.");
        }
        result = {
          count: res.body.length,
          projects: res.body.map(summarizeProject),
        };
        break;
      }

      case "flagsmith_list_environments": {
        const args = assertPlainObject(parameters, ["projectId", "page", "pageSize"]);
        const projectId = requirePositiveInt(args.projectId, "projectId");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/environments/",
          method: "GET",
          query: { project: projectId, page, page_size: pageSize },
        });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith environments list.");
        }
        result = {
          page,
          pageSize,
          hasNext: typeof body.next === "string" && body.next.length > 0,
          count: typeof body.count === "number" ? body.count : body.results.length,
          environments: body.results.map(summarizeEnvironment),
        };
        break;
      }

      case "flagsmith_list_features": {
        const args = assertPlainObject(parameters, ["projectId", "search", "page", "pageSize"]);
        const projectId = requirePositiveInt(args.projectId, "projectId");
        const search = optionalNonEmptyString(args.search, "search", 128);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 100) ?? 25;
        const res = await transport.send({
          path: `/projects/${projectId}/features/`,
          method: "GET",
          query: { search, page, page_size: pageSize },
        });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith features list.");
        }
        result = {
          page,
          pageSize,
          count: typeof body.count === "number" ? body.count : body.results.length,
          features: body.results.map(summarizeFeature),
        };
        break;
      }

      case "flagsmith_list_feature_states": {
        const args = assertPlainObject(parameters, ["environmentKey", "featureId", "page", "pageSize"]);
        const environmentKey = requireEnvKey(args.environmentKey);
        const featureId = args.featureId !== undefined ? requirePositiveInt(args.featureId, "featureId") : undefined;
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 100) ?? 25;
        const res = await transport.send({
          path: `/environments/${encodeURIComponent(environmentKey)}/featurestates/`,
          method: "GET",
          query: { feature: featureId, page, page_size: pageSize },
        });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith feature states list.");
        }
        result = {
          page,
          pageSize,
          count: typeof body.count === "number" ? body.count : body.results.length,
          featureStates: body.results.map(summarizeFeatureState),
        };
        break;
      }

      case "flagsmith_list_segments": {
        const args = assertPlainObject(parameters, ["projectId", "page", "pageSize"]);
        const projectId = requirePositiveInt(args.projectId, "projectId");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 100) ?? 25;
        const res = await transport.send({
          path: `/projects/${projectId}/segments/`,
          method: "GET",
          query: { page, page_size: pageSize },
        });
        const body = record(res.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "flagsmith_invalid_response", "Invalid Flagsmith segments list.");
        }
        result = {
          page,
          pageSize,
          count: typeof body.count === "number" ? body.count : body.results.length,
          segments: body.results.map(summarizeSegment),
        };
        break;
      }

      case "flagsmith_create_feature": {
        const args = assertPlainObject(parameters, ["projectId", "name", "description", "defaultEnabled", "initialValue", "type"]);
        const projectId = requirePositiveInt(args.projectId, "projectId");
        if (typeof args.name !== "string" || !FEATURE_NAME_RE.test(args.name.trim())) {
          throw failure(422, "flagsmith_invalid_input", "name must contain only letters, digits, underscores, dots, or hyphens.");
        }
        const featureName = args.name.trim();
        const description = optionalString(args.description, "description", 512);
        const defaultEnabled = optionalBoolean(args.defaultEnabled, "defaultEnabled");
        const initialValue = optionalString(args.initialValue, "initialValue", 2000);
        const flagType = args.type !== undefined ? optionalNonEmptyString(args.type, "type", 32) : undefined;
        if (flagType !== undefined && flagType !== "STANDARD" && flagType !== "MULTIVARIATE") {
          throw failure(422, "flagsmith_invalid_input", "type must be STANDARD or MULTIVARIATE.");
        }

        const body: Record<string, unknown> = { name: featureName };
        if (description !== undefined) body.description = description;
        if (defaultEnabled !== undefined) body.default_enabled = defaultEnabled;
        if (initialValue !== undefined) body.initial_value = initialValue;
        if (flagType !== undefined) body.type = flagType;

        const res = await transport.send({
          path: `/projects/${projectId}/features/`,
          method: "POST",
          jsonBody: body,
        });
        const created = record(res.body);
        if (typeof created.id !== "number") {
          throw failure(
            502,
            "flagsmith_outcome_unknown",
            "Flagsmith returned an incomplete create_feature response without id. Call flagsmith_list_features before retrying.",
          );
        }
        result = summarizeFeature(created);
        break;
      }

      case "flagsmith_update_feature_state": {
        const args = assertPlainObject(parameters, ["environmentKey", "featureStateId", "enabled", "featureStateValue"]);
        const environmentKey = requireEnvKey(args.environmentKey);
        const featureStateId = requirePositiveInt(args.featureStateId, "featureStateId");
        const enabled = optionalBoolean(args.enabled, "enabled");
        let featureStateValue: string | null | undefined;
        if (args.featureStateValue !== undefined) {
          if (args.featureStateValue === null) {
            featureStateValue = null;
          } else if (typeof args.featureStateValue === "string" && args.featureStateValue.length <= 2000) {
            featureStateValue = args.featureStateValue;
          } else {
            throw failure(422, "flagsmith_invalid_input", "featureStateValue must be a string (max 2000 chars) or null.");
          }
        }
        if (enabled === undefined && featureStateValue === undefined) {
          throw failure(422, "flagsmith_invalid_input", "Provide at least one of enabled or featureStateValue.");
        }

        const body: Record<string, unknown> = {};
        if (enabled !== undefined) body.enabled = enabled;
        if (featureStateValue !== undefined) body.feature_state_value = featureStateValue;

        const res = await transport.send({
          path: `/environments/${encodeURIComponent(environmentKey)}/featurestates/${featureStateId}/`,
          method: "PATCH",
          jsonBody: body,
        });
        const updated = record(res.body);
        if (typeof updated.id !== "number") {
          throw failure(
            502,
            "flagsmith_outcome_unknown",
            "Flagsmith returned an incomplete update_feature_state response without id. Call flagsmith_list_feature_states before retrying.",
          );
        }
        result = summarizeFeatureState(updated);
        break;
      }

      default:
        throw failure(404, "flagsmith_unknown_tool", `Unknown Flagsmith tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
