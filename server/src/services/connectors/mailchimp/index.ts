import { createHash } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { MAILCHIMP_DC_REGEX, mailchimpOperations } from "./catalog.js";
export {
  MAILCHIMP_API_URL,
  MAILCHIMP_METHOD,
  MAILCHIMP_TOOLS,
  isCurrentMailchimpCatalogEntry,
  isMailchimpConnection,
  mailchimpRisk,
} from "./catalog.js";

export type MailchimpRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const requireArray = (value: unknown, label: string): unknown[] => {
  if (!Array.isArray(value)) throw failure(502, "mailchimp_invalid_response", `Mailchimp returned an invalid ${label} list.`);
  return value;
};

const accountFields = ["account_id", "login_id", "account_name", "email", "first_name", "last_name", "username", "role", "total_subscribers", "pricing_plan_type"];
const audienceFields = ["id", "web_id", "name", "date_created", "permission_reminder", "stats"];
const memberFields = ["id", "email_address", "unique_email_id", "full_name", "status", "merge_fields", "tags_count", "tags", "list_id", "last_changed"];
const campaignFields = ["id", "web_id", "type", "status", "create_time", "send_time", "emails_sent", "recipients", "settings", "report_summary", "archive_url"];

function redactSecretsDeep(value: unknown, secrets: string[]): unknown {
  const redactString = (text: string): string => {
    let out = text;
    for (const secret of secrets) {
      if (secret) out = out.split(secret).join("[REDACTED]");
    }
    return out;
  };
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(item => redactSecretsDeep(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[redactString(key)] = redactSecretsDeep(entry, secrets);
    }
    return out;
  }
  return value;
}

function parseMailchimpApiKey(rawToken: string): { apiKey: string; dc: string; baseUrl: string; basicAuth: string } {
  const trimmed = rawToken.trim();
  const dashIdx = trimmed.lastIndexOf("-");
  if (dashIdx <= 0 || dashIdx === trimmed.length - 1) {
    throw failure(422, "mailchimp_api_key_invalid", "Mailchimp API key must include a data-center suffix (e.g. '<key>-us5').");
  }
  const keyPart = trimmed.slice(0, dashIdx);
  const dc = trimmed.slice(dashIdx + 1).toLowerCase();
  if (!/^[A-Za-z0-9]{16,128}$/.test(keyPart) || !MAILCHIMP_DC_REGEX.test(dc)) {
    throw failure(422, "mailchimp_api_key_invalid", "Mailchimp API key must be a valid key ending with a data-center suffix like '-us5'.");
  }
  const basicEncoded = Buffer.from(`anystring:${trimmed}`, "utf8").toString("base64");
  return {
    apiKey: trimmed,
    dc,
    baseUrl: `https://${dc}.api.mailchimp.com/3.0`,
    basicAuth: `Basic ${basicEncoded}`,
  };
}

function md5Email(email: string): string {
  return createHash("md5").update(email.trim().toLowerCase(), "utf8").digest("hex");
}

export function mailchimpClient(
  headers: Record<string, string>,
  request: MailchimpRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "mailchimp_credential_missing",
    message: "Reconnect Mailchimp to restore its API key.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);
  const { apiKey, baseUrl, basicAuth } = parseMailchimpApiKey(token);

  const mailchimpRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoingHeaders[k] = v;
      }
    }
    outgoingHeaders.Authorization = basicAuth;
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: mailchimpRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "mailchimp_invalid_endpoint", message: "Unexpected Mailchimp endpoint." },
      deadlineExceeded: { code: "mailchimp_deadline_exceeded", message: "The Mailchimp request timed out." },
      inputLimit: { code: "mailchimp_input_limit", message: "The Mailchimp request exceeds 4 MiB." },
      outputLimit: { code: "mailchimp_output_limit", message: "Mailchimp's response exceeded 4 MiB. Use a smaller count parameter." },
      outcomeUnknown: {
        code: "mailchimp_outcome_unknown",
        transportMessage: () => "Mailchimp did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Mailchimp reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Mailchimp's response was interrupted.",
        unparseableWriteMessage: "Mailchimp returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "mailchimp_invalid_response", message: "Mailchimp returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "mailchimp_request_failed",
          status === 401 || status === 403
            ? "Mailchimp denied access. Check your API key and data center, then reconnect."
            : status === 429
              ? "Mailchimp rate limited this request. Wait before retrying."
              : status === 404
                ? "Mailchimp could not find the requested audience, member, or campaign."
                : "Mailchimp could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const basicTokenOnly = basicAuth.slice("Basic ".length);
  const sanitize = (value: unknown) => redactSecretsDeep(transport.sanitize(value), [apiKey, basicTokenOnly]);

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
    const account = record(await send("/"));
    if (typeof account.account_id !== "string" || !account.account_id) {
      throw failure(502, "mailchimp_invalid_response", "Mailchimp did not return a valid account profile.");
    }
    return sanitize(pick(account, accountFields));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = mailchimpOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "mailchimp_tool_not_found", "Mailchimp action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "mailchimp_arguments_invalid", "Invalid Mailchimp action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "mailchimp_get_account": {
        result = pick(await send("/"), accountFields);
        break;
      }
      case "mailchimp_list_audiences": {
        const data = record(await send("/lists", "GET", undefined, {
          count: args.count ?? 25,
          offset: args.offset ?? 0,
        }));
        const lists = requireArray(data.lists, "audiences").map(item => pick(item, audienceFields));
        result = { lists, total_items: data.total_items ?? lists.length };
        break;
      }
      case "mailchimp_get_audience": {
        result = pick(await send(`/lists/${encodeURIComponent(String(args.listId))}`), audienceFields);
        break;
      }
      case "mailchimp_list_members": {
        const query: Record<string, unknown> = {
          count: args.count ?? 25,
          offset: args.offset ?? 0,
        };
        if (args.status) query.status = args.status;
        const data = record(await send(`/lists/${encodeURIComponent(String(args.listId))}/members`, "GET", undefined, query));
        const members = requireArray(data.members, "members").map(item => pick(item, memberFields));
        result = { members, total_items: data.total_items ?? members.length };
        break;
      }
      case "mailchimp_get_member": {
        result = pick(
          await send(`/lists/${encodeURIComponent(String(args.listId))}/members/${encodeURIComponent(String(args.subscriberHash))}`),
          memberFields,
        );
        break;
      }
      case "mailchimp_upsert_member": {
        const hash = md5Email(String(args.emailAddress));
        const payload: Record<string, unknown> = {
          email_address: args.emailAddress,
          status_if_new: args.statusIfNew,
        };
        if (args.status !== undefined) payload.status = args.status;
        if (args.mergeFields !== undefined) payload.merge_fields = args.mergeFields;
        if (args.tags !== undefined) payload.tags = args.tags;
        result = pick(
          await send(`/lists/${encodeURIComponent(String(args.listId))}/members/${hash}`, "PUT", payload),
          memberFields,
        );
        break;
      }
      case "mailchimp_update_member_tags": {
        await send(
          `/lists/${encodeURIComponent(String(args.listId))}/members/${encodeURIComponent(String(args.subscriberHash))}/tags`,
          "POST",
          { tags: args.tags },
        );
        result = { ok: true, listId: args.listId, subscriberHash: args.subscriberHash };
        break;
      }
      case "mailchimp_list_campaigns": {
        const query: Record<string, unknown> = {
          count: args.count ?? 25,
          offset: args.offset ?? 0,
        };
        if (args.status) query.status = args.status;
        if (args.type) query.type = args.type;
        const data = record(await send("/campaigns", "GET", undefined, query));
        const campaigns = requireArray(data.campaigns, "campaigns").map(item => pick(item, campaignFields));
        result = { campaigns, total_items: data.total_items ?? campaigns.length };
        break;
      }
      case "mailchimp_get_campaign": {
        result = pick(await send(`/campaigns/${encodeURIComponent(String(args.campaignId))}`), campaignFields);
        break;
      }
      case "mailchimp_create_campaign": {
        const settings: Record<string, unknown> = {
          subject_line: args.subjectLine,
          from_name: args.fromName,
          reply_to: args.replyTo,
        };
        if (args.title !== undefined) settings.title = args.title;
        if (args.previewText !== undefined) settings.preview_text = args.previewText;
        const createdCampaign = record(
          await send("/campaigns", "POST", {
            type: "regular",
            recipients: { list_id: args.listId },
            settings,
          }),
        );
        if (typeof createdCampaign.id !== "string" || createdCampaign.id.trim().length === 0) {
          throw failure(504, "mailchimp_outcome_unknown", "Mailchimp create campaign returned no record ID; outcome is unknown.");
        }
        result = pick(createdCampaign, campaignFields);
        break;
      }
      case "mailchimp_set_campaign_content": {
        const payload: Record<string, unknown> = {};
        if (args.html !== undefined) payload.html = args.html;
        if (args.plainText !== undefined) payload.plain_text = args.plainText;
        const data = record(await send(`/campaigns/${encodeURIComponent(String(args.campaignId))}/content`, "PUT", payload));
        result = pick(data, ["plain_text", "html", "archive_html"]);
        break;
      }
      default:
        throw failure(404, "mailchimp_tool_not_found", "Mailchimp action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
