import { HttpError, notFound, unprocessable } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { LOOPS_API_URL, LOOPS_METHOD, loopsOperations } from "./catalog.js";

export { LOOPS_API_URL, LOOPS_METHOD, LOOPS_TOOLS, loopsRisk, isCurrentLoopsCatalogEntry } from "./catalog.js";

export type LoopsRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 4 * 1024 * 1024;

const RESERVED_CONTACT_KEYS = new Set([
  "email",
  "firstName",
  "lastName",
  "source",
  "subscribed",
  "userGroup",
  "userId",
  "mailingLists",
]);

export function isLoopsConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "loops" &&
    connection.config.connectionMethodKey === LOOPS_METHOD &&
    (connection.config.url === LOOPS_API_URL || connection.config.url === `${LOOPS_API_URL}/`)
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Loops returned an unexpected ${label} response.`, {
      code: "loops_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `Loops returned an unexpected ${label} list response.`, {
      code: "loops_invalid_response",
    });
  }
  return value.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object" && !Array.isArray(item)),
  );
}

function mergeCustomProperties(
  base: Record<string, unknown>,
  customProperties?: Record<string, string | number | boolean | null>,
): Record<string, unknown> {
  if (!customProperties) return base;
  const out = { ...base };
  for (const [key, val] of Object.entries(customProperties)) {
    if (RESERVED_CONTACT_KEYS.has(key)) {
      throw unprocessable(
        `Custom property '${key}' conflicts with a standard Loops contact field; pass it directly instead.`,
      );
    }
    out[key] = val;
  }
  return out;
}

function requireWriteOutcome(body: unknown, action: string, requireId: boolean): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      502,
      `Loops ${action} returned an empty or malformed 2xx response; inspect the contact or event state before retrying.`,
      { code: "loops_outcome_unknown" },
    );
  }
  const obj = body as Record<string, unknown>;
  if (obj.success !== true) {
    throw new HttpError(
      502,
      `Loops ${action} returned an incomplete 2xx response (success !== true); inspect the contact or event state before retrying.`,
      { code: "loops_outcome_unknown" },
    );
  }
  if (requireId && (typeof obj.id !== "string" || obj.id.trim().length === 0)) {
    throw new HttpError(
      502,
      `Loops ${action} returned an incomplete 2xx response without a contact ID; inspect the contact before retrying.`,
      { code: "loops_outcome_unknown" },
    );
  }
  return obj;
}

function loopsHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Loops rejected the API key. Reconnect Loops with a valid API key.", {
      code: "loops_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Loops denied access to this resource.", { code: "loops_forbidden" });
  }
  if (status === 404) {
    return new HttpError(404, "The requested Loops resource was not found.", { code: "loops_not_found" });
  }
  if (status === 409) {
    return new HttpError(409, "Loops reported a conflict (e.g. contact already exists).", { code: "loops_conflict" });
  }
  if (status === 429) {
    return new HttpError(429, "Loops rate-limited this request. Retry shortly.", { code: "loops_rate_limited" });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Loops rejected the request (HTTP ${status}).`, { code: "loops_bad_request" });
  }
  return new HttpError(502, `Loops API failed with HTTP ${status}.`, { code: "loops_upstream_error" });
}

export function loopsClient(
  headers: Record<string, string>,
  request: LoopsRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: LOOPS_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "loops_credential_missing",
        message: "Reconnect Loops with a valid Loops API key.",
        pattern: /^Bearer [^\s\r\n]+$/,
      },
      invalidEndpoint: {
        code: "loops_invalid_endpoint",
        message: "Loops request resolved outside the allowed Loops API origin.",
      },
      deadlineExceeded: {
        code: "loops_deadline_exceeded",
        message: "Loops request exceeded the execution deadline.",
      },
      inputLimit: {
        code: "loops_input_limit",
        message: "Loops request body exceeded the maximum allowed size.",
      },
      outputLimit: {
        code: "loops_output_limit",
        message: "Loops response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "loops_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Loops write request failed over the network; inspect the contact or event state before retrying."
            : "Loops read request failed over the network.",
        serverErrorMessage: "Loops returned a server error during a write; inspect the contact or event state before retrying.",
        interruptedMessage: "Loops write request was interrupted; inspect the contact or event state before retrying.",
        unparseableWriteMessage: "Loops write returned an unparseable response; inspect the contact or event state before retrying.",
      },
      invalidResponse: {
        code: "loops_invalid_response",
        message: "Loops returned an invalid JSON response.",
      },
      httpError: loopsHttpError,
    },
  });

  async function sendSanitized(options: Parameters<typeof transport.send>[0]): Promise<unknown> {
    const response = await transport.send(options);
    return transport.sanitize(response.body);
  }

  async function probe() {
    const body = await sendSanitized({ method: "GET", path: "/api-key" });
    const obj = asObject(body, "API key check");
    if (obj.success !== true) {
      throw new HttpError(502, "Loops API key verification did not confirm success.", {
        code: "loops_invalid_response",
      });
    }
    return {
      ok: true,
      teamName: typeof obj.teamName === "string" ? obj.teamName : null,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const op = loopsOperations.find((entry) => entry.name === name);
    if (!op) throw notFound(`Unknown Loops tool: ${name}`);

    const parsed = op.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw unprocessable(
        issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid Loops arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    switch (name) {
      case "loops_test_api_key": {
        return probe();
      }
      case "loops_list_mailing_lists": {
        const body = await sendSanitized({ method: "GET", path: "/lists" });
        const items = asArray(body, "mailing lists");
        return { count: items.length, mailingLists: items };
      }
      case "loops_list_contact_properties": {
        const list = args.list as "all" | "custom" | undefined;
        const body = await sendSanitized({
          method: "GET",
          path: "/contacts/properties",
          query: list ? { list } : undefined,
        });
        const items = asArray(body, "contact properties");
        return { count: items.length, properties: items };
      }
      case "loops_list_transactional_emails": {
        const perPage = args.perPage as number | undefined;
        const cursor = args.cursor as string | undefined;
        const query: Record<string, string | number> = {};
        if (perPage !== undefined) query.perPage = perPage;
        if (cursor !== undefined) query.cursor = cursor;
        const body = await sendSanitized({
          method: "GET",
          path: "/transactional",
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        const obj = asObject(body, "transactional emails");
        const data = asArray(obj.data, "transactional emails");
        return {
          pagination: obj.pagination && typeof obj.pagination === "object" ? obj.pagination : null,
          count: data.length,
          transactionalEmails: data,
        };
      }
      case "loops_find_contact": {
        const query: Record<string, string> = {};
        if (typeof args.email === "string") query.email = args.email;
        if (typeof args.userId === "string") query.userId = args.userId;
        const body = await sendSanitized({
          method: "GET",
          path: "/contacts/find",
          query,
        });
        const contacts = asArray(body, "contact lookup");
        return { count: contacts.length, contacts };
      }
      case "loops_create_contact": {
        const { customProperties, ...rest } = args as Record<string, unknown> & {
          customProperties?: Record<string, string | number | boolean | null>;
        };
        const jsonBody = mergeCustomProperties(rest, customProperties);
        const body = await sendSanitized({
          method: "POST",
          path: "/contacts/create",
          jsonBody,
        });
        return requireWriteOutcome(body, "create_contact", true);
      }
      case "loops_update_contact": {
        const { customProperties, ...rest } = args as Record<string, unknown> & {
          customProperties?: Record<string, string | number | boolean | null>;
        };
        const jsonBody = mergeCustomProperties(rest, customProperties);
        const body = await sendSanitized({
          method: "PUT",
          path: "/contacts/update",
          jsonBody,
        });
        return requireWriteOutcome(body, "update_contact", true);
      }
      case "loops_send_event": {
        const { idempotencyKey, ...payload } = args as Record<string, unknown> & {
          idempotencyKey?: string;
        };
        const body = await sendSanitized({
          method: "POST",
          path: "/events/send",
          jsonBody: payload,
          headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
        });
        return requireWriteOutcome(body, "send_event", false);
      }
      default:
        throw notFound(`Unknown Loops tool: ${name}`);
    }
  }

  return { probe, invoke };
}
