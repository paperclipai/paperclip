import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TINYURL_API_URL, tinyurlOperations } from "./catalog.js";
export {
  TINYURL_API_URL,
  TINYURL_METHOD,
  TINYURL_TOOLS,
  tinyurlRisk,
  isCurrentTinyurlCatalogEntry,
  isTinyurlConnection,
} from "./catalog.js";

export type TinyurlRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: readonly string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const linkFields = [
  "domain",
  "alias",
  "tiny_url",
  "url",
  "deleted",
  "archived",
  "analytics",
  "tags",
  "created_at",
  "expires_at",
  "hits",
  "description",
] as const;

function assertReadEnvelope(raw: Record<string, unknown>) {
  if (raw.code !== 0) {
    throw failure(502, "tinyurl_invalid_response", "TinyURL returned an unsuccessful API envelope.");
  }
  return raw;
}

function assertWriteData(raw: Record<string, unknown>, kind: string): Record<string, unknown> {
  if (raw.code !== 0) {
    throw failure(
      502,
      "tinyurl_outcome_unknown",
      `TinyURL returned an unconfirmed ${kind} envelope. Inspect TinyURL before retrying to avoid duplicates.`,
    );
  }
  const data = record(raw.data);
  if (typeof data.alias !== "string" || data.alias.trim().length === 0) {
    throw failure(
      502,
      "tinyurl_outcome_unknown",
      `TinyURL returned an unconfirmed ${kind} response without an alias. Inspect TinyURL before retrying.`,
    );
  }
  return data;
}

export function tinyurlClient(
  headers: Record<string, string>,
  request: TinyurlRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TINYURL_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "tinyurl_credential_missing",
        message: "Reconnect TinyURL to restore its API token.",
      },
      invalidEndpoint: { code: "tinyurl_invalid_endpoint", message: "Unexpected TinyURL endpoint." },
      deadlineExceeded: {
        code: "tinyurl_deadline_exceeded",
        message: "The TinyURL request timed out. A submitted operation may still complete; inspect TinyURL before retrying.",
      },
      inputLimit: { code: "tinyurl_input_limit", message: "The TinyURL request exceeds 4 MiB." },
      outputLimit: { code: "tinyurl_output_limit", message: "TinyURL's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "tinyurl_outcome_unknown",
        transportMessage: () => "TinyURL did not return a result. A submitted operation may still complete; inspect TinyURL before retrying.",
        serverErrorMessage: "TinyURL reported an error after this write. The operation may have completed; inspect TinyURL before retrying.",
        interruptedMessage: "TinyURL's response was interrupted. Inspect TinyURL before retrying.",
        unparseableWriteMessage: "TinyURL returned an unreadable response after the write was submitted. Inspect TinyURL before retrying.",
      },
      invalidResponse: { code: "tinyurl_invalid_response", message: "TinyURL returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 405, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "tinyurl_request_failed",
          status === 401 || status === 403
            ? "TinyURL rejected this API token. Reconnect TinyURL with a valid API token."
            : status === 404
              ? "TinyURL could not find the requested short link."
              : status === 429
                ? "TinyURL rate-limited this request. Retry later."
                : status === 400 || status === 409 || status === 422
                  ? "TinyURL rejected the request parameters."
                  : `TinyURL returned HTTP ${responseStatus}.`,
        );
      },
    },
  });

  async function send(
    path: string,
    method: "GET" | "POST" | "PATCH" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function sendWrite(path: string, method: "POST" | "PATCH", body: Record<string, unknown>) {
    try {
      return record(await send(path, method, body));
    } catch (error) {
      if (error instanceof HttpError && error.status === 504) {
        throw failure(
          504,
          "tinyurl_outcome_unknown",
          "The TinyURL write timed out before confirmation. The link change may already have applied; inspect TinyURL before retrying.",
        );
      }
      throw error;
    }
  }

  const probe = async () => {
    const raw = assertReadEnvelope(record(await send("/urls/available/count")));
    const data = record(raw.data);
    if (typeof data.count !== "number") {
      throw failure(502, "tinyurl_invalid_response", "TinyURL did not return a valid link count.");
    }
    return transport.sanitize({ ok: true, availableCount: data.count });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = tinyurlOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "tinyurl_unknown_tool", `Unknown TinyURL tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "tinyurl_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid TinyURL arguments.");
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "tinyurl_count_links") {
      const linkType = (args.type as string | undefined) ?? "available";
      const raw = assertReadEnvelope(record(await send(`/urls/${linkType}/count`, "GET", undefined, {
        from: args.from,
        to: args.to,
      })));
      const data = record(raw.data);
      if (typeof data.count !== "number") {
        throw failure(502, "tinyurl_invalid_response", "TinyURL returned an invalid count response.");
      }
      return transport.sanitize({ type: linkType, count: data.count });
    }

    if (name === "tinyurl_list_links") {
      const linkType = (args.type as string | undefined) ?? "available";
      const raw = assertReadEnvelope(record(await send(`/urls/${linkType}`, "GET", undefined, {
        from: args.from,
        to: args.to,
      })));
      if (!Array.isArray(raw.data)) {
        throw failure(502, "tinyurl_invalid_response", "TinyURL returned an invalid link list response.");
      }
      const links = raw.data.map(item => pick(item, linkFields));
      return transport.sanitize({ type: linkType, count: links.length, links });
    }

    if (name === "tinyurl_get_link") {
      const domain = encodeURIComponent(String(args.domain ?? "tinyurl.com"));
      const alias = encodeURIComponent(String(args.alias));
      const raw = assertReadEnvelope(record(await send(`/alias/${domain}/${alias}`)));
      const data = record(raw.data);
      if (typeof data.alias !== "string") {
        throw failure(502, "tinyurl_invalid_response", "TinyURL returned an invalid link detail response.");
      }
      return transport.sanitize({ link: pick(data, linkFields) });
    }

    if (name === "tinyurl_create_link") {
      const payload: Record<string, unknown> = {
        url: args.url,
        domain: args.domain ?? "tinyurl.com",
      };
      if (args.alias !== undefined) payload.alias = args.alias;
      if (args.tags !== undefined) payload.tags = (args.tags as string[]).join(",");
      if (args.expiresAt !== undefined) payload.expires_at = args.expiresAt;
      if (args.description !== undefined) payload.description = args.description;
      const raw = await sendWrite("/create", "POST", payload);
      const data = assertWriteData(raw, "create link");
      if (typeof data.tiny_url !== "string" || data.tiny_url.trim().length === 0) {
        throw failure(
          502,
          "tinyurl_outcome_unknown",
          "TinyURL returned an unconfirmed create link response without tiny_url. Inspect TinyURL before retrying.",
        );
      }
      return transport.sanitize({ link: pick(data, linkFields) });
    }

    if (name === "tinyurl_update_link") {
      const payload: Record<string, unknown> = {
        domain: args.domain ?? "tinyurl.com",
        alias: args.alias,
      };
      if (args.newDomain !== undefined) payload.new_domain = args.newDomain;
      if (args.newAlias !== undefined) payload.new_alias = args.newAlias;
      if (args.tags !== undefined) payload.tags = (args.tags as string[]).join(",");
      if (args.expiresAt !== undefined) payload.expires_at = args.expiresAt;
      if (args.description !== undefined) payload.description = args.description;
      const raw = await sendWrite("/update", "PATCH", payload);
      const data = assertWriteData(raw, "update link");
      return transport.sanitize({ link: pick(data, linkFields) });
    }

    if (name === "tinyurl_change_destination") {
      const payload: Record<string, unknown> = {
        domain: args.domain ?? "tinyurl.com",
        alias: args.alias,
        url: args.url,
      };
      const raw = await sendWrite("/change", "PATCH", payload);
      const data = assertWriteData(raw, "change destination");
      if (data.alias !== args.alias) {
        throw failure(
          502,
          "tinyurl_outcome_unknown",
          "TinyURL returned a mismatched alias after changing destination. Inspect TinyURL before retrying.",
        );
      }
      return transport.sanitize({ link: pick(data, linkFields) });
    }

    if (name === "tinyurl_archive_link") {
      const payload: Record<string, unknown> = {
        domain: args.domain ?? "tinyurl.com",
        alias: args.alias,
      };
      const raw = await sendWrite("/archive", "PATCH", payload);
      const data = assertWriteData(raw, "archive link");
      if (data.archived !== true || data.alias !== args.alias) {
        throw failure(
          502,
          "tinyurl_outcome_unknown",
          "TinyURL did not confirm that the link was archived. Inspect TinyURL before retrying.",
        );
      }
      return transport.sanitize({ link: pick(data, linkFields) });
    }

    throw failure(404, "tinyurl_unknown_tool", `Unknown TinyURL tool: ${name}`);
  }

  return { probe, invoke };
}
