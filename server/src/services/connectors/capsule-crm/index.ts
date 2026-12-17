import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  CAPSULE_CRM_API_URL,
  CAPSULE_CRM_TOOL_BY_NAME,
  capsuleCrmNumericId,
} from "./catalog.js";
export {
  CAPSULE_CRM_API_URL,
  CAPSULE_CRM_METHOD,
  CAPSULE_CRM_TOOLS,
  capsuleCrmRisk,
  isCapsuleCrmConnection,
  isCurrentCapsuleCrmCatalogEntry,
} from "./catalog.js";

export type CapsuleCrmRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function mapCapsuleCrmError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, `Capsule CRM rejected the API token (HTTP ${status}).`, {
      code: "capsule_crm_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Capsule CRM resource not found.", {
      code: "capsule_crm_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Capsule CRM rate limit exceeded.", {
      code: "capsule_crm_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Capsule CRM rejected the request (HTTP ${status}).`, {
      code: "capsule_crm_bad_request",
    });
  }
  return new HttpError(502, `Capsule CRM returned an upstream server error (HTTP ${status}).`, {
    code: "capsule_crm_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Capsule CRM ${context} returned an unexpected non-object response.`, {
      code: "capsule_crm_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertNestedArray(body: unknown, key: string, context: string): unknown[] {
  const obj = assertObject(body, context);
  if (!Array.isArray(obj[key])) {
    throw new HttpError(502, `Capsule CRM ${context} is missing array field '${key}'.`, {
      code: "capsule_crm_invalid_response",
    });
  }
  return obj[key] as unknown[];
}

function assertNestedObject(
  body: unknown,
  key: string,
  context: string,
): Record<string, unknown> {
  const obj = assertObject(body, context);
  return assertObject(obj[key], `${context}.${key}`);
}

export function capsuleCrmClient(
  headers: Record<string, string>,
  request: CapsuleCrmRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CAPSULE_CRM_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "capsule_crm_credential_missing",
        message: "Capsule CRM connection is missing a valid Bearer API token.",
      },
      invalidEndpoint: {
        code: "capsule_crm_invalid_endpoint",
        message: "Capsule CRM request path escaped the pinned api.capsulecrm.com/api/v2 endpoint.",
      },
      deadlineExceeded: {
        code: "capsule_crm_deadline_exceeded",
        message: "Capsule CRM request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "capsule_crm_input_limit",
        message: "Capsule CRM request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "capsule_crm_output_limit",
        message: "Capsule CRM response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "capsule_crm_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Capsule CRM write outcome is unknown after a transport error. Inspect capsule_crm_list_parties or capsule_crm_list_tasks before retrying."
            : "Capsule CRM request failed due to a network transport error.",
        serverErrorMessage:
          "Capsule CRM returned a 5xx response during a write. Inspect capsule_crm_list_parties or capsule_crm_list_tasks before retrying.",
        interruptedMessage:
          "Capsule CRM write response was interrupted before completion. Inspect capsule_crm_list_parties or capsule_crm_list_tasks before retrying.",
        unparseableWriteMessage:
          "Capsule CRM write returned an unparseable response. Inspect capsule_crm_list_parties or capsule_crm_list_tasks before retrying.",
      },
      invalidResponse: {
        code: "capsule_crm_invalid_response",
        message: "Capsule CRM returned an invalid JSON response.",
      },
      httpError: mapCapsuleCrmError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/users/current", method: "GET" });
      const user = assertNestedObject(res.body, "user", "probe");
      return transport.sanitize({
        ok: true,
        userId: user.id ?? null,
        username: typeof user.username === "string" ? user.username : null,
        name: typeof user.name === "string" ? user.name : null,
      });
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = CAPSULE_CRM_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Capsule CRM tool: ${toolName}`, {
          code: "capsule_crm_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new HttpError(
          400,
          `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          { code: "capsule_crm_invalid_arguments" },
        );
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "capsule_crm_get_current_user": {
          const res = await transport.send({ path: "/users/current", method: "GET" });
          const user = assertNestedObject(res.body, "user", "get_current_user");
          return transport.sanitize({ user });
        }
        case "capsule_crm_list_parties": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.perPage = input.perPage;
          const res = await transport.send({ path: "/parties", method: "GET", query });
          const parties = assertNestedArray(res.body, "parties", "list_parties");
          return transport.sanitize({ parties, count: parties.length });
        }
        case "capsule_crm_search_parties": {
          const query: Record<string, unknown> = { q: input.query };
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.perPage = input.perPage;
          const res = await transport.send({ path: "/parties/search", method: "GET", query });
          const parties = assertNestedArray(res.body, "parties", "search_parties");
          return transport.sanitize({ parties, count: parties.length });
        }
        case "capsule_crm_get_party": {
          const res = await transport.send({ path: `/parties/${input.partyId}`, method: "GET" });
          const party = assertNestedObject(res.body, "party", "get_party");
          return transport.sanitize({ party });
        }
        case "capsule_crm_list_opportunities": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.perPage = input.perPage;
          const res = await transport.send({ path: "/opportunities", method: "GET", query });
          const opportunities = assertNestedArray(res.body, "opportunities", "list_opportunities");
          return transport.sanitize({ opportunities, count: opportunities.length });
        }
        case "capsule_crm_list_tasks": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.perPage = input.perPage;
          const res = await transport.send({ path: "/tasks", method: "GET", query });
          const tasks = assertNestedArray(res.body, "tasks", "list_tasks");
          return transport.sanitize({ tasks, count: tasks.length });
        }
        case "capsule_crm_list_projects": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.perPage = input.perPage;
          const res = await transport.send({ path: "/kases", method: "GET", query });
          const projects = assertNestedArray(res.body, "kases", "list_projects");
          return transport.sanitize({ projects, count: projects.length });
        }
        case "capsule_crm_create_party": {
          const partyType = String(input.type);
          if (partyType === "person" && !input.firstName && !input.lastName) {
            throw new HttpError(400, "Person party requires firstName or lastName.", {
              code: "capsule_crm_invalid_arguments",
            });
          }
          if (partyType === "organisation" && !input.name) {
            throw new HttpError(400, "Organisation party requires name.", {
              code: "capsule_crm_invalid_arguments",
            });
          }
          const partyPayload: Record<string, unknown> = { type: partyType };
          if (input.firstName !== undefined) partyPayload.firstName = input.firstName;
          if (input.lastName !== undefined) partyPayload.lastName = input.lastName;
          if (input.name !== undefined) partyPayload.name = input.name;
          if (input.jobTitle !== undefined) partyPayload.jobTitle = input.jobTitle;
          if (input.about !== undefined) partyPayload.about = input.about;
          if (input.email !== undefined) partyPayload.emailAddresses = [{ address: input.email }];
          if (input.phone !== undefined) partyPayload.phoneNumbers = [{ number: input.phone }];
          const res = await transport.send({
            path: "/parties",
            method: "POST",
            jsonBody: { party: partyPayload },
          });
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const created =
            obj?.party && typeof obj.party === "object" && !Array.isArray(obj.party)
              ? (obj.party as Record<string, unknown>)
              : null;
          const rawId = created?.id;
          const idStr = typeof rawId === "number" || typeof rawId === "string" ? String(rawId) : "";
          if (!created || !capsuleCrmNumericId.safeParse(idStr).success) {
            throw new HttpError(
              502,
              "Capsule CRM create_party returned an unconfirmed 2xx response; inspect capsule_crm_list_parties before retrying.",
              { code: "capsule_crm_outcome_unknown" },
            );
          }
          return transport.sanitize({ party: created });
        }
        case "capsule_crm_create_task": {
          const taskPayload: Record<string, unknown> = {
            description: String(input.description),
          };
          if (input.detail !== undefined) taskPayload.detail = input.detail;
          if (input.dueOn !== undefined) taskPayload.dueOn = input.dueOn;
          if (input.partyId !== undefined) taskPayload.party = { id: Number(input.partyId) };
          if (input.opportunityId !== undefined) {
            taskPayload.opportunity = { id: Number(input.opportunityId) };
          }
          if (input.projectId !== undefined) taskPayload.kase = { id: Number(input.projectId) };
          const res = await transport.send({
            path: "/tasks",
            method: "POST",
            jsonBody: { task: taskPayload },
          });
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const created =
            obj?.task && typeof obj.task === "object" && !Array.isArray(obj.task)
              ? (obj.task as Record<string, unknown>)
              : null;
          const rawId = created?.id;
          const idStr = typeof rawId === "number" || typeof rawId === "string" ? String(rawId) : "";
          if (!created || !capsuleCrmNumericId.safeParse(idStr).success) {
            throw new HttpError(
              502,
              "Capsule CRM create_task returned an unconfirmed 2xx response; inspect capsule_crm_list_tasks before retrying.",
              { code: "capsule_crm_outcome_unknown" },
            );
          }
          return transport.sanitize({ task: created });
        }
        default:
          throw new HttpError(404, `Unknown Capsule CRM tool: ${toolName}`, {
            code: "capsule_crm_unknown_tool",
          });
      }
    },
  };
}
