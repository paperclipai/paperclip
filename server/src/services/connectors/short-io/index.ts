import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  isCurrentShortIoCatalogEntry,
  isShortIoConnection,
  SHORT_IO_API_URL,
  SHORT_IO_TOOLS,
  shortIoOperations,
  shortIoRisk,
} from "./catalog.js";

export {
  isCurrentShortIoCatalogEntry,
  isShortIoConnection,
  SHORT_IO_API_URL,
  SHORT_IO_TOOLS,
  shortIoRisk,
};

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const operationsByName = new Map(shortIoOperations.map((op) => [op.name, op]));

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function expectObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) {
    if (isWrite) {
      throw failure(
        502,
        "short_io_outcome_unknown",
        `Short.io returned an incomplete ${label} write response. Inspect existing links via short_io_list_links before retrying.`,
      );
    }
    throw failure(502, "short_io_invalid_response", `Short.io returned a malformed ${label} response.`);
  }
  return rec;
}

function expectArray(body: unknown, label: string): unknown[] {
  if (!Array.isArray(body)) {
    throw failure(502, "short_io_invalid_response", `Short.io returned a malformed ${label} list response.`);
  }
  return body;
}

function summarizeDomain(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  return {
    id: rec.id ?? null,
    hostname: rec.hostname ?? null,
    state: rec.state ?? null,
    httpsLinks: rec.httpsLinks ?? null,
    linkType: rec.linkType ?? null,
    createdAt: rec.createdAt ?? null,
    updatedAt: rec.updatedAt ?? null,
  };
}

function summarizeLink(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  return {
    id: rec.idString ?? rec.id ?? null,
    shortURL: rec.shortURL ?? null,
    secureShortURL: rec.secureShortURL ?? null,
    originalURL: rec.originalURL ?? null,
    path: rec.path ?? null,
    title: rec.title ?? null,
    tags: Array.isArray(rec.tags) ? rec.tags : [],
    archived: rec.archived ?? false,
    redirectType: rec.redirectType ?? null,
    domainId: rec.DomainId ?? rec.domainId ?? null,
    createdAt: rec.createdAt ?? null,
    updatedAt: rec.updatedAt ?? null,
  };
}

function extractRawKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const trimmed = value.trim();
      const raw = /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
      if (raw) return raw;
    }
  }
  return "";
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = operationsByName.get(name);
  if (!operation) {
    throw failure(404, "short_io_tool_not_found", "Short.io action not found.");
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(400, "short_io_invalid_input", `Invalid Short.io input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function shortIoClient(
  headers: Record<string, string>,
  request: RequestFn = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractRawKey(headers);
  if (!apiKey) {
    throw failure(422, "short_io_missing_credentials", "Short.io API key is missing.");
  }

  const rawAuthRequest: RequestFn = async (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.set("Authorization", apiKey);
    nextHeaders.set("Accept", "application/json");
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: rawAuthRequest,
    baseUrl: SHORT_IO_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "short_io_missing_credentials",
        message: "Short.io API key is missing.",
      },
      invalidEndpoint: {
        code: "short_io_invalid_endpoint",
        message: "Short.io endpoint URL is not allowed.",
      },
      deadlineExceeded: {
        code: "short_io_deadline_exceeded",
        message: "Short.io request timed out.",
      },
      inputLimit: {
        code: "short_io_input_too_large",
        message: "Short.io request payload exceeded size limit.",
      },
      outputLimit: {
        code: "short_io_output_limit",
        message: "Short.io response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "short_io_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Short.io write failed due to a network error; the link change may have completed. Inspect existing links before retrying."
            : "Short.io request failed due to a network error.",
        serverErrorMessage:
          "Short.io returned an upstream server error; the link change may have completed. Inspect existing links before retrying.",
        interruptedMessage:
          "Short.io response stream was interrupted; the link change may have completed. Inspect existing links before retrying.",
        unparseableWriteMessage:
          "Short.io returned an unparseable write response; the link change may have completed. Inspect existing links before retrying.",
      },
      invalidResponse: {
        code: "short_io_invalid_response",
        message: "Short.io returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "Short.io authentication failed.", { code: "short_io_auth_failed" });
        }
        if (status === 429) {
          return new HttpError(429, "Short.io rate limit exceeded.", { code: "short_io_rate_limited" });
        }
        return new HttpError(status, `Short.io API request failed with HTTP ${status}.`, { code: "short_io_http_error" });
      },
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function sendWrite(
    path: string,
    jsonBody: Record<string, unknown>,
    label: string,
  ): Promise<Record<string, unknown>> {
    let res;
    try {
      res = await transport.send({ path, method: "POST", jsonBody });
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw failure(
          504,
          "short_io_outcome_unknown",
          `Short.io ${label} timed out; the change may have completed. Inspect existing links before retrying.`,
        );
      }
      throw err;
    }
    return expectObject(res.body, label, true);
  }

  async function probe() {
    const res = await transport.send({ path: "/api/domains", method: "GET" });
    const domains = expectArray(res.body, "domains").map(summarizeDomain);
    return sanitize({
      status: "ok",
      domainCount: domains.length,
      primaryDomain: domains[0]?.hostname ?? null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "short_io_list_domains": {
        const res = await transport.send({ path: "/api/domains", method: "GET" });
        const domains = expectArray(res.body, "domains").map(summarizeDomain);
        return sanitize({ count: domains.length, domains });
      }
      case "short_io_list_links": {
        const query: Record<string, unknown> = { domain_id: args.domainId };
        if (args.limit !== undefined) query.limit = args.limit;
        if (typeof args.pageToken === "string") query.pageToken = args.pageToken;
        const res = await transport.send({ path: "/api/links", method: "GET", query });
        const rec = expectObject(res.body, "links");
        if (!Array.isArray(rec.links)) {
          throw failure(502, "short_io_invalid_response", "Short.io list links response did not include a links array.");
        }
        const links = rec.links.map(summarizeLink);
        return sanitize({
          count: typeof rec.count === "number" ? rec.count : links.length,
          nextPageToken: typeof rec.nextPageToken === "string" ? rec.nextPageToken : null,
          links,
        });
      }
      case "short_io_expand_link": {
        const res = await transport.send({
          path: "/links/expand",
          method: "GET",
          query: {
            domain: String(args.domain),
            path: String(args.path),
          },
        });
        return sanitize(summarizeLink(expectObject(res.body, "expanded link")));
      }
      case "short_io_get_link_by_original_url": {
        const res = await transport.send({
          path: "/links/by-original-url",
          method: "GET",
          query: {
            domain: String(args.domain),
            originalURL: String(args.originalURL),
          },
        });
        return sanitize(summarizeLink(expectObject(res.body, "link lookup")));
      }
      case "short_io_create_link": {
        const jsonBody: Record<string, unknown> = {
          domain: args.domain,
          originalURL: args.originalURL,
        };
        if (args.path !== undefined) jsonBody.path = args.path;
        if (args.title !== undefined) jsonBody.title = args.title;
        if (args.tags !== undefined) jsonBody.tags = args.tags;
        if (args.allowDuplicates !== undefined) jsonBody.allowDuplicates = args.allowDuplicates;
        const rec = await sendWrite("/links", jsonBody, "create link");
        const id = rec.idString ?? rec.id;
        if (typeof id !== "string" || id.trim().length === 0) {
          throw failure(
            502,
            "short_io_outcome_unknown",
            "Short.io create link response omitted link id. Inspect existing links before retrying.",
          );
        }
        return sanitize(summarizeLink(rec));
      }
      case "short_io_update_link": {
        const linkId = encodeURIComponent(String(args.linkId));
        const jsonBody: Record<string, unknown> = {};
        if (args.originalURL !== undefined) jsonBody.originalURL = args.originalURL;
        if (args.path !== undefined) jsonBody.path = args.path;
        if (args.title !== undefined) jsonBody.title = args.title;
        if (args.tags !== undefined) jsonBody.tags = args.tags;
        if (args.archived !== undefined) jsonBody.archived = args.archived;
        if (Object.keys(jsonBody).length === 0) {
          throw failure(400, "short_io_invalid_input", "Provide at least one field to update on the Short.io link.");
        }
        const rec = await sendWrite(`/links/${linkId}`, jsonBody, "update link");
        const id = rec.idString ?? rec.id;
        if (typeof id !== "string" || id.trim().length === 0) {
          throw failure(
            502,
            "short_io_outcome_unknown",
            "Short.io update link response omitted link id. Inspect existing links before retrying.",
          );
        }
        return sanitize(summarizeLink(rec));
      }
      case "short_io_archive_link": {
        const rec = await sendWrite("/links/archive", { link_id: args.linkId }, "archive link");
        if (rec.success !== true) {
          throw failure(
            502,
            "short_io_outcome_unknown",
            "Short.io archive link response did not confirm success. Inspect existing links before retrying.",
          );
        }
        return sanitize({ success: true, linkId: String(args.linkId) });
      }
      default:
        throw failure(404, "short_io_tool_not_found", "Short.io action not found.");
    }
  }

  return { probe, invoke };
}
