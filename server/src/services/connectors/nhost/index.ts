import { createGovernedRestTransport } from "../rest-transport.js";
import { HttpError } from "../../../errors.js";
import {
  NHOST_DEFAULT_URL,
  NHOST_LABEL_PATTERN,
  NHOST_METHOD,
  NHOST_TOOLS,
  extractTopLevelGraphqlKeywords,
  isCurrentNhostCatalogEntry,
  nhostOperationByName,
  nhostRisk,
} from "./catalog.js";

export {
  NHOST_DEFAULT_URL,
  NHOST_METHOD,
  NHOST_TOOLS,
  isCurrentNhostCatalogEntry,
  nhostRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const READ_POST_TOKEN_HEADER = "x-paperclip-nhost-read-post-token";
const WRITE_DISPATCH_TOKEN_HEADER = "x-paperclip-nhost-write-token";

function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, details);
}

function validateLabel(raw: unknown, field: "subdomain" | "region"): string {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!NHOST_LABEL_PATTERN.test(value)) {
    throw httpError(422, `Invalid Nhost ${field}: expected a lowercase hostname label (letters, digits, hyphens).`, {
      code: "nhost_invalid_config",
    });
  }
  return value;
}

export function isNhostConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config ?? {};
  if (config.sourceTemplateKey !== "nhost") return false;
  if (config.connectionMethodKey !== NHOST_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.trim() : "";
  return url === NHOST_DEFAULT_URL || url === `${NHOST_DEFAULT_URL}/`;
}

function redactSecretInString(text: string, secret: string): string {
  if (!secret) return text;
  let result = text.split(secret).join("[REDACTED]");
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    result = result.split(encoded).join("[REDACTED]");
  }
  return result;
}

function redactSecretInValue(value: unknown, secret: string): unknown {
  if (typeof value === "string") return redactSecretInString(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactSecretInValue(item, secret));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactSecretInString(k, secret);
      Object.defineProperty(out, safeKey, {
        value: redactSecretInValue(v, secret),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function buildTransportErrors() {
  return {
    credentialMissing: {
      code: "nhost_missing_credentials",
      message: "Missing Nhost Hasura Admin Secret.",
    },
    invalidEndpoint: {
      code: "nhost_invalid_endpoint",
      message: "Nhost request URL escapes the configured project origin.",
    },
    deadlineExceeded: {
      code: "nhost_deadline_exceeded",
      message: "Nhost request exceeded the configured deadline.",
    },
    inputLimit: {
      code: "nhost_input_too_large",
      message: "Nhost request payload exceeds the size limit.",
    },
    outputLimit: {
      code: "nhost_response_too_large",
      message: "Nhost response exceeded the 4 MiB limit.",
    },
    outcomeUnknown: {
      code: "nhost_outcome_unknown",
      transportMessage: (isWrite: boolean) =>
        isWrite
          ? "Nhost write request failed before a response was received; outcome is unknown."
          : "Nhost read request failed before a response was received.",
      serverErrorMessage: "Nhost returned a server error.",
      interruptedMessage: "Nhost response stream was interrupted.",
      unparseableWriteMessage: "Nhost write response could not be parsed.",
    },
    invalidResponse: {
      code: "nhost_invalid_response",
      message: "Nhost returned an invalid JSON response.",
    },
    httpError: (status: number) => {
      if (status === 401 || status === 403) {
        return new HttpError(status, "Nhost authentication or authorization failed.", { code: "nhost_auth_failed" });
      }
      if (status === 429) {
        return new HttpError(429, "Nhost rate limit exceeded.", { code: "nhost_rate_limited" });
      }
      return new HttpError(status >= 500 ? 502 : status, `Nhost request failed with HTTP ${status}.`, {
        code: "nhost_upstream_error",
        upstreamStatus: status,
      });
    },
  };
}

export function nhostClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response>,
  subdomainRaw: unknown,
  regionRaw: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const subdomain = validateLabel(subdomainRaw, "subdomain");
  const region = validateLabel(regionRaw, "region");
  const graphqlBaseUrl = `https://${subdomain}.graphql.${region}.nhost.run`;
  const hasuraBaseUrl = `https://${subdomain}.hasura.${region}.nhost.run`;

  let adminSecret = "";
  let tokenCounter = 0;
  const pendingPostBodies = new Map<string, string>();
  const dispatchedWrites = new Set<string>();

  const wireRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const cleanedHeaders = new Headers(init.headers);
    const auth = cleanedHeaders.get("authorization") ?? "";
    const extracted = auth.trim().replace(/^Bearer\s+/i, "").trim();
    if (extracted) adminSecret = extracted;
    cleanedHeaders.delete("authorization");
    cleanedHeaders.set("x-hasura-admin-secret", adminSecret);

    let method = init.method ?? "GET";
    let body = init.body;

    const readPostToken = cleanedHeaders.get(READ_POST_TOKEN_HEADER);
    if (readPostToken) {
      cleanedHeaders.delete(READ_POST_TOKEN_HEADER);
      const serialized = pendingPostBodies.get(readPostToken);
      pendingPostBodies.delete(readPostToken);
      if (serialized !== undefined) {
        method = "POST";
        body = serialized;
        cleanedHeaders.set("content-type", "application/json");
      }
    }

    const writeToken = cleanedHeaders.get(WRITE_DISPATCH_TOKEN_HEADER);
    if (writeToken) {
      cleanedHeaders.delete(WRITE_DISPATCH_TOKEN_HEADER);
      dispatchedWrites.add(writeToken);
    }

    return request(url, { ...init, method, body, headers: cleanedHeaders });
  };

  const graphqlTransport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: graphqlBaseUrl,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: buildTransportErrors(),
  });

  const hasuraTransport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: hasuraBaseUrl,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: buildTransportErrors(),
  });

  function sanitizeOut<T>(value: T): T {
    return graphqlTransport.sanitize(redactSecretInValue(value, adminSecret)) as T;
  }

  function sanitizeError(err: unknown): never {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
      (err as { message: string }).message = String(
        graphqlTransport.sanitize(redactSecretInString(err.message, adminSecret)),
      );
    }
    throw err;
  }

  async function sendReadPost(
    transport: typeof graphqlTransport,
    path: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
      throw httpError(413, "Nhost request payload exceeds the 4 MiB limit.", {
        code: "nhost_input_limit",
      });
    }
    const token = `rp_${++tokenCounter}`;
    pendingPostBodies.set(token, serialized);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { [READ_POST_TOKEN_HEADER]: token },
      });
      return response.body;
    } catch (err) {
      sanitizeError(err);
    } finally {
      pendingPostBodies.delete(token);
    }
  }

  async function sendWritePost(
    transport: typeof graphqlTransport,
    path: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const token = `wp_${++tokenCounter}`;
    try {
      const response = await transport.send({
        path,
        method: "POST",
        jsonBody: payload,
        headers: { [WRITE_DISPATCH_TOKEN_HEADER]: token },
      });
      return response.body;
    } catch (err) {
      if (
        dispatchedWrites.has(token) &&
        err instanceof HttpError &&
        err.status === 504 &&
        (err.details as { code?: string } | undefined)?.code === "nhost_deadline_exceeded"
      ) {
        throw httpError(
          504,
          "Nhost write request timed out after dispatch; outcome is unknown.",
          { code: "nhost_outcome_unknown" },
        );
      }
      sanitizeError(err);
    } finally {
      dispatchedWrites.delete(token);
    }
  }

  function parseGraphqlResponse(raw: unknown, isWrite: boolean): { data: unknown; errors?: unknown[] } {
    const obj = asPlainObject(raw);
    if (!obj || (!("data" in obj) && !("errors" in obj))) {
      throw httpError(
        502,
        isWrite
          ? "Nhost GraphQL mutation returned an unexpected response shape; outcome is unknown."
          : "Nhost GraphQL returned an unexpected response shape.",
        { code: isWrite ? "nhost_outcome_unknown" : "nhost_invalid_response" },
      );
    }
    const clean = sanitizeOut(obj);
    const errors = Array.isArray(clean.errors) ? clean.errors : [];
    if (errors.length > 0 && (clean.data === undefined || clean.data === null)) {
      const firstErr = asPlainObject(errors[0]);
      const ext = asPlainObject(firstErr?.extensions);
      const extCode = typeof ext?.code === "string" ? ext.code : "";
      const msg = typeof firstErr?.message === "string" && firstErr.message.trim().length > 0
        ? firstErr.message.trim()
        : "Nhost GraphQL operation returned an error.";
      if (extCode === "access-denied" || extCode === "invalid-headers" || extCode === "invalid-jwt") {
        throw httpError(401, msg, { code: "nhost_auth_failed", graphqlCode: extCode });
      }
      throw httpError(422, msg, { code: "nhost_graphql_error", graphqlCode: extCode || undefined });
    }
    return errors.length > 0 ? { data: clean.data ?? null, errors } : { data: clean.data ?? null };
  }

  return {
    async probe() {
      const [versionRes, schemaRaw] = await Promise.all([
        hasuraTransport.send({ path: "/v1/version", method: "GET" }).catch(sanitizeError),
        sendReadPost(graphqlTransport, "/v1", {
          query: "{ __schema { queryType { name } } }",
        }),
      ]);
      const versionObj = asPlainObject(versionRes.body);
      if (!versionObj || typeof versionObj.version !== "string" || versionObj.version.trim().length === 0) {
        throw httpError(502, "Nhost version endpoint returned an invalid response.", {
          code: "nhost_invalid_response",
        });
      }
      const parsedSchema = parseGraphqlResponse(schemaRaw, false);
      const schemaData = asPlainObject(parsedSchema.data);
      const schemaObj = asPlainObject(schemaData?.__schema);
      const queryType = asPlainObject(schemaObj?.queryType);
      if (typeof queryType?.name !== "string" || queryType.name.length === 0) {
        throw httpError(502, "Nhost GraphQL probe returned an incomplete schema response.", {
          code: "nhost_invalid_response",
        });
      }
      return sanitizeOut({
        ok: true,
        subdomain,
        region,
        hasuraVersion: versionObj.version,
        queryRoot: queryType.name,
      });
    },

    async invoke(name: string, parameters: unknown) {
      const operation = nhostOperationByName.get(name);
      if (!operation) {
        throw httpError(404, `Unknown Nhost tool: ${name}`, { code: "tool_not_found" });
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw httpError(422, parsed.error.issues.map((issue) => issue.message).join("; "), {
          code: "nhost_invalid_arguments",
        });
      }

      if (name === "nhost_get_version") {
        const res = await hasuraTransport.send({ path: "/v1/version", method: "GET" }).catch(sanitizeError);
        const obj = asPlainObject(res.body);
        if (!obj || typeof obj.version !== "string" || obj.version.trim().length === 0) {
          throw httpError(502, "Nhost version endpoint returned an invalid response.", {
            code: "nhost_invalid_response",
          });
        }
        return sanitizeOut({
          version: obj.version,
          serverType: typeof obj.server_type === "string" ? obj.server_type : null,
        });
      }

      if (name === "nhost_introspect_schema") {
        const input = parsed.data as { kind?: string; search?: string; offset?: number; limit?: number };
        const raw = await sendReadPost(graphqlTransport, "/v1", {
          query: "{ __schema { queryType { name } mutationType { name } subscriptionType { name } types { name kind description } } }",
        });
        const { data } = parseGraphqlResponse(raw, false);
        const schema = asPlainObject(asPlainObject(data)?.__schema);
        const queryType = asPlainObject(schema?.queryType);
        const rawTypes = Array.isArray(schema?.types) ? schema.types : null;
        if (!schema || typeof queryType?.name !== "string" || !rawTypes) {
          throw httpError(502, "Nhost schema introspection returned an incomplete response.", {
            code: "nhost_invalid_response",
          });
        }
        const searchLower = input.search?.toLowerCase();
        const filtered = rawTypes
          .map((t) => asPlainObject(t))
          .filter((t): t is Record<string, unknown> => Boolean(t && typeof t.name === "string" && !t.name.startsWith("__")))
          .filter((t) => !input.kind || t.kind === input.kind)
          .filter((t) => !searchLower || String(t.name).toLowerCase().includes(searchLower))
          .map((t) => ({
            name: String(t.name),
            kind: typeof t.kind === "string" ? t.kind : "UNKNOWN",
            description: typeof t.description === "string" && t.description.length > 0 ? t.description : null,
          }));
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 50;
        const page = filtered.slice(offset, offset + limit);
        const hasMore = offset + page.length < filtered.length;
        return sanitizeOut({
          queryType: queryType.name,
          mutationType: typeof asPlainObject(schema.mutationType)?.name === "string" ? String(asPlainObject(schema.mutationType)?.name) : null,
          subscriptionType: typeof asPlainObject(schema.subscriptionType)?.name === "string" ? String(asPlainObject(schema.subscriptionType)?.name) : null,
          totalCount: filtered.length,
          offset,
          limit,
          hasMore,
          nextOffset: hasMore ? offset + page.length : null,
          types: page,
        });
      }

      if (name === "nhost_list_tables") {
        const input = parsed.data as { schema?: string; search?: string; offset?: number; limit?: number };
        const raw = await sendReadPost(hasuraTransport, "/v1/metadata", {
          type: "export_metadata",
          args: {},
        });
        const obj = asPlainObject(raw);
        if (!obj || !Array.isArray(obj.sources)) {
          throw httpError(502, "Nhost metadata export returned an invalid response.", {
            code: "nhost_invalid_response",
          });
        }
        const allTables: Array<{
          source: string;
          sourceKind: string;
          schema: string;
          name: string;
          selectRoles: string[];
          insertRoles: string[];
          updateRoles: string[];
          deleteRoles: string[];
        }> = [];
        for (const srcRaw of obj.sources) {
          const src = asPlainObject(srcRaw);
          if (!src || typeof src.name !== "string") continue;
          const sourceKind = typeof src.kind === "string" ? src.kind : "unknown";
          const tables = Array.isArray(src.tables) ? src.tables : [];
          for (const tblEntryRaw of tables) {
            const tblEntry = asPlainObject(tblEntryRaw);
            const tbl = asPlainObject(tblEntry?.table);
            if (!tbl || typeof tbl.name !== "string") continue;
            const tblSchema = typeof tbl.schema === "string" ? tbl.schema : "public";
            const extractRoles = (key: string): string[] =>
              Array.isArray(tblEntry?.[key])
                ? (tblEntry[key] as unknown[])
                    .map((p) => asPlainObject(p)?.role)
                    .filter((r): r is string => typeof r === "string")
                : [];
            allTables.push({
              source: src.name,
              sourceKind,
              schema: tblSchema,
              name: tbl.name,
              selectRoles: extractRoles("select_permissions"),
              insertRoles: extractRoles("insert_permissions"),
              updateRoles: extractRoles("update_permissions"),
              deleteRoles: extractRoles("delete_permissions"),
            });
          }
        }
        const schemaLower = input.schema?.toLowerCase();
        const searchLower = input.search?.toLowerCase();
        const filtered = allTables.filter((t) =>
          (!schemaLower || t.schema.toLowerCase() === schemaLower) &&
          (!searchLower || t.name.toLowerCase().includes(searchLower)),
        );
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 50;
        const page = filtered.slice(offset, offset + limit);
        const hasMore = offset + page.length < filtered.length;
        return sanitizeOut({
          totalCount: filtered.length,
          offset,
          limit,
          hasMore,
          nextOffset: hasMore ? offset + page.length : null,
          tables: page,
        });
      }

      if (name === "nhost_query_graphql") {
        const input = parsed.data as { query: string; variables?: Record<string, unknown>; operationName?: string };
        const keywords = extractTopLevelGraphqlKeywords(input.query);
        if (keywords.has("mutation") || keywords.has("subscription")) {
          throw httpError(422, "nhost_query_graphql only permits read-only queries; use nhost_mutate_graphql for mutations.", {
            code: "nhost_mutation_not_allowed",
          });
        }
        const body: Record<string, unknown> = { query: input.query };
        if (input.variables !== undefined) body.variables = input.variables;
        if (input.operationName !== undefined) body.operationName = input.operationName;
        const raw = await sendReadPost(graphqlTransport, "/v1", body);
        return parseGraphqlResponse(raw, false);
      }

      if (name === "nhost_mutate_graphql") {
        const input = parsed.data as { mutation: string; variables?: Record<string, unknown>; operationName?: string };
        const keywords = extractTopLevelGraphqlKeywords(input.mutation);
        if (keywords.has("subscription") || !keywords.has("mutation")) {
          throw httpError(422, "nhost_mutate_graphql requires a GraphQL mutation document.", {
            code: "nhost_invalid_arguments",
          });
        }
        const body: Record<string, unknown> = { query: input.mutation };
        if (input.variables !== undefined) body.variables = input.variables;
        if (input.operationName !== undefined) body.operationName = input.operationName;
        const raw = await sendWritePost(graphqlTransport, "/v1", body);
        return parseGraphqlResponse(raw, true);
      }

      if (name === "nhost_reload_metadata") {
        const input = parsed.data as { reloadSources?: boolean; reloadRemoteSchemas?: boolean };
        const raw = await sendWritePost(hasuraTransport, "/v1/metadata", {
          type: "reload_metadata",
          args: {
            reload_sources: input.reloadSources ?? true,
            reload_remote_schemas: input.reloadRemoteSchemas ?? false,
          },
        });
        const obj = asPlainObject(raw);
        if (!obj || (typeof obj.message !== "string" && typeof obj.is_consistent !== "boolean")) {
          throw httpError(502, "Nhost reload_metadata returned an unexpected response shape; outcome is unknown.", {
            code: "nhost_outcome_unknown",
          });
        }
        return sanitizeOut({
          message: typeof obj.message === "string" ? obj.message : "success",
          isConsistent: typeof obj.is_consistent === "boolean" ? obj.is_consistent : null,
          inconsistentObjectCount: Array.isArray(obj.inconsistent_objects) ? obj.inconsistent_objects.length : 0,
        });
      }

      throw httpError(404, `Unknown Nhost tool: ${name}`, { code: "tool_not_found" });
    },
  };
}
