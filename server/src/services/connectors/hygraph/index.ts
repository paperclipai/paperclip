import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  HYGRAPH_API_URL,
  HYGRAPH_TOOLS,
  hygraphContentEndpointSchema,
  hygraphOperations,
  hygraphRisk,
  isCurrentHygraphCatalogEntry,
  isHygraphConnection,
} from "./catalog.js";

export {
  HYGRAPH_API_URL,
  HYGRAPH_TOOLS,
  hygraphRisk,
  isCurrentHygraphCatalogEntry,
  isHygraphConnection,
};

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const operationsByName = new Map(hygraphOperations.map((op) => [op.name, op]));

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const MAX_READ_BODY_BYTES = 4 * 1024 * 1024;

function stripGraphqlCommentsAndStrings(doc: string): string {
  let out = "";
  let i = 0;
  const len = doc.length;
  while (i < len) {
    if (doc[i] === "#") {
      while (i < len && doc[i] !== "\n" && doc[i] !== "\r") i += 1;
      out += " ";
      continue;
    }
    if (doc[i] === '"' && doc[i + 1] === '"' && doc[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (doc[i] === "\\" && doc[i + 1] === '"' && doc[i + 2] === '"' && doc[i + 3] === '"') {
          i += 4;
          continue;
        }
        if (doc[i] === '"' && doc[i + 1] === '"' && doc[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    if (doc[i] === '"') {
      i += 1;
      while (i < len) {
        if (doc[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (doc[i] === '"') {
          i += 1;
          break;
        }
        if (doc[i] === "\n" || doc[i] === "\r") break;
        i += 1;
      }
      out += '""';
      continue;
    }
    out += doc[i];
    i += 1;
  }
  return out;
}

function assertReadOnlyGraphql(doc: string): void {
  const cleaned = stripGraphqlCommentsAndStrings(doc).trim();
  if (/\b(?:mutation|subscription)\b/i.test(cleaned)) {
    throw failure(
      400,
      "hygraph_invalid_input",
      "hygraph_query only permits read-only GraphQL queries; use hygraph_mutate for mutations.",
    );
  }
}

function assertMutationGraphql(doc: string): void {
  const cleaned = stripGraphqlCommentsAndStrings(doc).trim();
  if (!/^mutation\b/i.test(cleaned)) {
    throw failure(
      400,
      "hygraph_invalid_input",
      "hygraph_mutate requires a GraphQL document starting with 'mutation'.",
    );
  }
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = operationsByName.get(name);
  if (!operation) {
    throw failure(404, "hygraph_tool_not_found", "Hygraph action not found.");
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(400, "hygraph_invalid_input", `Invalid Hygraph input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

function extractGraphqlData(
  body: unknown,
  sanitize: <T>(value: T) => T,
  isWrite: boolean,
): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) {
    if (isWrite) {
      throw failure(
        502,
        "hygraph_outcome_unknown",
        "Hygraph returned a malformed mutation response. Inspect content via hygraph_query before retrying.",
      );
    }
    throw failure(502, "hygraph_invalid_response", "Hygraph returned a malformed GraphQL response.");
  }
  if (Array.isArray(rec.errors) && rec.errors.length > 0) {
    const first = asRecord(rec.errors[0]);
    const rawMsg = typeof first?.message === "string" ? first.message : "GraphQL error";
    const cleanMsg = sanitize(rawMsg);
    if (isWrite) {
      throw failure(
        502,
        "hygraph_outcome_unknown",
        `Hygraph mutation returned GraphQL errors (${cleanMsg}). Inspect content via hygraph_query before retrying.`,
      );
    }
    throw failure(400, "hygraph_graphql_error", `Hygraph GraphQL error: ${cleanMsg}`);
  }
  const data = asRecord(rec.data);
  if (!data || (isWrite && Object.keys(data).length === 0)) {
    if (isWrite) {
      throw failure(
        502,
        "hygraph_outcome_unknown",
        "Hygraph mutation response omitted confirmation data. Inspect content via hygraph_query before retrying.",
      );
    }
    throw failure(502, "hygraph_invalid_response", "Hygraph GraphQL response omitted data.");
  }
  return sanitize(data);
}

export function hygraphClient(
  headers: Record<string, string>,
  request: RequestFn = fetch,
  contentEndpointRaw?: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const parsedEndpoint = hygraphContentEndpointSchema.safeParse(contentEndpointRaw);
  if (!parsedEndpoint.success) {
    throw failure(
      422,
      "hygraph_missing_endpoint",
      "Hygraph Content API endpoint is required (e.g. https://<region>.cdn.hygraph.com/content/<projectId>/master).",
    );
  }
  const contentEndpoint = parsedEndpoint.data.replace(/\/$/, "");

  let pendingReadPostBody: string | null = null;
  const wireRequest: RequestFn = async (url, init) => {
    if (pendingReadPostBody !== null) {
      const body = pendingReadPostBody;
      pendingReadPostBody = null;
      const nextHeaders = new Headers(init.headers);
      nextHeaders.set("Content-Type", "application/json");
      return request(url, { ...init, method: "POST", headers: nextHeaders, body });
    }
    return request(url, init);
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: contentEndpoint,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "hygraph_missing_credentials",
        message: "Hygraph Permanent Auth Token is missing.",
      },
      invalidEndpoint: {
        code: "hygraph_invalid_endpoint",
        message: "Hygraph endpoint URL is not allowed.",
      },
      deadlineExceeded: {
        code: "hygraph_deadline_exceeded",
        message: "Hygraph request timed out.",
      },
      inputLimit: {
        code: "hygraph_input_too_large",
        message: "Hygraph request payload exceeded size limit.",
      },
      outputLimit: {
        code: "hygraph_output_limit",
        message: "Hygraph response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "hygraph_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Hygraph mutation failed due to a network error; inspect content via hygraph_query before retrying."
            : "Hygraph request failed due to a network error.",
        serverErrorMessage: "Hygraph returned an upstream server error.",
        interruptedMessage: "Hygraph response stream was interrupted.",
        unparseableWriteMessage:
          "Hygraph returned an unparseable mutation response; inspect content via hygraph_query before retrying.",
      },
      invalidResponse: {
        code: "hygraph_invalid_response",
        message: "Hygraph returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "Hygraph authentication failed.", { code: "hygraph_auth_failed" });
        }
        if (status === 429) {
          return new HttpError(429, "Hygraph rate limit exceeded.", { code: "hygraph_rate_limited" });
        }
        return new HttpError(status, `Hygraph API request failed with HTTP ${status}.`, { code: "hygraph_http_error" });
      },
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function sendReadQuery(payload: {
    query: string;
    variables?: Record<string, unknown>;
    operationName?: string;
  }) {
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body, "utf8") > MAX_READ_BODY_BYTES) {
      throw failure(413, "hygraph_input_too_large", "Hygraph request payload exceeded size limit.");
    }
    pendingReadPostBody = body;
    try {
      const res = await transport.send({ path: "", method: "GET" });
      return extractGraphqlData(res.body, sanitize, false);
    } finally {
      pendingReadPostBody = null;
    }
  }

  async function probe() {
    const data = await sendReadQuery({
      query: "{ __schema { queryType { name fields { name } } } }",
    });
    const schema = asRecord(data.__schema);
    const queryType = asRecord(schema?.queryType);
    const fields = Array.isArray(queryType?.fields) ? queryType.fields : [];
    return sanitize({
      status: "ok",
      endpoint: contentEndpoint,
      queryFieldCount: fields.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "hygraph_introspect_schema": {
        const includeMutations = args.includeMutations !== false;
        const query = includeMutations
          ? "{ __schema { queryType { fields { name description } } mutationType { fields { name description } } } }"
          : "{ __schema { queryType { fields { name description } } } }";
        const data = await sendReadQuery({ query });
        const schema = asRecord(data.__schema);
        const queryFields = Array.isArray(asRecord(schema?.queryType)?.fields)
          ? (asRecord(schema?.queryType)?.fields as unknown[])
          : [];
        const mutationFields = Array.isArray(asRecord(schema?.mutationType)?.fields)
          ? (asRecord(schema?.mutationType)?.fields as unknown[])
          : [];
        return sanitize({
          queryFieldCount: queryFields.length,
          queryFields,
          ...(includeMutations ? { mutationFieldCount: mutationFields.length, mutationFields } : {}),
        });
      }
      case "hygraph_query": {
        const query = String(args.query);
        assertReadOnlyGraphql(query);
        const payload: { query: string; variables?: Record<string, unknown>; operationName?: string } = { query };
        if (args.variables !== undefined) payload.variables = args.variables as Record<string, unknown>;
        if (typeof args.operationName === "string") payload.operationName = args.operationName;
        const data = await sendReadQuery(payload);
        return sanitize({ data });
      }
      case "hygraph_list_assets": {
        const first = typeof args.first === "number" ? args.first : 20;
        const skip = typeof args.skip === "number" ? args.skip : 0;
        const stage = typeof args.stage === "string" ? args.stage : "PUBLISHED";
        const data = await sendReadQuery({
          query:
            "query ListAssets($first: Int!, $skip: Int!, $stage: Stage!) { assets(first: $first, skip: $skip, stage: $stage) { id fileName mimeType size url stage createdAt updatedAt } }",
          variables: { first, skip, stage },
        });
        const assets = Array.isArray(data.assets) ? data.assets : [];
        return sanitize({ count: assets.length, assets });
      }
      case "hygraph_get_asset": {
        const id = String(args.id);
        const stage = typeof args.stage === "string" ? args.stage : "PUBLISHED";
        const data = await sendReadQuery({
          query:
            "query GetAsset($id: ID!, $stage: Stage!) { asset(where: { id: $id }, stage: $stage) { id fileName mimeType size width height url stage createdAt updatedAt } }",
          variables: { id, stage },
        });
        return sanitize({ asset: data.asset ?? null });
      }
      case "hygraph_mutate": {
        const mutation = String(args.mutation);
        assertMutationGraphql(mutation);
        const jsonBody: Record<string, unknown> = { query: mutation };
        if (args.variables !== undefined) jsonBody.variables = args.variables;
        if (typeof args.operationName === "string") jsonBody.operationName = args.operationName;
        const res = await transport.send({ path: "", method: "POST", jsonBody });
        const data = extractGraphqlData(res.body, sanitize, true);
        return sanitize({ data });
      }
      default:
        throw failure(404, "hygraph_tool_not_found", "Hygraph action not found.");
    }
  }

  return { probe, invoke };
}
