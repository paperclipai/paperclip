import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { HUBSPOT_API_URL, hubspotOperations } from "./catalog.js";
export { HUBSPOT_API_URL, HUBSPOT_METHOD, HUBSPOT_TOOLS, hubspotRisk, isCurrentHubspotCatalogEntry, isHubspotConnection } from "./catalog.js";

export type HubspotRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const accountFields = ["portalId", "accountType", "timeZone", "companyCurrency", "uiDomain", "dataHostingLocation"];
const crmObjectFields = ["id", "properties", "createdAt", "updatedAt", "archived"];
const DEFAULT_CONTACT_PROPERTIES = ["email", "firstname", "lastname", "company", "phone", "jobtitle"];
const DEFAULT_COMPANY_PROPERTIES = ["name", "domain", "industry", "city", "phone"];
const DEFAULT_DEAL_PROPERTIES = ["dealname", "dealstage", "pipeline", "amount", "closedate"];

const NOTE_ASSOCIATION_TYPES = {
  contact: 202,
  company: 190,
  deal: 214,
} as const;

function asResults(value: Record<string, unknown>): unknown[] {
  if (!Array.isArray(value.results)) {
    throw failure(502, "hubspot_invalid_response", "HubSpot returned an invalid CRM list response.");
  }
  return value.results;
}

function nextCursor(value: Record<string, unknown>): string | null {
  const paging = record(value.paging);
  const next = record(paging.next);
  return typeof next.after === "string" ? next.after : null;
}

function buildProperties(args: Record<string, unknown>, directKeys: string[]): Record<string, string> {
  const merged: Record<string, string> = {};
  const extra = record(args.properties);
  for (const [key, val] of Object.entries(extra)) {
    if (val !== undefined) merged[key] = val === null ? "" : String(val);
  }
  for (const key of directKeys) {
    if (args[key] !== undefined && args[key] !== null) {
      merged[key] = String(args[key]);
    }
  }
  return merged;
}

export function hubspotClient(
  headers: Record<string, string>,
  request: HubspotRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: HUBSPOT_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "hubspot_credential_missing",
        message: "Reconnect HubSpot to restore its Private App access token.",
      },
      invalidEndpoint: { code: "hubspot_invalid_endpoint", message: "Unexpected HubSpot endpoint." },
      deadlineExceeded: { code: "hubspot_deadline_exceeded", message: "The HubSpot request timed out. A submitted operation may still complete; inspect its state before retrying." },
      inputLimit: { code: "hubspot_input_limit", message: "The HubSpot request exceeds 4 MiB." },
      outputLimit: { code: "hubspot_output_limit", message: "HubSpot's response exceeded 4 MiB. Request a smaller page." },
      outcomeUnknown: {
        code: "hubspot_outcome_unknown",
        transportMessage: () => "HubSpot did not return a result. A submitted operation may still complete; inspect its state before retrying.",
        serverErrorMessage: "HubSpot reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "HubSpot's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "HubSpot returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "hubspot_invalid_response", message: "HubSpot returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "hubspot_request_failed",
          status === 401 || status === 403
            ? "HubSpot denied access. Check your Private App token scopes (crm.objects.contacts, companies, deals) and reconnect."
            : status === 429
              ? "HubSpot rate limited this request. Wait before retrying."
              : status === 404
                ? "HubSpot could not find the requested CRM record."
                : status === 409
                  ? "HubSpot rejected the write because a matching record already exists."
                  : "HubSpot could not complete this operation. Check the arguments and Private App scopes before retrying.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function send(
    path: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function probe() {
    const info = record(await send("/account-info/v3/details"));
    if (info.portalId === undefined) {
      throw failure(502, "hubspot_invalid_response", "HubSpot did not return a valid portal ID.");
    }
    return sanitize(pick(info, accountFields));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = hubspotOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "hubspot_tool_not_found", "HubSpot action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "hubspot_arguments_invalid", "Invalid HubSpot action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "hubspot_get_account_info": {
        result = pick(await send("/account-info/v3/details"), accountFields);
        break;
      }
      case "hubspot_list_contacts": {
        const props = Array.isArray(args.properties) && args.properties.length > 0
          ? (args.properties as string[]).join(",")
          : DEFAULT_CONTACT_PROPERTIES.join(",");
        const value = record(await send("/crm/v3/objects/contacts", "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
          properties: props,
        }));
        result = {
          contacts: asResults(value).map(item => pick(item, crmObjectFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_search_contacts": {
        const value = record(await send("/crm/v3/objects/contacts/search", "POST", {
          query: args.query,
          limit: args.limit ?? 20,
          ...(args.after ? { after: args.after } : {}),
          properties: DEFAULT_CONTACT_PROPERTIES,
        }));
        result = {
          total: typeof value.total === "number" ? value.total : undefined,
          contacts: asResults(value).map(item => pick(item, crmObjectFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_create_contact": {
        const properties = buildProperties(args, ["email", "firstname", "lastname", "company", "phone", "jobtitle"]);
        if (Object.keys(properties).length === 0) {
          throw failure(422, "hubspot_arguments_invalid", "Provide at least one contact property (such as email or firstname).");
        }
        result = pick(await send("/crm/v3/objects/contacts", "POST", { properties }), crmObjectFields);
        break;
      }
      case "hubspot_update_contact": {
        const contactId = String(args.contactId);
        const properties = buildProperties(args, ["email", "firstname", "lastname", "company", "phone", "jobtitle"]);
        if (Object.keys(properties).length === 0) {
          throw failure(422, "hubspot_arguments_invalid", "Provide at least one contact property to update.");
        }
        result = pick(await send(`/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`, "PATCH", { properties }), crmObjectFields);
        break;
      }
      case "hubspot_list_companies": {
        const props = Array.isArray(args.properties) && args.properties.length > 0
          ? (args.properties as string[]).join(",")
          : DEFAULT_COMPANY_PROPERTIES.join(",");
        const value = record(await send("/crm/v3/objects/companies", "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
          properties: props,
        }));
        result = {
          companies: asResults(value).map(item => pick(item, crmObjectFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_create_company": {
        const properties = buildProperties(args, ["name", "domain", "industry", "city"]);
        result = pick(await send("/crm/v3/objects/companies", "POST", { properties }), crmObjectFields);
        break;
      }
      case "hubspot_list_deals": {
        const props = Array.isArray(args.properties) && args.properties.length > 0
          ? (args.properties as string[]).join(",")
          : DEFAULT_DEAL_PROPERTIES.join(",");
        const value = record(await send("/crm/v3/objects/deals", "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
          properties: props,
        }));
        result = {
          deals: asResults(value).map(item => pick(item, crmObjectFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_create_deal": {
        const properties = buildProperties(args, ["dealname", "dealstage", "pipeline", "amount", "closedate"]);
        result = pick(await send("/crm/v3/objects/deals", "POST", { properties }), crmObjectFields);
        break;
      }
      case "hubspot_create_note": {
        const associations: Array<{ to: { id: string }; types: Array<{ associationCategory: string; associationTypeId: number }> }> = [];
        if (typeof args.contactId === "string") {
          associations.push({
            to: { id: args.contactId },
            types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_ASSOCIATION_TYPES.contact }],
          });
        }
        if (typeof args.companyId === "string") {
          associations.push({
            to: { id: args.companyId },
            types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_ASSOCIATION_TYPES.company }],
          });
        }
        if (typeof args.dealId === "string") {
          associations.push({
            to: { id: args.dealId },
            types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_ASSOCIATION_TYPES.deal }],
          });
        }
        const created = await send("/crm/v3/objects/notes", "POST", {
          properties: {
            hs_note_body: String(args.body),
            hs_timestamp: typeof args.timestamp === "string" ? args.timestamp : new Date().toISOString(),
          },
          ...(associations.length > 0 ? { associations } : {}),
        });
        result = pick(created, crmObjectFields);
        break;
      }
      default:
        throw failure(404, "hubspot_tool_not_found", "HubSpot action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
