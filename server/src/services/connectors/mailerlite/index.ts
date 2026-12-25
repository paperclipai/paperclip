import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { MAILERLITE_API_URL, mailerLiteOperations } from "./catalog.js";

export {
  MAILERLITE_API_URL,
  MAILERLITE_METHOD,
  MAILERLITE_TOOLS,
  isCurrentMailerLiteCatalogEntry,
  isMailerLiteConnection,
  mailerLiteRisk,
} from "./catalog.js";

export type MailerLiteRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function mailerLiteClient(
  headers: Record<string, string>,
  request: MailerLiteRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: MAILERLITE_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "mailerlite_credential_missing",
        message: "Reconnect MailerLite to restore its API token.",
      },
      invalidEndpoint: { code: "mailerlite_invalid_endpoint", message: "Unexpected MailerLite endpoint." },
      deadlineExceeded: { code: "mailerlite_deadline_exceeded", message: "The MailerLite request timed out." },
      inputLimit: { code: "mailerlite_input_limit", message: "The MailerLite request exceeds 4 MiB." },
      outputLimit: { code: "mailerlite_output_limit", message: "MailerLite's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "mailerlite_outcome_unknown",
        transportMessage: () => "MailerLite did not return a result. Inspect groups or subscribers before retrying.",
        serverErrorMessage: "MailerLite reported an error after this write. Inspect groups or subscribers before retrying.",
        interruptedMessage: "MailerLite's response was interrupted.",
        unparseableWriteMessage: "MailerLite returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "mailerlite_invalid_response", message: "MailerLite returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "mailerlite_request_failed",
          status === 401 || status === 403
            ? "MailerLite denied access. Check your API token in Integrations → API and reconnect."
            : status === 404
              ? "MailerLite could not find the requested subscriber, group, campaign, or automation."
              : status === 429
                ? "MailerLite rate limited this request. Wait before retrying."
                : "MailerLite could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({
      path: "/groups",
      method: "GET",
      query: { limit: 1 },
    });
    const body = record(response.body);
    if (!Array.isArray(body.data)) {
      throw failure(502, "mailerlite_invalid_response", "MailerLite did not return a valid groups list.");
    }
    return sanitize({
      status: "ok",
      groupSampleCount: body.data.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = mailerLiteOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "mailerlite_tool_not_found", "MailerLite action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) {
      throw failure(422, "mailerlite_arguments_invalid", "Invalid MailerLite action arguments.");
    }
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "mailerlite_list_subscribers": {
        const query: Record<string, unknown> = { limit: (args.limit as number | undefined) ?? 25 };
        if (typeof args.cursor === "string") query.cursor = args.cursor;
        if (typeof args.status === "string") query["filter[status]"] = args.status;
        const body = record((await transport.send({ path: "/subscribers", method: "GET", query })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "mailerlite_invalid_response", "MailerLite subscribers endpoint did not return a list.");
        }
        result = {
          subscribers: body.data,
          meta: record(body.meta),
        };
        break;
      }
      case "mailerlite_get_subscriber": {
        const id = encodeURIComponent(args.subscriberIdOrEmail as string);
        const body = record((await transport.send({ path: `/subscribers/${id}`, method: "GET" })).body);
        const subscriber = record(body.data);
        if (typeof subscriber.id !== "string" || !subscriber.id) {
          throw failure(502, "mailerlite_invalid_response", "MailerLite did not return a valid subscriber record.");
        }
        result = subscriber;
        break;
      }
      case "mailerlite_upsert_subscriber": {
        const jsonBody: Record<string, unknown> = { email: args.email };
        if (args.fields !== undefined) jsonBody.fields = args.fields;
        if (args.groups !== undefined) jsonBody.groups = args.groups;
        if (args.status !== undefined) jsonBody.status = args.status;
        const body = record((await transport.send({ path: "/subscribers", method: "POST", jsonBody })).body);
        const subscriber = record(body.data);
        if (typeof subscriber.id !== "string" || !subscriber.id) {
          throw failure(
            502,
            "mailerlite_outcome_unknown",
            "MailerLite returned an incomplete response after upserting the subscriber. Inspect subscribers before retrying.",
          );
        }
        result = subscriber;
        break;
      }
      case "mailerlite_list_groups": {
        const query: Record<string, unknown> = {
          limit: (args.limit as number | undefined) ?? 25,
          page: (args.page as number | undefined) ?? 1,
        };
        if (typeof args.name === "string") query["filter[name]"] = args.name;
        if (typeof args.sort === "string") query.sort = args.sort;
        const body = record((await transport.send({ path: "/groups", method: "GET", query })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "mailerlite_invalid_response", "MailerLite groups endpoint did not return a list.");
        }
        result = {
          groups: body.data,
          meta: record(body.meta),
        };
        break;
      }
      case "mailerlite_create_group": {
        const body = record((await transport.send({
          path: "/groups",
          method: "POST",
          jsonBody: { name: args.name },
        })).body);
        const group = record(body.data);
        if (typeof group.id !== "string" || !group.id) {
          throw failure(
            502,
            "mailerlite_outcome_unknown",
            "MailerLite returned an incomplete response after creating the group. Inspect groups before retrying.",
          );
        }
        result = group;
        break;
      }
      case "mailerlite_assign_subscriber_to_group": {
        const subscriberId = encodeURIComponent(args.subscriberId as string);
        const groupId = encodeURIComponent(args.groupId as string);
        const body = record((await transport.send({
          path: `/subscribers/${subscriberId}/groups/${groupId}`,
          method: "POST",
        })).body);
        result = body.data ?? { assigned: true, subscriberId: args.subscriberId, groupId: args.groupId };
        break;
      }
      case "mailerlite_unassign_subscriber_from_group": {
        const subscriberId = encodeURIComponent(args.subscriberId as string);
        const groupId = encodeURIComponent(args.groupId as string);
        await transport.send({
          path: `/subscribers/${subscriberId}/groups/${groupId}`,
          method: "DELETE",
        });
        result = { removed: true, subscriberId: args.subscriberId, groupId: args.groupId };
        break;
      }
      case "mailerlite_list_campaigns": {
        const query: Record<string, unknown> = {
          limit: (args.limit as number | undefined) ?? 25,
          page: (args.page as number | undefined) ?? 1,
        };
        if (typeof args.status === "string") query["filter[status]"] = args.status;
        if (typeof args.type === "string") query["filter[type]"] = args.type;
        const body = record((await transport.send({ path: "/campaigns", method: "GET", query })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "mailerlite_invalid_response", "MailerLite campaigns endpoint did not return a list.");
        }
        result = {
          campaigns: body.data,
          meta: record(body.meta),
        };
        break;
      }
      case "mailerlite_list_fields": {
        const query: Record<string, unknown> = {
          limit: (args.limit as number | undefined) ?? 25,
          page: (args.page as number | undefined) ?? 1,
        };
        if (typeof args.type === "string") query["filter[type]"] = args.type;
        if (typeof args.sort === "string") query.sort = args.sort;
        const body = record((await transport.send({ path: "/fields", method: "GET", query })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "mailerlite_invalid_response", "MailerLite fields endpoint did not return a list.");
        }
        result = {
          fields: body.data,
          meta: record(body.meta),
        };
        break;
      }
      case "mailerlite_list_automations": {
        const query: Record<string, unknown> = {
          limit: (args.limit as number | undefined) ?? 25,
          page: (args.page as number | undefined) ?? 1,
        };
        if (typeof args.enabled === "boolean") query["filter[enabled]"] = args.enabled ? "true" : "false";
        if (typeof args.name === "string") query["filter[name]"] = args.name;
        const body = record((await transport.send({ path: "/automations", method: "GET", query })).body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "mailerlite_invalid_response", "MailerLite automations endpoint did not return a list.");
        }
        result = {
          automations: body.data,
          meta: record(body.meta),
        };
        break;
      }
      default:
        throw failure(404, "mailerlite_tool_not_found", "MailerLite action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
