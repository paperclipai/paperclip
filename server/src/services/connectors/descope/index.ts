import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  DESCOPE_API_URL,
  DESCOPE_METHOD,
  DESCOPE_TOOLS,
  descopeOperations,
  descopeRisk,
  isCurrentDescopeCatalogEntry,
} from "./catalog.js";

export {
  DESCOPE_API_URL,
  DESCOPE_METHOD,
  DESCOPE_TOOLS,
  descopeRisk,
  isCurrentDescopeCatalogEntry,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const userFields = [
  "userId",
  "loginIds",
  "name",
  "email",
  "verifiedEmail",
  "verifiedPhone",
  "status",
  "roleNames",
  "userTenants",
  "createdTime",
  "modifiedTime",
  "lastLoginTime",
] as const;

const tenantFields = [
  "id",
  "name",
  "selfProvisioningDomains",
  "createdTime",
] as const;

const roleFields = [
  "name",
  "description",
  "permissionNames",
  "tenantId",
  "createdTime",
] as const;

const permissionFields = [
  "name",
  "description",
  "systemDefault",
] as const;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const input = isRecord(value) ? value : {};
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (input[field] !== undefined) out[field] = input[field];
  }
  return out;
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractManagementKey(headers: Record<string, string>): string {
  const auth = readHeader(headers, "authorization")?.trim() ?? "";
  const raw = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : auth;
  if (!raw || /\s/.test(raw) || /[\r\n\0]/.test(raw)) {
    throw failure(401, "descope_auth_missing", "Descope Management Key is missing or malformed.");
  }
  return raw;
}

function normalizeProjectId(value: unknown): string {
  const projectId = typeof value === "string" ? value.trim() : "";
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw failure(422, "descope_project_id_invalid", "Descope Project ID is missing or invalid.");
  }
  return projectId;
}

function redactSecret(value: unknown, secrets: readonly string[]): unknown {
  const scrub = (text: string): string => {
    let out = text;
    for (const secret of secrets) {
      if (!secret) continue;
      out = out.split(secret).join("[REDACTED]");
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) out = out.split(encoded).join("[REDACTED]");
    }
    return out;
  };
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactSecret(item, secrets));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactSecret(v, secrets);
    }
    return out;
  }
  return value;
}

function extractRecordList(
  body: unknown,
  key: string,
  requiredField: string,
  label: string,
): Record<string, unknown>[] {
  if (!isRecord(body) || !Array.isArray(body[key])) {
    throw failure(502, "descope_invalid_response", `Descope returned an invalid ${label} response.`);
  }
  const list = body[key] as unknown[];
  const out: Record<string, unknown>[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item[requiredField] !== "string" || item[requiredField].trim().length === 0) {
      throw failure(502, "descope_invalid_response", `Descope returned a malformed item in ${label}.`);
    }
    out.push(item);
  }
  return out;
}

export function isDescopeConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const rawUrl = typeof connection.config?.url === "string"
    ? connection.config.url.trim()
    : typeof connection.config?.serverUrl === "string"
      ? connection.config.serverUrl.trim()
      : "";
  return (
    connection.config?.sourceTemplateKey === "descope" ||
    rawUrl === DESCOPE_API_URL ||
    rawUrl === `${DESCOPE_API_URL}/`
  );
}

export function descopeClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  projectIdInput: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const managementKey = extractManagementKey(headers);
  const projectId = normalizeProjectId(projectIdInput);
  const combinedBearer = managementKey.startsWith(`${projectId}:`)
    ? managementKey
    : `${projectId}:${managementKey}`;
  const rawSecretPart = managementKey.startsWith(`${projectId}:`)
    ? managementKey.slice(projectId.length + 1)
    : managementKey;
  const secretsToRedact = [combinedBearer, managementKey, rawSecretPart];
  const sanitizeOutput = <T>(value: T): T => transport.sanitize(redactSecret(value, secretsToRedact)) as T;

  const dispatchedWrites = new Set<string>();
  const pendingReadPostBodies = new Map<string, string>();
  let requestSeq = 0;

  const wireRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.set("Authorization", `Bearer ${combinedBearer}`);
    const writeId = outgoingHeaders.get("x-paperclip-write-id");
    if (writeId) {
      outgoingHeaders.delete("x-paperclip-write-id");
      dispatchedWrites.add(writeId);
    }
    const readPostId = outgoingHeaders.get("x-paperclip-read-post-id");
    if (readPostId) {
      outgoingHeaders.delete("x-paperclip-read-post-id");
      const payload = pendingReadPostBodies.get(readPostId) ?? "{}";
      outgoingHeaders.set("Content-Type", "application/json");
      return request(url, { ...init, method: "POST", body: payload, headers: outgoingHeaders });
    }
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: DESCOPE_API_URL,
    headers: { Authorization: `Bearer ${rawSecretPart}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "descope_auth_missing",
        message: "Reconnect Descope to restore its Management Key.",
      },
      invalidEndpoint: {
        code: "descope_invalid_endpoint",
        message: "Unexpected Descope endpoint.",
      },
      deadlineExceeded: {
        code: "descope_deadline_exceeded",
        message: "The Descope request timed out.",
      },
      inputLimit: {
        code: "descope_input_limit",
        message: "The Descope request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "descope_output_limit",
        message: "Descope returned a response larger than 4 MiB.",
      },
      outcomeUnknown: {
        code: "descope_outcome_unknown",
        transportMessage: () => "Descope did not return a result after this write. Inspect state before retrying.",
        serverErrorMessage: "Descope reported an error after this write. Inspect state before retrying.",
        interruptedMessage: "Descope's response was interrupted after this write. Inspect state before retrying.",
        unparseableWriteMessage: "Descope returned an unreadable response after this write. Inspect state before retrying.",
      },
      invalidResponse: {
        code: "descope_invalid_response",
        message: "Descope returned an invalid response.",
      },
      httpError: (status) => {
        if (status === 401) {
          return failure(401, "descope_request_failed", "Descope rejected this Project ID or Management Key.");
        }
        if (status === 403) {
          return failure(
            403,
            "descope_request_failed",
            "Descope denied access. Check the Management Key permissions for this operation.",
          );
        }
        if (status === 404) {
          return failure(404, "descope_request_failed", "Descope could not find the requested resource.");
        }
        if (status === 400 || status === 422) {
          return failure(422, "descope_request_failed", "Descope rejected the request parameters.");
        }
        if (status === 429) {
          return failure(429, "descope_request_failed", "Descope rate-limited this request. Retry shortly.");
        }
        return failure(
          status >= 500 ? 502 : status,
          "descope_request_failed",
          `Descope returned HTTP ${status}.`,
        );
      },
    },
  });

  async function sendReadPost(path: string, body: Record<string, unknown>): Promise<unknown> {
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
      throw failure(413, "descope_input_limit", "The Descope request exceeds 4 MiB.");
    }
    const readPostId = `r_${++requestSeq}`;
    pendingReadPostBodies.set(readPostId, serialized);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { "x-paperclip-read-post-id": readPostId },
      });
      return response.body;
    } finally {
      pendingReadPostBodies.delete(readPostId);
    }
  }

  async function sendWrite(path: string, body: Record<string, unknown>): Promise<unknown> {
    const writeId = `w_${++requestSeq}`;
    try {
      const response = await transport.send({
        path,
        method: "POST",
        jsonBody: body,
        headers: { "x-paperclip-write-id": writeId },
      });
      return response.body;
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 504 &&
        (error.details as Record<string, unknown> | undefined)?.code === "descope_deadline_exceeded" &&
        dispatchedWrites.has(writeId)
      ) {
        throw failure(
          504,
          "descope_outcome_unknown",
          "The Descope write timed out after dispatch. Inspect state before retrying.",
        );
      }
      throw error;
    } finally {
      dispatchedWrites.delete(writeId);
    }
  }

  const probe = async () => {
    const response = await transport.send({ path: "/tenant/all", method: "GET" });
    const tenants = extractRecordList(response.body, "tenants", "id", "tenants");
    return sanitizeOutput({
      ok: true,
      projectId,
      tenantCount: tenants.length,
    });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = descopeOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "descope_unknown_tool", `Unknown Descope tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "descope_invalid_arguments",
        parsed.error.issues[0]?.message ?? "Invalid Descope arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "descope_search_users") {
      const body: Record<string, unknown> = {};
      if (args.text !== undefined) body.text = args.text;
      if (args.emails !== undefined) body.emails = args.emails;
      if (args.tenantIds !== undefined) body.tenantIds = args.tenantIds;
      if (args.roleNames !== undefined) body.roleNames = args.roleNames;
      if (args.limit !== undefined) body.limit = args.limit;
      if (args.page !== undefined) body.page = args.page;
      const raw = await sendReadPost("/user/search", body);
      const users = extractRecordList(raw, "users", "userId", "users").map(u => pick(u, userFields));
      return sanitizeOutput({ count: users.length, users });
    }

    if (name === "descope_get_user") {
      const query: Record<string, unknown> = {};
      if (args.userId !== undefined) query.userId = args.userId;
      if (args.identifier !== undefined) query.identifier = args.identifier;
      const response = await transport.send({ path: "/user", method: "GET", query });
      if (!isRecord(response.body) || !isRecord(response.body.user) || typeof response.body.user.userId !== "string") {
        throw failure(502, "descope_invalid_response", "Descope returned an invalid user payload.");
      }
      return sanitizeOutput({ user: pick(response.body.user, userFields) });
    }

    if (name === "descope_list_tenants") {
      const response = await transport.send({ path: "/tenant/all", method: "GET" });
      const tenants = extractRecordList(response.body, "tenants", "id", "tenants").map(t => pick(t, tenantFields));
      return sanitizeOutput({ count: tenants.length, tenants });
    }

    if (name === "descope_list_roles") {
      const response = await transport.send({ path: "/role/all", method: "GET" });
      const roles = extractRecordList(response.body, "roles", "name", "roles").map(r => pick(r, roleFields));
      return sanitizeOutput({ count: roles.length, roles });
    }

    if (name === "descope_list_permissions") {
      const response = await transport.send({ path: "/permission/all", method: "GET" });
      const permissions = extractRecordList(response.body, "permissions", "name", "permissions").map(p =>
        pick(p, permissionFields),
      );
      return sanitizeOutput({ count: permissions.length, permissions });
    }

    if (name === "descope_create_user") {
      const body: Record<string, unknown> = { identifier: args.loginId };
      if (args.email !== undefined) body.email = args.email;
      if (args.name !== undefined) body.name = args.name;
      if (args.roleNames !== undefined) body.roleNames = args.roleNames;
      if (args.verifiedEmail !== undefined) body.verifiedEmail = args.verifiedEmail;
      const raw = await sendWrite("/user/create", body);
      if (!isRecord(raw) || !isRecord(raw.user) || typeof raw.user.userId !== "string" || !raw.user.userId.trim()) {
        throw failure(
          502,
          "descope_outcome_unknown",
          "Descope returned an incomplete response after creating the user. Inspect state before retrying.",
        );
      }
      return sanitizeOutput({ user: pick(raw.user, userFields) });
    }

    if (name === "descope_create_tenant") {
      const body: Record<string, unknown> = { name: args.name };
      if (args.selfProvisioningDomains !== undefined) body.selfProvisioningDomains = args.selfProvisioningDomains;
      const raw = await sendWrite("/tenant/create", body);
      if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
        throw failure(
          502,
          "descope_outcome_unknown",
          "Descope returned an incomplete response after creating the tenant. Inspect state before retrying.",
        );
      }
      return sanitizeOutput({ id: raw.id, name: args.name });
    }

    throw failure(404, "descope_unknown_tool", `Unknown Descope tool: ${name}`);
  }

  return { probe, invoke };
}
