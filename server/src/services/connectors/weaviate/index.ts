import crypto from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { weaviateOperations } from "./catalog.js";

export {
  WEAVIATE_API_URL,
  WEAVIATE_METHOD,
  WEAVIATE_TOOLS,
  isCurrentWeaviateCatalogEntry,
  isWeaviateConnection,
  weaviateRisk,
} from "./catalog.js";

export type WeaviateRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WRITE_TRACK_HEADER = "X-Paperclip-Weaviate-Write";
const WEAVIATE_CLOUD_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.weaviate\.(?:cloud|network)$/i;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function resolveWeaviateClusterBaseUrl(rawClusterHost: unknown): string {
  if (typeof rawClusterHost !== "string" || !rawClusterHost.trim()) {
    throw failure(422, "weaviate_cluster_invalid", "Configure your Weaviate Cloud cluster host (ending in .weaviate.cloud).");
  }
  const trimmed = rawClusterHost.trim();
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw failure(422, "weaviate_cluster_invalid", "Weaviate Cloud cluster host must be a valid *.weaviate.cloud hostname.");
  }
  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port !== ""
    || (parsed.pathname !== "/" && parsed.pathname !== "")
    || parsed.search !== ""
    || parsed.hash !== ""
    || !WEAVIATE_CLOUD_HOST_RE.test(parsed.hostname)
  ) {
    throw failure(422, "weaviate_cluster_invalid", "Weaviate Cloud cluster host must be an HTTPS *.weaviate.cloud or *.weaviate.network host with no path or port.");
  }
  return `https://${parsed.hostname.toLowerCase()}/v1`;
}

function redactToken(value: unknown, token: string): unknown {
  if (!token) return value;
  if (typeof value === "string") return value.split(token).join("[REDACTED]");
  if (Array.isArray(value)) return value.map((item) => redactToken(item, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactToken(v, token)]),
    );
  }
  return value;
}

function requireRecordList(items: unknown[], key: string, message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    const obj = record(item);
    if (!obj || typeof obj[key] !== "string" || !obj[key]) {
      throw failure(502, "weaviate_invalid_response", message);
    }
    out.push(obj);
  }
  return out;
}

function summarizeCollection(row: Record<string, unknown>): Record<string, unknown> {
  const props = Array.isArray(row.properties)
    ? row.properties.map((entry) => {
      const p = record(entry) ?? {};
      return {
        name: typeof p.name === "string" ? p.name : null,
        dataType: Array.isArray(p.dataType) ? p.dataType : [],
        description: typeof p.description === "string" ? p.description : undefined,
      };
    })
    : [];
  return {
    className: typeof row.class === "string" ? row.class : null,
    description: typeof row.description === "string" ? row.description : undefined,
    properties: props,
  };
}

function summarizeObject(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: typeof row.id === "string" ? row.id : null,
    className: typeof row.class === "string" ? row.class : null,
    properties: record(row.properties) ?? {},
    creationTimeUnix: typeof row.creationTimeUnix === "number" ? row.creationTimeUnix : null,
    lastUpdateTimeUnix: typeof row.lastUpdateTimeUnix === "number" ? row.lastUpdateTimeUnix : null,
  };
}

function summarizeMeta(data: Record<string, unknown>): Record<string, unknown> {
  const license = record(data.license);
  const modules = record(data.modules);
  return {
    version: typeof data.version === "string" ? data.version : null,
    edition: typeof license?.edition === "string" ? license.edition : null,
    licenseStatus: typeof license?.status === "string" ? license.status : null,
    moduleNames: modules ? Object.keys(modules).sort() : [],
  };
}

export function weaviateClient(
  headers: Record<string, string>,
  request: WeaviateRequest,
  rawClusterHost: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const baseUrl = resolveWeaviateClusterBaseUrl(rawClusterHost);
  const { token } = extractBearerAuthorization(headers, {
    code: "weaviate_credential_missing",
    message: "Reconnect Weaviate Cloud to restore its API key.",
  });

  const dispatchedWrites = new Set<string>();

  const wireRequest: WeaviateRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const writeId = nextHeaders.get(WRITE_TRACK_HEADER);
    if (writeId) {
      nextHeaders.delete(WRITE_TRACK_HEADER);
      dispatchedWrites.add(writeId);
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "weaviate_credential_missing",
        message: "Reconnect Weaviate Cloud to restore its API key.",
      },
      invalidEndpoint: {
        code: "weaviate_invalid_endpoint",
        message: "Unexpected Weaviate Cloud endpoint.",
      },
      deadlineExceeded: {
        code: "weaviate_deadline_exceeded",
        message: "The Weaviate Cloud request timed out.",
      },
      inputLimit: {
        code: "weaviate_input_limit",
        message: "The Weaviate Cloud request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "weaviate_output_limit",
        message: "Weaviate Cloud returned more than 4 MiB.",
      },
      outcomeUnknown: {
        code: "weaviate_outcome_unknown",
        transportMessage: () => "Weaviate Cloud did not return a result. Inspect cluster state before retrying.",
        serverErrorMessage: "Weaviate Cloud reported an error after this write. Inspect cluster state before retrying.",
        interruptedMessage: "Weaviate Cloud's response was interrupted.",
        unparseableWriteMessage: "Weaviate Cloud returned an unreadable response after the write was submitted.",
      },
      invalidResponse: {
        code: "weaviate_invalid_response",
        message: "Weaviate Cloud returned an unexpected response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        if (status === 401 || status === 403) {
          return failure(status, "weaviate_unauthorized", "Weaviate Cloud rejected the API key. Check your key permissions and reconnect.");
        }
        if (status === 404) {
          return failure(404, "weaviate_not_found", "Requested Weaviate collection or object was not found.");
        }
        if (status === 429) {
          return failure(429, "weaviate_rate_limited", "Weaviate Cloud rate limit exceeded. Wait before retrying.");
        }
        return failure(status, "weaviate_request_failed", "Weaviate Cloud could not complete this operation. Check the arguments and retry.");
      },
    },
  });

  function sanitizeAll<T>(value: T): T {
    return transport.sanitize(redactToken(value, token)) as T;
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await transport.send({ path, method: "GET" });
    return response.body;
  }

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<unknown> {
    const writeId = crypto.randomUUID();
    try {
      const response = await transport.send({
        path,
        method: "POST",
        headers: { [WRITE_TRACK_HEADER]: writeId },
        jsonBody,
      });
      return response.body;
    } catch (error) {
      if (error instanceof HttpError && error.status === 504 && dispatchedWrites.has(writeId)) {
        throw failure(
          504,
          "weaviate_outcome_unknown",
          "Weaviate Cloud timed out after the write was sent. Inspect cluster state before retrying.",
        );
      }
      throw error;
    } finally {
      dispatchedWrites.delete(writeId);
    }
  }

  async function probe() {
    const data = record(await getJson("/meta"));
    if (!data || typeof data.version !== "string" || !data.version) {
      throw failure(502, "weaviate_invalid_response", "Weaviate Cloud returned an unexpected meta payload.");
    }
    return sanitizeAll({ ok: true, ...summarizeMeta(data) });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = weaviateOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "weaviate_tool_not_found", `Unknown Weaviate tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "weaviate_arguments_invalid", "Invalid Weaviate action arguments.");
    const args = record(parsed.data) ?? {};

    let result: unknown;
    switch (name) {
      case "weaviate_get_meta": {
        const data = record(await getJson("/meta"));
        if (!data || typeof data.version !== "string" || !data.version) {
          throw failure(502, "weaviate_invalid_response", "Weaviate Cloud returned an unexpected meta payload.");
        }
        result = summarizeMeta(data);
        break;
      }

      case "weaviate_list_collections": {
        const data = record(await getJson("/schema"));
        if (!data || !Array.isArray(data.classes)) {
          throw failure(502, "weaviate_invalid_response", "Weaviate Cloud returned an unexpected schema payload.");
        }
        result = {
          collections: requireRecordList(
            data.classes,
            "class",
            "Weaviate Cloud returned an invalid collection entry.",
          ).map(summarizeCollection),
        };
        break;
      }

      case "weaviate_get_collection": {
        const cls = encodeURIComponent(args.className as string);
        const data = record(await getJson(`/schema/${cls}`));
        if (!data || typeof data.class !== "string" || !data.class) {
          throw failure(502, "weaviate_invalid_response", "Weaviate Cloud returned an unexpected collection payload.");
        }
        result = summarizeCollection(data);
        break;
      }

      case "weaviate_list_objects": {
        const search = new URLSearchParams();
        search.set("class", args.className as string);
        if (args.limit !== undefined) search.set("limit", String(args.limit));
        if (args.offset !== undefined) search.set("offset", String(args.offset));
        if (args.after !== undefined) search.set("after", String(args.after));
        const data = record(await getJson(`/objects?${search.toString()}`));
        if (!data || !Array.isArray(data.objects)) {
          throw failure(502, "weaviate_invalid_response", "Weaviate Cloud returned an unexpected objects payload.");
        }
        result = {
          totalResults: typeof data.totalResults === "number" ? data.totalResults : data.objects.length,
          objects: requireRecordList(
            data.objects,
            "id",
            "Weaviate Cloud returned an invalid object entry.",
          ).map(summarizeObject),
        };
        break;
      }

      case "weaviate_get_object": {
        const cls = encodeURIComponent(args.className as string);
        const id = encodeURIComponent(args.id as string);
        const data = record(await getJson(`/objects/${cls}/${id}`));
        if (!data || typeof data.id !== "string" || !data.id) {
          throw failure(502, "weaviate_invalid_response", "Weaviate Cloud returned an unexpected object payload.");
        }
        result = summarizeObject(data);
        break;
      }

      case "weaviate_create_collection": {
        const payload: Record<string, unknown> = { class: args.className };
        if (args.description !== undefined) payload.description = args.description;
        if (args.properties !== undefined) payload.properties = args.properties;
        const data = record(await sendWrite("/schema", payload));
        if (!data || typeof data.class !== "string" || !data.class) {
          throw failure(
            502,
            "weaviate_outcome_unknown",
            "Weaviate Cloud returned an incomplete collection creation response. Inspect schema before retrying.",
          );
        }
        result = summarizeCollection(data);
        break;
      }

      case "weaviate_create_object": {
        const payload: Record<string, unknown> = {
          class: args.className,
          properties: args.properties,
        };
        if (args.id !== undefined) payload.id = args.id;
        const data = record(await sendWrite("/objects", payload));
        if (!data || typeof data.id !== "string" || !data.id) {
          throw failure(
            502,
            "weaviate_outcome_unknown",
            "Weaviate Cloud returned an incomplete object creation response. Inspect objects before retrying.",
          );
        }
        result = summarizeObject(data);
        break;
      }

      default:
        throw failure(404, "weaviate_tool_not_found", `Unknown Weaviate tool: ${name}`);
    }

    return sanitizeAll(result);
  }

  return { probe, invoke };
}
