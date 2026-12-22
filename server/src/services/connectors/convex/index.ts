import {
  CONVEX_HOST_SUFFIX,
  CONVEX_METHOD,
  CONVEX_TOOLS,
  convexOperations,
  convexRisk,
  isConvexConnection,
  isCurrentConvexCatalogEntry,
  parseConvexBaseUrl,
  resolveConvexBaseUrl,
} from "./catalog.js";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  type GovernedRestRequest,
} from "../rest-transport.js";

export {
  CONVEX_METHOD,
  CONVEX_TOOLS,
  convexRisk,
  isConvexConnection,
  isCurrentConvexCatalogEntry,
  parseConvexBaseUrl,
  resolveConvexBaseUrl,
};

const MAX_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string) {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(502, "convex_invalid_response", "Convex returned an unexpected response shape.");
  }
  return value as Record<string, unknown>;
}

function requireArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw failure(502, "convex_invalid_response", "Convex returned an unexpected list response shape.");
  }
  return value;
}

function extractDeployKey(headers: Record<string, string>): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const trimmed = value.trim();
      if (/^(?:convex|bearer)\s+/i.test(trimmed)) {
        const token = trimmed.replace(/^(?:convex|bearer)\s+/i, "").trim();
        return token.length > 0 ? token : null;
      }
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

export function convexClient(
  baseUrlInput: string,
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  options: { signal?: AbortSignal; deadlineAt?: number } = {},
) {
  const baseUrl = parseConvexBaseUrl(baseUrlInput);
  if (!baseUrl) {
    throw failure(400, "convex_invalid_endpoint", "Invalid Convex deployment URL. Expected https://<deployment>.convex.cloud.");
  }
  const deploymentHost = new URL(baseUrl).hostname;
  const deployKey = extractDeployKey(headers);
  if (!deployKey) {
    throw failure(401, "convex_credential_missing", "Reconnect Convex with a valid Deploy Key.");
  }

  const convexRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        if (k.toLowerCase() !== "authorization" && k.toLowerCase() !== "x-paperclip-wire-method") {
          outgoingHeaders[k] = v;
        }
      }
    }
    const rawHeaders = init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)
      ? init.headers as Record<string, string>
      : {};
    const wireMethod = rawHeaders["X-Paperclip-Wire-Method"] ?? init.method ?? "GET";
    outgoingHeaders.Authorization = `Convex ${deployKey}`;
    return request(url, { ...init, method: wireMethod, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${deployKey}` },
    request: convexRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal: options.signal,
    deadlineAt: options.deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: { code: "convex_credential_missing", message: "Reconnect Convex with a valid Deploy Key." },
      invalidEndpoint: { code: "convex_invalid_endpoint", message: "Unexpected Convex deployment endpoint." },
      deadlineExceeded: { code: "convex_deadline_exceeded", message: "The Convex request timed out." },
      inputLimit: { code: "convex_input_limit", message: "The Convex request exceeds 4 MiB." },
      outputLimit: { code: "convex_output_limit", message: "Convex's response exceeded 4 MiB. Narrow your query or arguments." },
      outcomeUnknown: {
        code: "convex_outcome_unknown",
        transportMessage: (isWrite) => isWrite
          ? "Convex did not return a result. Inspect deployment state before retrying."
          : "The Convex request timed out or failed before returning a result.",
        serverErrorMessage: "Convex reported an error after this write. Inspect deployment state before retrying.",
        interruptedMessage: "Convex's response was interrupted.",
        unparseableWriteMessage: "Convex returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "convex_invalid_response", message: "Convex returned an invalid JSON response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "convex_request_failed",
          status === 401 || status === 403
            ? "Convex denied access. Check your Deploy Key and deployment permissions, then reconnect."
            : status === 429
              ? "Convex rate limited this request. Wait before retrying."
              : "Convex could not complete this operation. Check the function path and arguments, then retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function runFunction(
    endpoint: "/api/query" | "/api/mutation" | "/api/action",
    path: string,
    args: Record<string, unknown>,
    readOnly: boolean,
  ): Promise<unknown> {
    const response = await transport.send({
      path: endpoint,
      method: readOnly ? "GET" : "POST",
      headers: { "X-Paperclip-Wire-Method": "POST" },
      jsonBody: { path, args, format: "json" },
    });
    const envelope = requireRecord(response.body);
    if (envelope.status === "error") {
      throw failure(422, "convex_function_error", "Convex function execution failed. Check the function path and arguments.");
    }
    if (envelope.status !== "success") {
      throw failure(502, "convex_invalid_response", "Convex returned an unexpected function response status.");
    }
    return envelope.value;
  }

  async function probe() {
    let value: unknown;
    try {
      value = await runFunction("/api/query", "_system/frontend/deploymentState:deploymentState", {}, true);
    } catch (error) {
      // Convex answers 404 with an empty body when no deployment has this
      // name. The probe calls a built-in function, so the name is the
      // customer's to fix: report it as a setup failure (422), the same as
      // a refused Deploy Key, rather than as a Paperclip fault (502).
      if (error instanceof HttpError && error.status === 404) {
        throw new HttpError(
          404,
          `Convex has no deployment named "${deploymentHost.slice(0, -CONVEX_HOST_SUFFIX.length)}". Check the deployment name, then reconnect.`,
          { code: "convex_deployment_not_found", upstreamCredentialRejected: true },
        );
      }
      throw error;
    }
    const state = requireRecord(value);
    return sanitize({ deployment: deploymentHost, state: state.state ?? "unknown" });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = convexOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "convex_tool_not_found", "Convex action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "convex_arguments_invalid", "Invalid Convex action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "convex_get_deployment_state": {
        const value = requireRecord(await runFunction("/api/query", "_system/frontend/deploymentState:deploymentState", {}, true));
        result = { deployment: deploymentHost, state: value.state ?? "unknown" };
        break;
      }
      case "convex_list_tables": {
        const mapping = requireRecord(await runFunction("/api/query", "_system/frontend/getTableMapping", {}, true));
        result = {
          tables: Object.entries(mapping).map(([id, tableName]) => ({ id, name: String(tableName) })),
        };
        break;
      }
      case "convex_get_shapes": {
        const response = await transport.send({
          path: "/api/shapes2",
          method: "GET",
          headers: { "X-Paperclip-Wire-Method": "GET" },
        });
        result = { shapes: requireRecord(response.body) };
        break;
      }
      case "convex_list_functions": {
        const spec = requireArray(await runFunction("/api/query", "_system/cli/modules:apiSpec", {}, true));
        result = { functions: spec };
        break;
      }
      case "convex_list_env_vars": {
        const entries = requireArray(await runFunction("/api/query", "_system/frontend/listEnvironmentVariables", {}, true));
        result = {
          variables: entries.map((entry) => ({ name: String(record(entry).name ?? "") })).filter((item) => item.name.length > 0),
        };
        break;
      }
      case "convex_run_query": {
        const value = await runFunction("/api/query", String(args.path), record(args.args), true);
        result = { value };
        break;
      }
      case "convex_run_mutation": {
        const value = await runFunction("/api/mutation", String(args.path), record(args.args), false);
        result = { value };
        break;
      }
      case "convex_run_action": {
        const value = await runFunction("/api/action", String(args.path), record(args.args), false);
        result = { value };
        break;
      }
      case "convex_update_env_vars": {
        await transport.send({
          path: "/api/v1/update_environment_variables",
          method: "POST",
          headers: { "X-Paperclip-Wire-Method": "POST" },
          jsonBody: { changes: args.changes },
        });
        result = {
          updated: (args.changes as Array<{ name: string; value: string | null }>).map((c) => ({
            name: c.name,
            action: c.value === null ? "deleted" : "set",
          })),
        };
        break;
      }
      default:
        throw failure(404, "convex_tool_not_found", "Convex action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
