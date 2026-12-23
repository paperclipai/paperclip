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
const listFields = ["listId", "listVersion", "name", "objectTypeId", "processingType", "processingStatus", "size", "createdAt", "updatedAt"];
const listMembershipFields = ["recordId", "membershipTimestamp"];
const marketingEmailFields = ["id", "name", "subject", "state", "type", "publishDate", "createdAt", "updatedAt", "archived", "stats"];
const singleSendFields = ["statusId", "requestedAt", "startedAt", "completedAt", "status", "eventId"];
const emailEventFields = ["id", "created", "type", "recipient", "emailCampaignId", "emailCampaignGroupId", "url", "location", "browser", "deviceType", "filteredEvent", "response", "status", "sentBy"];
const behavioralEventFields = ["id", "eventType", "objectType", "objectId", "occurredAt", "properties"];

const DEFAULT_CONTACT_PROPERTIES = ["email", "firstname", "lastname", "company", "phone", "jobtitle"];
const DEFAULT_COMPANY_PROPERTIES = ["name", "domain", "industry", "city", "phone"];
const DEFAULT_DEAL_PROPERTIES = ["dealname", "dealstage", "pipeline", "amount", "closedate"];
const DEFAULT_EMAIL_PROPERTIES = ["hs_timestamp", "hs_email_subject", "hs_email_status", "hs_email_direction", "hs_email_from_email", "hs_email_to_email", "hs_email_text"];
const DEFAULT_TASK_PROPERTIES = ["hs_timestamp", "hs_task_subject", "hs_task_body", "hs_task_status", "hs_task_priority", "hs_task_type", "hubspot_owner_id"];

const NOTE_ASSOCIATION_TYPES = {
  contact: 202,
  company: 190,
  deal: 214,
} as const;

const EMAIL_ASSOCIATION_TYPES = {
  contact: 198,
  company: 186,
  deal: 210,
} as const;

const TASK_ASSOCIATION_TYPES = {
  contact: 204,
  company: 192,
  deal: 216,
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

function buildAssociations(
  args: Record<string, unknown>,
  types: { readonly contact: number; readonly company: number; readonly deal: number },
) {
  const associations: Array<{ to: { id: string }; types: Array<{ associationCategory: string; associationTypeId: number }> }> = [];
  if (typeof args.contactId === "string") {
    associations.push({
      to: { id: args.contactId },
      types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: types.contact }],
    });
  }
  if (typeof args.companyId === "string") {
    associations.push({
      to: { id: args.companyId },
      types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: types.company }],
    });
  }
  if (typeof args.dealId === "string") {
    associations.push({
      to: { id: args.dealId },
      types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: types.deal }],
    });
  }
  return associations;
}

function unwrapList(value: unknown): Record<string, unknown> {
  const root = record(value);
  const candidate = root.list && typeof root.list === "object" && !Array.isArray(root.list)
    ? record(root.list)
    : root;
  if (candidate.listId === undefined) {
    throw failure(502, "hubspot_invalid_response", "HubSpot returned an invalid list record.");
  }
  return pick(candidate, listFields);
}

function unwrapTaskRecord(value: unknown): Record<string, unknown> {
  const candidate = record(value);
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0) {
    throw failure(502, "hubspot_invalid_response", "HubSpot returned an invalid CRM task record.");
  }
  if (
    candidate.properties !== undefined &&
    (typeof candidate.properties !== "object" || candidate.properties === null || Array.isArray(candidate.properties))
  ) {
    throw failure(502, "hubspot_invalid_response", "HubSpot returned an invalid CRM task record.");
  }
  return pick(candidate, crmObjectFields);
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
            ? "HubSpot denied access. Check your Private App token scopes (crm.objects.contacts, companies, deals, emails, crm.lists, marketing-email, business-intelligence) and plan tier, then reconnect."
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
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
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
        const associations = buildAssociations(args, NOTE_ASSOCIATION_TYPES);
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
      case "hubspot_list_tasks": {
        const props = Array.isArray(args.properties) && args.properties.length > 0
          ? (args.properties as string[]).join(",")
          : DEFAULT_TASK_PROPERTIES.join(",");
        const value = record(await send("/crm/v3/objects/tasks", "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
          properties: props,
        }));
        result = {
          tasks: asResults(value).map(unwrapTaskRecord),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_create_task": {
        const properties = buildProperties(args, []);
        properties.hs_timestamp = typeof args.timestamp === "string" ? args.timestamp : new Date().toISOString();
        properties.hs_task_subject = String(args.subject);
        properties.hs_task_status = typeof args.status === "string" ? args.status : "NOT_STARTED";
        properties.hs_task_type = typeof args.type === "string" ? args.type : "TODO";
        if (typeof args.body === "string") properties.hs_task_body = args.body;
        if (typeof args.priority === "string") properties.hs_task_priority = args.priority;
        if (typeof args.ownerId === "string") properties.hubspot_owner_id = args.ownerId;
        const associations = buildAssociations(args, TASK_ASSOCIATION_TYPES);
        const created = await send("/crm/v3/objects/tasks", "POST", {
          properties,
          ...(associations.length > 0 ? { associations } : {}),
        });
        result = unwrapTaskRecord(created);
        break;
      }
      case "hubspot_search_lists": {
        const value = record(await send("/crm/v3/lists/search", "POST", {
          ...(typeof args.query === "string" && args.query.length > 0 ? { query: args.query } : {}),
          ...(typeof args.objectTypeId === "string" ? { objectTypeId: args.objectTypeId } : {}),
          ...(Array.isArray(args.processingTypes) && args.processingTypes.length > 0 ? { processingTypes: args.processingTypes } : {}),
          count: args.count ?? 20,
          offset: args.offset ?? 0,
        }));
        if (!Array.isArray(value.lists)) {
          throw failure(502, "hubspot_invalid_response", "HubSpot returned an invalid CRM lists search response.");
        }
        result = {
          lists: value.lists.map(item => pick(item, listFields)),
          offset: typeof value.offset === "number" ? value.offset : 0,
          hasMore: Boolean(value.hasMore),
          total: typeof value.total === "number" ? value.total : undefined,
        };
        break;
      }
      case "hubspot_get_list": {
        const listId = String(args.listId);
        result = unwrapList(await send(`/crm/v3/lists/${encodeURIComponent(listId)}`));
        break;
      }
      case "hubspot_get_list_memberships": {
        const listId = String(args.listId);
        const value = record(await send(`/crm/v3/lists/${encodeURIComponent(listId)}/memberships`, "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
        }));
        result = {
          listId,
          memberships: asResults(value).map(item => pick(item, listMembershipFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_create_list": {
        const created = await send("/crm/v3/lists", "POST", {
          name: String(args.name),
          objectTypeId: typeof args.objectTypeId === "string" ? args.objectTypeId : "0-1",
          processingType: typeof args.processingType === "string" ? args.processingType : "MANUAL",
        });
        result = unwrapList(created);
        break;
      }
      case "hubspot_add_list_members": {
        const listId = String(args.listId);
        const value = record(await send(`/crm/v3/lists/${encodeURIComponent(listId)}/memberships/add`, "PUT", args.recordIds));
        const added = Array.isArray(value.recordsIdsAdded)
          ? value.recordsIdsAdded
          : Array.isArray(value.recordIdsAdded)
            ? value.recordIdsAdded
            : [];
        const missing = Array.isArray(value.recordIdsMissing) ? value.recordIdsMissing : [];
        result = {
          listId,
          recordsIdsAdded: added,
          recordIdsMissing: missing,
        };
        break;
      }
      case "hubspot_remove_list_members": {
        const listId = String(args.listId);
        const value = record(await send(`/crm/v3/lists/${encodeURIComponent(listId)}/memberships/remove`, "PUT", args.recordIds));
        const removed = Array.isArray(value.recordsIdsRemoved)
          ? value.recordsIdsRemoved
          : Array.isArray(value.recordIdsRemoved)
            ? value.recordIdsRemoved
            : [];
        const missing = Array.isArray(value.recordIdsMissing) ? value.recordIdsMissing : [];
        result = {
          listId,
          recordsIdsRemoved: removed,
          recordIdsMissing: missing,
        };
        break;
      }
      case "hubspot_list_emails": {
        const props = Array.isArray(args.properties) && args.properties.length > 0
          ? (args.properties as string[]).join(",")
          : DEFAULT_EMAIL_PROPERTIES.join(",");
        const value = record(await send("/crm/v3/objects/emails", "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
          properties: props,
        }));
        result = {
          emails: asResults(value).map(item => pick(item, crmObjectFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_create_email": {
        const hasText = typeof args.text === "string" && args.text.length > 0;
        const hasHtml = typeof args.html === "string" && args.html.length > 0;
        if (!hasText && !hasHtml) {
          throw failure(422, "hubspot_arguments_invalid", "Provide at least one of text or html for the email body.");
        }
        const properties = buildProperties(args, []);
        properties.hs_timestamp = typeof args.timestamp === "string" ? args.timestamp : new Date().toISOString();
        properties.hs_email_direction = typeof args.direction === "string" ? args.direction : "EMAIL";
        properties.hs_email_status = typeof args.status === "string" ? args.status : "SENT";
        properties.hs_email_subject = String(args.subject);
        if (hasText) properties.hs_email_text = String(args.text);
        if (hasHtml) properties.hs_email_html = String(args.html);
        if (typeof args.ownerId === "string") properties.hubspot_owner_id = args.ownerId;
        if (typeof args.fromEmail === "string" || typeof args.toEmail === "string") {
          properties.hs_email_headers = JSON.stringify({
            ...(typeof args.fromEmail === "string" ? { from: { email: args.fromEmail } } : {}),
            ...(typeof args.toEmail === "string" ? { to: [{ email: args.toEmail }] } : {}),
          });
        }
        const associations = buildAssociations(args, EMAIL_ASSOCIATION_TYPES);
        const created = await send("/crm/v3/objects/emails", "POST", {
          properties,
          ...(associations.length > 0 ? { associations } : {}),
        });
        result = pick(created, crmObjectFields);
        break;
      }
      case "hubspot_send_single_email": {
        const numericId = Number(args.emailId);
        const emailId = Number.isSafeInteger(numericId) ? numericId : String(args.emailId);
        const message: Record<string, unknown> = { to: args.to };
        if (typeof args.from === "string") message.from = args.from;
        if (Array.isArray(args.replyTo) && args.replyTo.length > 0) message.replyTo = args.replyTo;
        if (Array.isArray(args.cc) && args.cc.length > 0) message.cc = args.cc;
        if (Array.isArray(args.bcc) && args.bcc.length > 0) message.bcc = args.bcc;
        const sent = await send("/marketing/v4/email/single-send", "POST", {
          emailId,
          message,
          ...(args.contactProperties ? { contactProperties: args.contactProperties } : {}),
          ...(args.customProperties ? { customProperties: args.customProperties } : {}),
        });
        result = pick(sent, singleSendFields);
        break;
      }
      case "hubspot_list_marketing_emails": {
        const value = record(await send("/marketing/v3/emails", "GET", undefined, {
          limit: args.limit ?? 20,
          after: args.after,
          includeStats: args.includeStats ?? true,
          state: args.state,
        }));
        result = {
          total: typeof value.total === "number" ? value.total : undefined,
          emails: asResults(value).map(item => pick(item, marketingEmailFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      case "hubspot_get_email_statistics": {
        const emailIds = Array.isArray(args.emailIds) && args.emailIds.length > 0
          ? (args.emailIds as string[]).join(",")
          : undefined;
        const value = record(await send("/marketing/v3/emails/statistics/list", "GET", undefined, {
          startTimestamp: args.startTimestamp,
          endTimestamp: args.endTimestamp,
          emailIds,
        }));
        result = pick(value, ["aggregate", "emails"]);
        break;
      }
      case "hubspot_list_email_events": {
        const value = record(await send("/email/public/v1/events", "GET", undefined, {
          eventType: args.eventType,
          recipient: args.recipient,
          campaignId: args.campaignId,
          startTimestamp: args.startTimestamp,
          endTimestamp: args.endTimestamp,
          limit: args.limit ?? 20,
          offset: args.offset,
          excludeFilteredEvents: args.excludeFilteredEvents,
        }));
        if (!Array.isArray(value.events)) {
          throw failure(502, "hubspot_invalid_response", "HubSpot returned an invalid email events response.");
        }
        result = {
          events: value.events.map(item => pick(item, emailEventFields)),
          hasMore: Boolean(value.hasMore),
          offset: typeof value.offset === "string" ? value.offset : null,
        };
        break;
      }
      case "hubspot_list_events": {
        if (typeof args.objectId === "string" && typeof args.objectType !== "string") {
          throw failure(422, "hubspot_arguments_invalid", "Provide objectType whenever objectId is specified.");
        }
        const value = record(await send("/events/v3/events", "GET", undefined, {
          objectType: args.objectType,
          objectId: args.objectId,
          eventType: args.eventType,
          occurredAfter: args.occurredAfter,
          occurredBefore: args.occurredBefore,
          limit: args.limit ?? 20,
          after: args.after,
        }));
        result = {
          events: asResults(value).map(item => pick(item, behavioralEventFields)),
          nextAfter: nextCursor(value),
        };
        break;
      }
      default:
        throw failure(404, "hubspot_tool_not_found", "HubSpot action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
