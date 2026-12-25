import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  isCurrentPineconeCatalogEntry,
  isPineconeConnection,
  PINECONE_API_URL,
  PINECONE_API_VERSION,
  PINECONE_HOST_PATTERN,
  PINECONE_METHOD,
  PINECONE_TOOLS,
  pineconeOperations,
  pineconeRisk,
} from "./catalog.js";

export {
  isCurrentPineconeCatalogEntry,
  isPineconeConnection,
  PINECONE_API_URL,
  PINECONE_API_VERSION,
  PINECONE_HOST_PATTERN,
  PINECONE_METHOD,
  PINECONE_TOOLS,
  pineconeRisk,
};

const MAX_BYTES = 4 * 1024 * 1024;

export type PineconeRequest = GovernedRestRequest;

function failure(status: number, code: string, message: string) {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "api-key" && typeof value === "string" && /^[^\r\n]+$/.test(value.trim()) && value.trim().length > 0) {
      return value.trim();
    }
    if (lower === "authorization" && typeof value === "string" && /^Bearer [^\r\n]+$/.test(value)) {
      const token = value.slice(7).trim();
      if (token.length > 0) return token;
    }
  }
  throw failure(422, "pinecone_credential_missing", "Reconnect Pinecone to restore its API key.");
}

function summarizeIndex(value: unknown) {
  const idx = record(value);
  const status = record(idx.status);
  return {
    name: idx.name ?? null,
    dimension: typeof idx.dimension === "number" ? idx.dimension : null,
    metric: idx.metric ?? null,
    host: typeof idx.host === "string" ? idx.host : null,
    ready: typeof status.ready === "boolean" ? status.ready : null,
    state: status.state ?? null,
    spec: idx.spec ?? null,
    deletionProtection: idx.deletion_protection ?? null,
  };
}

function summarizeCollection(value: unknown) {
  const col = record(value);
  return {
    name: col.name ?? null,
    size: typeof col.size === "number" ? col.size : null,
    status: col.status ?? null,
    dimension: typeof col.dimension === "number" ? col.dimension : null,
    vectorCount: typeof col.vector_count === "number" ? col.vector_count : null,
    environment: col.environment ?? null,
  };
}

function pineconeErrors() {
  return {
    credentialMissing: {
      code: "pinecone_credential_missing",
      message: "Reconnect Pinecone to restore its API key.",
    },
    invalidEndpoint: { code: "pinecone_invalid_endpoint", message: "Unexpected Pinecone endpoint." },
    deadlineExceeded: {
      code: "pinecone_deadline_exceeded",
      message: "The Pinecone request timed out. Inspect index state before retrying a write.",
    },
    inputLimit: { code: "pinecone_input_limit", message: "The Pinecone request exceeds 4 MiB." },
    outputLimit: { code: "pinecone_output_limit", message: "Pinecone's response exceeded 4 MiB. Narrow topK or disable includeValues." },
    outcomeUnknown: {
      code: "pinecone_outcome_unknown",
      transportMessage: () => "Pinecone did not return a result. Inspect index state before retrying a write.",
      serverErrorMessage: "Pinecone reported a server error after this write. Inspect index state before retrying.",
      interruptedMessage: "Pinecone's response was interrupted. Inspect the operation before retrying.",
      unparseableWriteMessage: "Pinecone returned an unreadable response after the write was submitted. Inspect state before retrying.",
    },
    invalidResponse: { code: "pinecone_invalid_response", message: "Pinecone returned an invalid response." },
    httpError: (responseStatus: number) => {
      const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
      return failure(
        status,
        "pinecone_request_failed",
        status === 401 || status === 403
          ? "Pinecone denied access. Verify your API key and project permissions and reconnect."
          : status === 429
            ? "Pinecone rate limited this request. Wait before retrying."
            : status === 404
              ? "Pinecone could not find the requested index or resource."
              : status === 409
                ? "Pinecone reported a conflict (for example, an index with that name already exists)."
                : "Pinecone could not complete this operation. Check the arguments and index dimension before retrying.",
      );
    },
  };
}

export function pineconeClient(
  headers: Record<string, string>,
  request: PineconeRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractApiKey(headers);
  const authHeaders = { Authorization: `Bearer ${apiKey}` };
  const hostCache = new Map<string, string>();

  function buildWireRequest(forcePostOnReadOnly = false): PineconeRequest {
    return async (url: string, init: RequestInit) => {
      const wireHeaders = new Headers(init.headers);
      wireHeaders.delete("Authorization");
      wireHeaders.set("Api-Key", apiKey);
      wireHeaders.set("X-Pinecone-API-Version", PINECONE_API_VERSION);
      return request(url, {
        ...init,
        method: forcePostOnReadOnly ? "POST" : init.method,
        headers: wireHeaders,
      });
    };
  }

  function makeTransport(baseUrl: string, forcePostOnReadOnly = false) {
    return createGovernedRestTransport({
      headers: authHeaders,
      request: buildWireRequest(forcePostOnReadOnly),
      baseUrl,
      maxBytes: MAX_BYTES,
      signal,
      deadlineAt,
      defaultHeaders: { Accept: "application/json" },
      errors: pineconeErrors(),
    });
  }

  const controlTransport = makeTransport(PINECONE_API_URL, false);

  async function resolveIndexHost(name: string): Promise<string> {
    const cached = hostCache.get(name);
    if (cached) return cached;
    const response = await controlTransport.send({
      path: `/indexes/${encodeURIComponent(name)}`,
      method: "GET",
    });
    const idx = record(response.body);
    const host = typeof idx.host === "string" ? idx.host.trim() : "";
    if (!host || !PINECONE_HOST_PATTERN.test(host)) {
      throw failure(502, "pinecone_invalid_response", "Pinecone returned an invalid index host.");
    }
    hostCache.set(name, host);
    return host;
  }

  async function probe() {
    const response = await controlTransport.send({ path: "/indexes", method: "GET" });
    const data = record(response.body);
    if (!Array.isArray(data.indexes)) {
      throw failure(502, "pinecone_invalid_response", "Invalid Pinecone index list.");
    }
    return controlTransport.sanitize({
      indexCount: data.indexes.length,
      indexes: data.indexes.map((item) => record(item).name).filter((name): name is string => typeof name === "string"),
    });
  }

  async function invoke(name: string, parameters: Record<string, unknown>) {
    const operation = pineconeOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "pinecone_tool_not_found", "Pinecone action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "pinecone_arguments_invalid", "Invalid Pinecone action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "pinecone_list_indexes": {
        const data = record((await controlTransport.send({ path: "/indexes", method: "GET" })).body);
        if (!Array.isArray(data.indexes)) {
          throw failure(502, "pinecone_invalid_response", "Invalid Pinecone index list.");
        }
        result = { indexes: data.indexes.map(summarizeIndex) };
        break;
      }
      case "pinecone_describe_index": {
        const idxName = String(args.indexName);
        const body = (await controlTransport.send({ path: `/indexes/${encodeURIComponent(idxName)}`, method: "GET" })).body;
        result = summarizeIndex(body);
        break;
      }
      case "pinecone_list_collections": {
        const data = record((await controlTransport.send({ path: "/collections", method: "GET" })).body);
        if (!Array.isArray(data.collections)) {
          throw failure(502, "pinecone_invalid_response", "Invalid Pinecone collection list.");
        }
        result = { collections: data.collections.map(summarizeCollection) };
        break;
      }
      case "pinecone_describe_index_stats": {
        const idxName = String(args.indexName);
        const host = await resolveIndexHost(idxName);
        const dataTransport = makeTransport(`https://${host}`, true);
        const payload = args.filter ? { filter: args.filter } : {};
        const data = record(
          (await dataTransport.send({ path: "/describe_index_stats", method: "GET", jsonBody: payload })).body,
        );
        result = {
          indexName: idxName,
          dimension: typeof data.dimension === "number" ? data.dimension : null,
          indexFullness: typeof data.indexFullness === "number" ? data.indexFullness : null,
          totalVectorCount: typeof data.totalVectorCount === "number" ? data.totalVectorCount : null,
          namespaces: record(data.namespaces),
        };
        break;
      }
      case "pinecone_query_vectors": {
        const idxName = String(args.indexName);
        const host = await resolveIndexHost(idxName);
        const dataTransport = makeTransport(`https://${host}`, true);
        const payload: Record<string, unknown> = {
          topK: args.topK ?? 10,
          includeValues: args.includeValues ?? false,
          includeMetadata: args.includeMetadata ?? true,
        };
        if (args.vector !== undefined) payload.vector = args.vector;
        if (args.id !== undefined) payload.id = args.id;
        if (args.namespace !== undefined) payload.namespace = args.namespace;
        if (args.filter !== undefined) payload.filter = args.filter;
        const data = record((await dataTransport.send({ path: "/query", method: "GET", jsonBody: payload })).body);
        if (!Array.isArray(data.matches)) {
          throw failure(502, "pinecone_invalid_response", "Invalid Pinecone query response.");
        }
        result = {
          indexName: idxName,
          namespace: typeof data.namespace === "string" ? data.namespace : "",
          matches: data.matches.map((match) => {
            const m = record(match);
            return {
              id: m.id ?? null,
              score: typeof m.score === "number" ? m.score : null,
              values: Array.isArray(m.values) ? m.values : undefined,
              metadata: m.metadata ?? undefined,
            };
          }),
          usage: data.usage ?? null,
        };
        break;
      }
      case "pinecone_fetch_vectors": {
        const idxName = String(args.indexName);
        const host = await resolveIndexHost(idxName);
        const dataTransport = makeTransport(`https://${host}`, false);
        const ids = args.ids as string[];
        const params = new URLSearchParams();
        for (const id of ids) params.append("ids", id);
        if (typeof args.namespace === "string" && args.namespace.length > 0) {
          params.set("namespace", args.namespace);
        }
        const data = record(
          (await dataTransport.send({ path: `/vectors/fetch?${params.toString()}`, method: "GET" })).body,
        );
        result = {
          indexName: idxName,
          namespace: typeof data.namespace === "string" ? data.namespace : "",
          vectors: record(data.vectors),
          usage: data.usage ?? null,
        };
        break;
      }
      case "pinecone_upsert_vectors": {
        const idxName = String(args.indexName);
        const host = await resolveIndexHost(idxName);
        const dataTransport = makeTransport(`https://${host}`, false);
        const payload: Record<string, unknown> = { vectors: args.vectors };
        if (args.namespace !== undefined) payload.namespace = args.namespace;
        const data = record(
          (await dataTransport.send({ path: "/vectors/upsert", method: "POST", jsonBody: payload })).body,
        );
        result = {
          indexName: idxName,
          upsertedCount: typeof data.upsertedCount === "number" ? data.upsertedCount : null,
        };
        break;
      }
      case "pinecone_update_vector": {
        const idxName = String(args.indexName);
        const host = await resolveIndexHost(idxName);
        const dataTransport = makeTransport(`https://${host}`, false);
        const payload: Record<string, unknown> = { id: args.id };
        if (args.namespace !== undefined) payload.namespace = args.namespace;
        if (args.values !== undefined) payload.values = args.values;
        if (args.setMetadata !== undefined) payload.setMetadata = args.setMetadata;
        await dataTransport.send({ path: "/vectors/update", method: "POST", jsonBody: payload });
        result = {
          indexName: idxName,
          id: args.id,
          updated: true,
        };
        break;
      }
      case "pinecone_create_serverless_index": {
        const payload = {
          name: args.name,
          dimension: args.dimension,
          metric: args.metric ?? "cosine",
          spec: {
            serverless: {
              cloud: args.cloud ?? "aws",
              region: args.region ?? "us-east-1",
            },
          },
        };
        const body = (await controlTransport.send({ path: "/indexes", method: "POST", jsonBody: payload })).body;
        result = summarizeIndex(body);
        break;
      }
    }

    return controlTransport.sanitize(result);
  }

  return { probe, invoke };
}
