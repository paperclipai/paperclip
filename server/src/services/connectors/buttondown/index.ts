import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { BUTTONDOWN_API_URL, buttondownOperations } from "./catalog.js";
export {
  BUTTONDOWN_API_URL,
  BUTTONDOWN_METHOD,
  BUTTONDOWN_TOOLS,
  buttondownRisk,
  isCurrentButtondownCatalogEntry,
  isButtondownConnection,
} from "./catalog.js";

export type ButtondownRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: readonly string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const newsletterFields = [
  "id",
  "username",
  "name",
  "description",
  "creation_date",
  "domain",
  "archive_visibility",
  "timezone",
] as const;

const subscriberFields = [
  "id",
  "email_address",
  "creation_date",
  "type",
  "tags",
  "notes",
  "country",
  "delivered_count",
  "open_count",
  "clicked_count",
  "open_rate",
  "click_rate",
  "last_open_date",
  "last_click_date",
  "metadata",
] as const;

const emailFields = [
  "id",
  "subject",
  "description",
  "status",
  "creation_date",
  "publish_date",
  "modification_date",
  "slug",
  "canonical_url",
  "email_type",
  "body",
] as const;

const tagFields = ["id", "name", "color", "description", "creation_date"] as const;

function asResults(value: Record<string, unknown>): unknown[] {
  if (!Array.isArray(value.results)) {
    throw failure(502, "buttondown_invalid_response", "Buttondown returned an invalid list response.");
  }
  return value.results;
}

function nextPageNumber(nextValue: unknown, expectedPath: string): number | null {
  if (typeof nextValue !== "string" || !nextValue) return null;
  try {
    const parsed = new URL(nextValue);
    if (parsed.origin !== "https://api.buttondown.com") return null;
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    if (normalizedPath !== `/v1${expectedPath}`) return null;
    const rawPage = parsed.searchParams.get("page");
    if (!rawPage || !/^\d+$/.test(rawPage)) return null;
    const page = Number(rawPage);
    return Number.isSafeInteger(page) && page >= 1 ? page : null;
  } catch {
    return null;
  }
}

function confirmCreatedId(value: Record<string, unknown>, kind: string): string {
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    throw failure(
      502,
      "buttondown_outcome_unknown",
      `Buttondown returned an unconfirmed ${kind} response without an ID. Inspect Buttondown before retrying to avoid duplicates.`,
    );
  }
  return value.id;
}

export function buttondownClient(
  headers: Record<string, string>,
  request: ButtondownRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  const tokenMatch = typeof rawAuth === "string" ? /^Token ([^\r\n]+)$/.exec(rawAuth) : null;
  const apiToken = tokenMatch?.[1]?.trim();
  if (!apiToken) {
    throw failure(422, "buttondown_credential_missing", "Reconnect Buttondown to restore its API key.");
  }

  const wireRequest: ButtondownRequest = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.set("Authorization", `Token ${apiToken}`);
    return await request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiToken}` },
    request: wireRequest,
    baseUrl: BUTTONDOWN_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "buttondown_credential_missing",
        message: "Reconnect Buttondown to restore its API key.",
      },
      invalidEndpoint: { code: "buttondown_invalid_endpoint", message: "Unexpected Buttondown endpoint." },
      deadlineExceeded: {
        code: "buttondown_deadline_exceeded",
        message: "The Buttondown request timed out. A submitted operation may still complete; inspect Buttondown before retrying.",
      },
      inputLimit: { code: "buttondown_input_limit", message: "The Buttondown request exceeds 4 MiB." },
      outputLimit: { code: "buttondown_output_limit", message: "Buttondown's response exceeded 4 MiB. Request a smaller page." },
      outcomeUnknown: {
        code: "buttondown_outcome_unknown",
        transportMessage: () => "Buttondown did not return a result. A submitted operation may still complete; inspect Buttondown before retrying.",
        serverErrorMessage: "Buttondown reported an error after this write. The operation may have completed; inspect Buttondown before retrying.",
        interruptedMessage: "Buttondown's response was interrupted. Inspect Buttondown before retrying.",
        unparseableWriteMessage: "Buttondown returned an unreadable response after the write was submitted. Inspect Buttondown before retrying.",
      },
      invalidResponse: { code: "buttondown_invalid_response", message: "Buttondown returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "buttondown_request_failed",
          status === 401 || status === 403
            ? "Buttondown rejected this API key. Reconnect Buttondown with a valid API key."
            : status === 404
              ? "Buttondown could not find the requested resource."
              : status === 429
                ? "Buttondown rate-limited this request. Retry later."
                : status === 400 || status === 409 || status === 422
                  ? "Buttondown rejected the request parameters."
                  : `Buttondown returned HTTP ${responseStatus}.`,
        );
      },
    },
  });

  async function send(
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function sendWrite(path: string, body: Record<string, unknown>) {
    try {
      return await send(path, "POST", body);
    } catch (error) {
      if (error instanceof HttpError && error.status === 504) {
        throw failure(
          504,
          "buttondown_outcome_unknown",
          "The Buttondown write timed out before confirmation. The record may already exist; inspect Buttondown before retrying to avoid duplicates.",
        );
      }
      throw error;
    }
  }

  const probe = async () => {
    const raw = await send("/ping");
    return transport.sanitize({ ok: true, ping: record(raw) });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = buttondownOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "buttondown_unknown_tool", `Unknown Buttondown tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "buttondown_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid Buttondown arguments.");
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "buttondown_list_newsletters") {
      const raw = record(await send("/newsletters", "GET", undefined, {
        page: args.page as number | undefined,
      }));
      const items = asResults(raw).map(item => pick(item, newsletterFields));
      const nextPage = nextPageNumber(raw.next, "/newsletters");
      return transport.sanitize({
        count: typeof raw.count === "number" ? raw.count : items.length,
        hasMore: nextPage !== null,
        nextPage,
        newsletters: items,
      });
    }

    if (name === "buttondown_list_subscribers") {
      const raw = record(await send("/subscribers", "GET", undefined, {
        page: args.page as number | undefined,
        email: args.email as string | undefined,
        tag: args.tag as string | undefined,
        type: args.type as string | undefined,
      }));
      const items = asResults(raw).map(item => pick(item, subscriberFields));
      const nextPage = nextPageNumber(raw.next, "/subscribers");
      return transport.sanitize({
        count: typeof raw.count === "number" ? raw.count : items.length,
        hasMore: nextPage !== null,
        nextPage,
        subscribers: items,
      });
    }

    if (name === "buttondown_get_subscriber") {
      const subscriberId = encodeURIComponent(String(args.subscriberId));
      const raw = record(await send(`/subscribers/${subscriberId}`));
      return transport.sanitize({ subscriber: pick(raw, subscriberFields) });
    }

    if (name === "buttondown_list_emails") {
      const raw = record(await send("/emails", "GET", undefined, {
        page: args.page as number | undefined,
        status: args.status as string | undefined,
      }));
      const items = asResults(raw).map(item => pick(item, emailFields));
      const nextPage = nextPageNumber(raw.next, "/emails");
      return transport.sanitize({
        count: typeof raw.count === "number" ? raw.count : items.length,
        hasMore: nextPage !== null,
        nextPage,
        emails: items,
      });
    }

    if (name === "buttondown_get_email") {
      const emailId = encodeURIComponent(String(args.emailId));
      const raw = record(await send(`/emails/${emailId}`));
      return transport.sanitize({ email: pick(raw, emailFields) });
    }

    if (name === "buttondown_list_tags") {
      const raw = record(await send("/tags", "GET", undefined, {
        page: args.page as number | undefined,
      }));
      const items = asResults(raw).map(item => pick(item, tagFields));
      const nextPage = nextPageNumber(raw.next, "/tags");
      return transport.sanitize({
        count: typeof raw.count === "number" ? raw.count : items.length,
        hasMore: nextPage !== null,
        nextPage,
        tags: items,
      });
    }

    if (name === "buttondown_create_subscriber") {
      const payload: Record<string, unknown> = { email_address: args.emailAddress };
      if (args.notes !== undefined) payload.notes = args.notes;
      if (args.tags !== undefined) payload.tags = args.tags;
      if (args.type !== undefined) payload.type = args.type;
      const raw = record(await sendWrite("/subscribers", payload));
      confirmCreatedId(raw, "subscriber");
      return transport.sanitize({ subscriber: pick(raw, subscriberFields) });
    }

    if (name === "buttondown_create_draft_email") {
      const payload: Record<string, unknown> = {
        subject: args.subject,
        body: args.body,
        status: "draft",
      };
      if (args.description !== undefined) payload.description = args.description;
      const raw = record(await sendWrite("/emails", payload));
      confirmCreatedId(raw, "draft email");
      return transport.sanitize({ email: pick(raw, emailFields) });
    }

    throw failure(404, "buttondown_unknown_tool", `Unknown Buttondown tool: ${name}`);
  }

  return { probe, invoke };
}
