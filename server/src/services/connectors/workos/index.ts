import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  isCurrentWorkosCatalogEntry,
  isWorkosConnection,
  WORKOS_API_URL,
  WORKOS_METHOD,
  WORKOS_TOOLS,
  workosOperations,
  workosRisk,
} from "./catalog.js";

export {
  isCurrentWorkosCatalogEntry,
  isWorkosConnection,
  WORKOS_API_URL,
  WORKOS_METHOD,
  WORKOS_TOOLS,
  workosRisk,
};

const MAX_BYTES = 4 * 1024 * 1024;

export type WorkosRequest = GovernedRestRequest;

function failure(status: number, code: string, message: string) {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function requireDataArray(data: Record<string, unknown>, label: string): unknown[] {
  if (!Array.isArray(data.data)) {
    throw failure(502, "workos_invalid_response", `Invalid WorkOS ${label} list.`);
  }
  return data.data;
}

function extractListMetadata(data: Record<string, unknown>) {
  const meta = record(data.list_metadata ?? data.listMetadata);
  return {
    before: typeof meta.before === "string" ? meta.before : null,
    after: typeof meta.after === "string" ? meta.after : null,
  };
}

function summarizeOrganization(value: unknown) {
  const org = record(value);
  return {
    id: org.id ?? null,
    name: org.name ?? null,
    externalId: org.external_id ?? null,
    domains: Array.isArray(org.domains)
      ? org.domains.map((d) => {
          const dom = record(d);
          return { id: dom.id ?? null, domain: dom.domain ?? null, state: dom.state ?? null };
        })
      : [],
    metadata: record(org.metadata),
    createdAt: org.created_at ?? null,
    updatedAt: org.updated_at ?? null,
  };
}

function summarizeUser(value: unknown) {
  const user = record(value);
  return {
    id: user.id ?? null,
    email: user.email ?? null,
    firstName: user.first_name ?? null,
    lastName: user.last_name ?? null,
    emailVerified: typeof user.email_verified === "boolean" ? user.email_verified : null,
    externalId: user.external_id ?? null,
    lastSignInAt: user.last_sign_in_at ?? null,
    createdAt: user.created_at ?? null,
    updatedAt: user.updated_at ?? null,
  };
}

function summarizeConnection(value: unknown) {
  const conn = record(value);
  return {
    id: conn.id ?? null,
    name: conn.name ?? null,
    organizationId: conn.organization_id ?? null,
    connectionType: conn.connection_type ?? null,
    state: conn.state ?? null,
    domains: Array.isArray(conn.domains) ? conn.domains : [],
    createdAt: conn.created_at ?? null,
  };
}

function summarizeDirectory(value: unknown) {
  const dir = record(value);
  return {
    id: dir.id ?? null,
    name: dir.name ?? null,
    organizationId: dir.organization_id ?? null,
    domain: dir.domain ?? null,
    type: dir.type ?? null,
    state: dir.state ?? null,
    createdAt: dir.created_at ?? null,
  };
}

function summarizeInvitation(value: unknown) {
  const inv = record(value);
  return {
    id: inv.id ?? null,
    email: inv.email ?? null,
    state: inv.state ?? null,
    organizationId: inv.organization_id ?? null,
    expiresAt: inv.expires_at ?? null,
    createdAt: inv.created_at ?? null,
  };
}

export function workosClient(
  headers: Record<string, string>,
  request: WorkosRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: WORKOS_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "workos_credential_missing",
        message: "Reconnect WorkOS to restore its API key.",
      },
      invalidEndpoint: { code: "workos_invalid_endpoint", message: "Unexpected WorkOS endpoint." },
      deadlineExceeded: {
        code: "workos_deadline_exceeded",
        message: "The WorkOS request timed out. Inspect resource state before retrying a write.",
      },
      inputLimit: { code: "workos_input_limit", message: "The WorkOS request exceeds 4 MiB." },
      outputLimit: { code: "workos_output_limit", message: "WorkOS's response exceeded 4 MiB. Request a smaller page." },
      outcomeUnknown: {
        code: "workos_outcome_unknown",
        transportMessage: () => "WorkOS did not return a result. Inspect resource state before retrying a write.",
        serverErrorMessage: "WorkOS reported a server error after this write. Inspect resource state before retrying.",
        interruptedMessage: "WorkOS's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "WorkOS returned an unreadable response after the write was submitted. Inspect state before retrying.",
      },
      invalidResponse: { code: "workos_invalid_response", message: "WorkOS returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "workos_request_failed",
          status === 401 || status === 403
            ? "WorkOS denied access. Verify your environment API key and reconnect."
            : status === 429
              ? "WorkOS rate limited this request. Wait before retrying."
              : status === 404
                ? "WorkOS could not find the requested organization, user, or resource."
                : "WorkOS could not complete this operation. Check the arguments before retrying.",
        );
      },
    },
  });

  async function send(
    path: string,
    method: "GET" | "POST" | "PUT" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function probe() {
    const data = record(await send("/organizations", "GET", undefined, { limit: 1 }));
    const orgs = requireDataArray(data, "organization");
    return transport.sanitize({
      organizationCountSampled: orgs.length,
    });
  }

  async function invoke(name: string, parameters: Record<string, unknown>) {
    const operation = workosOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "workos_tool_not_found", "WorkOS action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "workos_arguments_invalid", "Invalid WorkOS action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "workos_list_organizations": {
        const params = new URLSearchParams();
        params.set("limit", String(args.limit ?? 20));
        if (typeof args.before === "string") params.set("before", args.before);
        if (typeof args.after === "string") params.set("after", args.after);
        if (typeof args.order === "string") params.set("order", args.order);
        if (Array.isArray(args.domains)) {
          for (const d of args.domains) params.append("domains", String(d));
        }
        const data = record(await send(`/organizations?${params.toString()}`));
        result = {
          organizations: requireDataArray(data, "organization").map(summarizeOrganization),
          listMetadata: extractListMetadata(data),
        };
        break;
      }
      case "workos_get_organization": {
        const id = encodeURIComponent(String(args.organizationId));
        result = summarizeOrganization(await send(`/organizations/${id}`));
        break;
      }
      case "workos_list_users": {
        const data = record(
          await send("/user_management/users", "GET", undefined, {
            email: args.email,
            organization_id: args.organizationId,
            limit: args.limit ?? 20,
            before: args.before,
            after: args.after,
            order: args.order,
          }),
        );
        result = {
          users: requireDataArray(data, "user").map(summarizeUser),
          listMetadata: extractListMetadata(data),
        };
        break;
      }
      case "workos_get_user": {
        const id = encodeURIComponent(String(args.userId));
        result = summarizeUser(await send(`/user_management/users/${id}`));
        break;
      }
      case "workos_list_connections": {
        const data = record(
          await send("/connections", "GET", undefined, {
            organization_id: args.organizationId,
            domain: args.domain,
            connection_type: args.connectionType,
            limit: args.limit ?? 20,
            before: args.before,
            after: args.after,
            order: args.order,
          }),
        );
        result = {
          connections: requireDataArray(data, "connection").map(summarizeConnection),
          listMetadata: extractListMetadata(data),
        };
        break;
      }
      case "workos_list_directories": {
        const data = record(
          await send("/directories", "GET", undefined, {
            organization_id: args.organizationId,
            domain: args.domain,
            search: args.search,
            limit: args.limit ?? 20,
            before: args.before,
            after: args.after,
            order: args.order,
          }),
        );
        result = {
          directories: requireDataArray(data, "directory").map(summarizeDirectory),
          listMetadata: extractListMetadata(data),
        };
        break;
      }
      case "workos_create_organization": {
        const payload: Record<string, unknown> = { name: args.name };
        if (Array.isArray(args.domainData)) payload.domain_data = args.domainData;
        if (typeof args.externalId === "string") payload.external_id = args.externalId;
        result = summarizeOrganization(await send("/organizations", "POST", payload));
        break;
      }
      case "workos_update_organization": {
        const id = encodeURIComponent(String(args.organizationId));
        const payload: Record<string, unknown> = {};
        if (typeof args.name === "string") payload.name = args.name;
        if (Array.isArray(args.domainData)) payload.domain_data = args.domainData;
        if (typeof args.externalId === "string") payload.external_id = args.externalId;
        result = summarizeOrganization(await send(`/organizations/${id}`, "PUT", payload));
        break;
      }
      case "workos_send_invitation": {
        const payload: Record<string, unknown> = { email: args.email };
        if (typeof args.organizationId === "string") payload.organization_id = args.organizationId;
        if (typeof args.roleSlug === "string") payload.role_slug = args.roleSlug;
        if (typeof args.expiresInDays === "number") payload.expires_in_days = args.expiresInDays;
        result = summarizeInvitation(await send("/user_management/invitations", "POST", payload));
        break;
      }
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
