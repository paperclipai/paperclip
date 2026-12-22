import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { CLERK_API_URL, clerkOperations } from "./catalog.js";
export {
  CLERK_API_URL,
  CLERK_METHOD,
  CLERK_TOOLS,
  clerkRisk,
  isClerkConnection,
  isCurrentClerkCatalogEntry,
} from "./catalog.js";

export type ClerkRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const instanceFields = [
  "id",
  "object",
  "environment_type",
  "allowed_origins",
  "allowed_subdomains",
  "subdomain_allowlist_enabled",
  "workspace_id",
  "max_allowed_users",
];
const domainFields = [
  "id",
  "object",
  "name",
  "is_satellite",
  "is_provider_domain",
  "frontend_api_url",
  "accounts_portal_url",
  "development_origin",
  "created_at",
  "updated_at",
];
const userFields = [
  "id",
  "object",
  "username",
  "first_name",
  "last_name",
  "primary_email_address_id",
  "banned",
  "locked",
  "created_at",
  "updated_at",
  "last_sign_in_at",
];

function pickUser(value: unknown): Record<string, unknown> {
  const user = record(value);
  const picked = pick(user, userFields);
  const primaryId = typeof user.primary_email_address_id === "string" ? user.primary_email_address_id : null;
  let primaryEmail: string | null = null;
  if (primaryId && Array.isArray(user.email_addresses)) {
    for (const entry of user.email_addresses) {
      const emailObj = record(entry);
      if (emailObj.id === primaryId && typeof emailObj.email_address === "string") {
        primaryEmail = emailObj.email_address;
        break;
      }
    }
  }
  return { ...picked, primary_email_address: primaryEmail };
}
const invitationFields = [
  "id",
  "object",
  "email_address",
  "status",
  "url",
  "revoked",
  "created_at",
  "updated_at",
  "expires_at",
];
const orgFields = [
  "id",
  "object",
  "name",
  "slug",
  "members_count",
  "max_allowed_memberships",
  "created_at",
  "updated_at",
];

export function clerkClient(
  headers: Record<string, string>,
  request: ClerkRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CLERK_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "clerk_credential_missing",
        message: "Reconnect Clerk with a valid Clerk Secret Key (sk_test_... or sk_live_...).",
      },
      invalidEndpoint: { code: "clerk_invalid_endpoint", message: "Unexpected Clerk endpoint." },
      deadlineExceeded: { code: "clerk_deadline_exceeded", message: "The Clerk request timed out." },
      inputLimit: { code: "clerk_input_limit", message: "The Clerk request exceeds 4 MiB." },
      outputLimit: { code: "clerk_output_limit", message: "Clerk's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "clerk_outcome_unknown",
        transportMessage: () => "Clerk did not return a result. Inspect invitations or users before retrying.",
        serverErrorMessage: "Clerk reported an error after this write. Inspect state before retrying.",
        interruptedMessage: "Clerk's response was interrupted.",
        unparseableWriteMessage: "Clerk returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "clerk_invalid_response", message: "Clerk returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "clerk_request_failed",
          status === 401 || status === 403
            ? "Clerk denied access. Verify your Clerk Secret Key and instance feature settings."
            : status === 429
              ? "Clerk rate limited this request. Wait before retrying."
              : status === 404
                ? "Requested Clerk user or resource was not found."
                : "Clerk could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const res = await transport.send({ path: "/instance", method: "GET" });
    const inst = record(res.body);
    if (typeof inst.id !== "string" || !inst.id) {
      throw failure(502, "clerk_invalid_response", "Clerk did not return a valid instance payload.");
    }
    return sanitize(pick(inst, instanceFields));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = clerkOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "clerk_tool_not_found", "Clerk action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) throw failure(422, "clerk_arguments_invalid", "Invalid Clerk action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "clerk_get_instance": {
        const res = await transport.send({ path: "/instance", method: "GET" });
        const inst = record(res.body);
        if (typeof inst.id !== "string" || !inst.id) {
          throw failure(502, "clerk_invalid_response", "Clerk did not return a valid instance payload.");
        }
        result = pick(inst, instanceFields);
        break;
      }
      case "clerk_list_domains": {
        const res = await transport.send({ path: "/domains", method: "GET" });
        const body = record(res.body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "clerk_invalid_response", "Clerk returned a non-array domains payload.");
        }
        result = {
          domains: body.data.map((d) => pick(d, domainFields)),
          totalCount: typeof body.total_count === "number" ? body.total_count : body.data.length,
        };
        break;
      }
      case "clerk_count_users": {
        const res = await transport.send({
          path: "/users/count",
          method: "GET",
          query: args.query ? { query: args.query } : undefined,
        });
        const body = record(res.body);
        if (typeof body.total_count !== "number") {
          throw failure(502, "clerk_invalid_response", "Clerk did not return a numeric user count.");
        }
        result = { totalCount: body.total_count };
        break;
      }
      case "clerk_list_users": {
        const query: Record<string, unknown> = {
          limit: args.limit ?? 20,
          offset: args.offset ?? 0,
        };
        if (typeof args.query === "string") query.query = args.query;
        if (typeof args.orderBy === "string") query.order_by = args.orderBy;
        const res = await transport.send({ path: "/users", method: "GET", query });
        if (!Array.isArray(res.body)) {
          throw failure(502, "clerk_invalid_response", "Clerk returned a non-array users payload.");
        }
        result = {
          users: res.body.map((u) => pickUser(u)),
          count: res.body.length,
        };
        break;
      }
      case "clerk_get_user": {
        const userId = String(args.userId);
        const res = await transport.send({ path: `/users/${encodeURIComponent(userId)}`, method: "GET" });
        const user = record(res.body);
        if (typeof user.id !== "string" || !user.id) {
          throw failure(502, "clerk_invalid_response", "Clerk did not return a valid user object.");
        }
        result = pickUser(user);
        break;
      }
      case "clerk_list_invitations": {
        const query: Record<string, unknown> = {
          limit: args.limit ?? 20,
          offset: args.offset ?? 0,
        };
        if (typeof args.status === "string") query.status = args.status;
        const res = await transport.send({ path: "/invitations", method: "GET", query });
        if (!Array.isArray(res.body)) {
          throw failure(502, "clerk_invalid_response", "Clerk returned a non-array invitations payload.");
        }
        result = {
          invitations: res.body.map((inv) => pick(inv, invitationFields)),
          count: res.body.length,
        };
        break;
      }
      case "clerk_list_organizations": {
        const query: Record<string, unknown> = {
          limit: args.limit ?? 20,
          offset: args.offset ?? 0,
        };
        if (typeof args.query === "string") query.query = args.query;
        const res = await transport.send({ path: "/organizations", method: "GET", query });
        const body = record(res.body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "clerk_invalid_response", "Clerk returned a non-array organizations payload.");
        }
        result = {
          organizations: body.data.map((o) => pick(o, orgFields)),
          totalCount: typeof body.total_count === "number" ? body.total_count : body.data.length,
        };
        break;
      }
      case "clerk_create_invitation": {
        const jsonBody: Record<string, unknown> = {
          email_address: args.emailAddress,
        };
        if (typeof args.redirectUrl === "string") jsonBody.redirect_url = args.redirectUrl;
        if (typeof args.notify === "boolean") jsonBody.notify = args.notify;
        if (typeof args.ignoreExisting === "boolean") jsonBody.ignore_existing = args.ignoreExisting;
        const res = await transport.send({ path: "/invitations", method: "POST", jsonBody });
        const inv = record(res.body);
        if (typeof inv.id !== "string" || !inv.id) {
          throw failure(502, "clerk_outcome_unknown", "Clerk returned an incomplete invitation response. Inspect invitations with clerk_list_invitations before retrying.");
        }
        result = pick(inv, invitationFields);
        break;
      }
      default:
        throw failure(404, "clerk_tool_not_found", "Clerk action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
