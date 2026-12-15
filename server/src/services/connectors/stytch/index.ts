import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import {
  STYTCH_API_URL,
  STYTCH_TEST_API_URL,
  STYTCH_TOOLS,
  isCurrentStytchCatalogEntry,
  isStytchConnection,
  stytchOperations,
  stytchProjectIdSchema,
  stytchRisk,
} from "./catalog.js";

export {
  STYTCH_API_URL,
  STYTCH_METHOD,
  STYTCH_TEST_API_URL,
  STYTCH_TOOLS,
  isCurrentStytchCatalogEntry,
  isStytchConnection,
  stytchOperations,
  stytchProjectIdSchema,
  stytchRisk,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const READ_POST_ID_HEADER = "x-paperclip-stytch-read-post-id";
const WRITE_ID_HEADER = "x-paperclip-stytch-write-id";

function failure(status: number, code: string, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...details });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function summarizeOrganization(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    organizationId: raw.organization_id,
    organizationName: typeof raw.organization_name === "string" ? raw.organization_name : null,
    organizationSlug: typeof raw.organization_slug === "string" ? raw.organization_slug : null,
    organizationExternalId: typeof raw.organization_external_id === "string" ? raw.organization_external_id : null,
    authMethods: typeof raw.auth_methods === "string" ? raw.auth_methods : null,
    mfaPolicy: typeof raw.mfa_policy === "string" ? raw.mfa_policy : null,
    emailAllowedDomains: stringList(raw.email_allowed_domains),
    createdAt: typeof raw.created_at === "string" ? raw.created_at : null,
    updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
  };
}

function summarizeMember(raw: Record<string, unknown>): Record<string, unknown> {
  const roles = Array.isArray(raw.roles)
    ? raw.roles
      .map((entry) => {
        const obj = record(entry);
        return typeof obj?.role_id === "string" ? obj.role_id : null;
      })
      .filter((id): id is string => id !== null)
    : [];
  return {
    memberId: raw.member_id,
    organizationId: typeof raw.organization_id === "string" ? raw.organization_id : null,
    emailAddress: typeof raw.email_address === "string" ? raw.email_address : null,
    name: typeof raw.name === "string" ? raw.name : null,
    status: typeof raw.status === "string" ? raw.status : null,
    emailAddressVerified: Boolean(raw.email_address_verified),
    isAdmin: Boolean(raw.is_admin),
    roles,
    createdAt: typeof raw.created_at === "string" ? raw.created_at : null,
    updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
  };
}

function requireKeyedList(value: unknown, keyField: string, message: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw failure(502, "stytch_invalid_response", message);
  return value.map((item) => {
    const obj = record(item);
    if (!obj || typeof obj[keyField] !== "string" || !String(obj[keyField]).trim()) {
      throw failure(502, "stytch_invalid_response", message);
    }
    return obj;
  });
}

function resolveBaseUrl(projectId: string): string {
  return projectId.toLowerCase().startsWith("project-test-") ? STYTCH_TEST_API_URL : STYTCH_API_URL;
}

function redactSecrets(text: string, secret: string, basicToken: string): string {
  let out = text;
  if (secret) out = out.split(secret).join("[REDACTED]");
  if (basicToken) out = out.split(basicToken).join("[REDACTED]");
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]");
  return out;
}

function redactValue(value: unknown, secret: string, basicToken: string): unknown {
  if (typeof value === "string") return redactSecrets(value, secret, basicToken);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secret, basicToken));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactSecrets(k, secret, basicToken)] = redactValue(v, secret, basicToken);
    }
    return out;
  }
  return value;
}

export function stytchClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  projectIdInput?: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const parsedProject = stytchProjectIdSchema.safeParse(projectIdInput);
  if (!parsedProject.success) {
    throw failure(422, "stytch_config_invalid", "Stytch projectId must start with project-test- or project-live-.");
  }
  const projectId = parsedProject.data;
  const baseUrl = resolveBaseUrl(projectId);

  const { token: secret } = extractBearerAuthorization(headers, {
    code: "stytch_credential_missing",
    message: "Stytch secret key is missing or invalid.",
  });
  const basicToken = Buffer.from(`${projectId}:${secret}`).toString("base64");
  const pendingReadPostBodies = new Map<string, string>();
  const dispatchedWrites = new Set<string>();

  const wireRequest = (url: string, init: RequestInit): Promise<Response> => {
    const outHeaders = new Headers(init.headers);
    outHeaders.set("Authorization", `Basic ${basicToken}`);

    const readPostId = outHeaders.get(READ_POST_ID_HEADER);
    if (readPostId) {
      outHeaders.delete(READ_POST_ID_HEADER);
      const body = pendingReadPostBodies.get(readPostId) ?? "{}";
      pendingReadPostBodies.delete(readPostId);
      outHeaders.set("Content-Type", "application/json");
      return request(url, { ...init, method: "POST", body, headers: outHeaders });
    }

    const writeId = outHeaders.get(WRITE_ID_HEADER);
    if (writeId) {
      outHeaders.delete(WRITE_ID_HEADER);
      dispatchedWrites.add(writeId);
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl,
    headers: { Authorization: `Bearer ${secret}` },
    maxBytes: MAX_BYTES,
    request: wireRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "stytch_credential_missing",
        message: "Stytch secret key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "stytch_invalid_endpoint",
        message: "Stytch request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "stytch_deadline_exceeded",
        message: "Stytch request timed out before completing.",
      },
      inputLimit: {
        code: "stytch_input_limit",
        message: "Stytch request body exceeds the 4 MiB limit.",
      },
      outputLimit: {
        code: "stytch_output_limit",
        message: "Stytch response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "stytch_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Stytch write request failed after dispatch; inspect organizations or members before retrying."
            : "Stytch request failed due to a network error.",
        serverErrorMessage: "Stytch returned a server error after dispatch; inspect organizations or members before retrying.",
        interruptedMessage: "Stytch write response was interrupted; inspect organizations or members before retrying.",
        unparseableWriteMessage: "Stytch returned an unparseable response for a write request.",
      },
      invalidResponse: {
        code: "stytch_invalid_response",
        message: "Stytch returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401) return failure(401, "stytch_unauthorized", "Stytch rejected the project ID or secret.");
        if (status === 403) return failure(403, "stytch_forbidden", "Stytch denied access to this B2B resource.");
        if (status === 404) return failure(404, "stytch_not_found", "Stytch resource not found.");
        if (status === 400 || status === 422) return failure(422, "stytch_arguments_invalid", "Stytch rejected the request arguments.");
        if (status === 429) return failure(429, "stytch_rate_limited", "Stytch rate limit exceeded.");
        return failure(502, "stytch_request_failed", `Stytch request failed (${status}).`);
      },
    },
  });

  function sanitizeError(error: unknown, writeId?: string): never {
    if (error instanceof HttpError) {
      const details = record(error.details) ?? {};
      const code = typeof details.code === "string" ? details.code : "stytch_request_failed";
      if (writeId && error.status === 504 && code === "stytch_deadline_exceeded" && dispatchedWrites.has(writeId)) {
        throw failure(
          504,
          "stytch_outcome_unknown",
          "Stytch write request timed out after dispatch; inspect organizations or members before retrying.",
        );
      }
      const safeMessage = String(transport.sanitize(redactSecrets(error.message, secret, basicToken)));
      throw failure(error.status, code, safeMessage);
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    throw failure(502, "stytch_request_failed", String(transport.sanitize(redactSecrets(rawMessage, secret, basicToken))));
  }

  async function sendReadGet(path: string): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({ path, method: "GET" });
      const data = record(response.body);
      if (!data) throw failure(502, "stytch_invalid_response", "Stytch returned a non-object payload.");
      return record(transport.sanitize(redactValue(data, secret, basicToken))) ?? data;
    } catch (error) {
      sanitizeError(error);
    }
  }

  async function sendReadPost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized, "utf8") > MAX_BYTES) {
      throw failure(413, "stytch_input_limit", "Stytch search request exceeds the 4 MiB limit.");
    }
    const readPostId = randomUUID();
    pendingReadPostBodies.set(readPostId, serialized);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { [READ_POST_ID_HEADER]: readPostId },
      });
      const data = record(response.body);
      if (!data) throw failure(502, "stytch_invalid_response", "Stytch returned a non-object payload.");
      return record(transport.sanitize(redactValue(data, secret, basicToken))) ?? data;
    } catch (error) {
      pendingReadPostBodies.delete(readPostId);
      sanitizeError(error);
    }
  }

  async function sendWritePost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const writeId = randomUUID();
    try {
      const response = await transport.send({
        path,
        method: "POST",
        jsonBody: body,
        headers: { [WRITE_ID_HEADER]: writeId },
      });
      const data = record(response.body);
      if (!data) {
        throw failure(
          502,
          "stytch_outcome_unknown",
          "Stytch write returned a non-object 2xx payload; inspect organizations or members before retrying.",
        );
      }
      return record(transport.sanitize(redactValue(data, secret, basicToken))) ?? data;
    } catch (error) {
      sanitizeError(error, writeId);
    }
  }

  async function probe() {
    const data = await sendReadPost("/v1/b2b/organizations/search", { limit: 1 });
    if (!Array.isArray(data.organizations)) {
      throw failure(502, "stytch_invalid_response", "Stytch organizations probe returned an unexpected payload.");
    }
    return { ok: true, environment: baseUrl === STYTCH_TEST_API_URL ? "test" : "live" };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = stytchOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "stytch_tool_not_found", `Unknown Stytch tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "stytch_arguments_invalid", "Invalid Stytch action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "stytch_search_organizations": {
        const body: Record<string, unknown> = { limit: args.limit ?? 20 };
        if (args.cursor) body.cursor = args.cursor;
        const data = await sendReadPost("/v1/b2b/organizations/search", body);
        const meta = record(data.results_metadata);
        return {
          total: typeof meta?.total === "number" ? meta.total : null,
          nextCursor: typeof meta?.next_cursor === "string" ? meta.next_cursor : null,
          organizations: requireKeyedList(
            data.organizations,
            "organization_id",
            "Stytch returned an invalid organization entry.",
          ).map(summarizeOrganization),
        };
      }

      case "stytch_get_organization": {
        const orgId = encodeURIComponent(args.organizationId as string);
        const data = await sendReadGet(`/v1/b2b/organizations/${orgId}`);
        const org = record(data.organization);
        if (!org || typeof org.organization_id !== "string") {
          throw failure(502, "stytch_invalid_response", "Stytch returned an unexpected organization payload.");
        }
        return summarizeOrganization(org);
      }

      case "stytch_search_members": {
        const body: Record<string, unknown> = {
          organization_ids: args.organizationIds,
          limit: args.limit ?? 20,
        };
        if (args.cursor) body.cursor = args.cursor;
        const data = await sendReadPost("/v1/b2b/organizations/members/search", body);
        const meta = record(data.results_metadata);
        return {
          total: typeof meta?.total === "number" ? meta.total : null,
          nextCursor: typeof meta?.next_cursor === "string" ? meta.next_cursor : null,
          members: requireKeyedList(
            data.members,
            "member_id",
            "Stytch returned an invalid member entry.",
          ).map(summarizeMember),
        };
      }

      case "stytch_get_member": {
        const orgId = encodeURIComponent(args.organizationId as string);
        const memberId = encodeURIComponent(args.memberId as string);
        const data = await sendReadGet(`/v1/b2b/organizations/${orgId}/members/${memberId}`);
        const member = record(data.member);
        if (!member || typeof member.member_id !== "string") {
          throw failure(502, "stytch_invalid_response", "Stytch returned an unexpected member payload.");
        }
        return summarizeMember(member);
      }

      case "stytch_create_organization": {
        const body: Record<string, unknown> = { organization_name: args.organizationName };
        if (args.organizationSlug) body.organization_slug = args.organizationSlug;
        if (args.organizationExternalId) body.organization_external_id = args.organizationExternalId;
        if (args.emailAllowedDomains) body.email_allowed_domains = args.emailAllowedDomains;
        const data = await sendWritePost("/v1/b2b/organizations", body);
        const org = record(data.organization);
        if (!org || typeof org.organization_id !== "string") {
          throw failure(
            502,
            "stytch_outcome_unknown",
            "Stytch create organization returned an unexpected 2xx payload; inspect organizations before retrying.",
          );
        }
        return summarizeOrganization(org);
      }

      case "stytch_create_member": {
        const orgId = encodeURIComponent(args.organizationId as string);
        const body: Record<string, unknown> = { email_address: args.emailAddress };
        if (args.name) body.name = args.name;
        if (args.roles) body.roles = args.roles;
        const data = await sendWritePost(`/v1/b2b/organizations/${orgId}/members`, body);
        const member = record(data.member);
        if (!member || typeof member.member_id !== "string") {
          throw failure(
            502,
            "stytch_outcome_unknown",
            "Stytch create member returned an unexpected 2xx payload; inspect organization members before retrying.",
          );
        }
        return summarizeMember(member);
      }

      default:
        throw failure(404, "stytch_tool_not_found", `Unknown Stytch tool: ${name}`);
    }
  }

  return { probe, invoke };
}
