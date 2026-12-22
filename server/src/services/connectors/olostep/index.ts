import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { OLOSTEP_API_URL, olostepOperations } from "./catalog.js";
export {
  OLOSTEP_API_URL,
  OLOSTEP_METHOD,
  OLOSTEP_TOOLS,
  isCurrentOlostepCatalogEntry,
  isOlostepConnection,
  olostepRisk,
} from "./catalog.js";

export type OlostepRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function summarizeScrape(raw: unknown): Record<string, unknown> {
  const row = record(raw);
  const result = record(row.result);
  return {
    id: typeof row.id === "string" ? row.id : null,
    url: typeof row.url === "string" ? row.url : null,
    retrieveId: typeof row.retrieve_id === "string" ? row.retrieve_id : null,
    created: typeof row.created === "number" ? row.created : null,
    fromCache: typeof row.from_cache === "boolean" ? row.from_cache : null,
    markdownContent: typeof result.markdown_content === "string" ? result.markdown_content : null,
    textContent: typeof result.text_content === "string" ? result.text_content : null,
    htmlContent: typeof result.html_content === "string" ? result.html_content : null,
    jsonContent: result.json_content ?? null,
    markdownHostedUrl: typeof result.markdown_hosted_url === "string" ? result.markdown_hosted_url : null,
    htmlHostedUrl: typeof result.html_hosted_url === "string" ? result.html_hosted_url : null,
    jsonHostedUrl: typeof result.json_hosted_url === "string" ? result.json_hosted_url : null,
  };
}

function summarizeCrawl(raw: unknown): Record<string, unknown> {
  const row = record(raw);
  return {
    id: typeof row.id === "string" ? row.id : null,
    status: typeof row.status === "string" ? row.status : null,
    startUrl: typeof row.start_url === "string" ? row.start_url : null,
    pagesCount: typeof row.pages_count === "number" ? row.pages_count : null,
    maxPages: typeof row.max_pages === "number" ? row.max_pages : null,
    created: typeof row.created === "number" ? row.created : null,
  };
}

function summarizeCrawlPage(raw: unknown): Record<string, unknown> {
  const row = record(raw);
  return {
    id: typeof row.id === "string" ? row.id : null,
    url: typeof row.url === "string" ? row.url : null,
    retrieveId: typeof row.retrieve_id === "string" ? row.retrieve_id : null,
    isExternal: typeof row.is_external === "boolean" ? row.is_external : null,
    status: typeof row.status === "string" ? row.status : null,
  };
}

export function olostepClient(
  headers: Record<string, string>,
  request: OlostepRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: OLOSTEP_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "olostep_credential_missing",
        message: "Reconnect Olostep to restore its API key.",
      },
      invalidEndpoint: { code: "olostep_invalid_endpoint", message: "Unexpected Olostep endpoint." },
      deadlineExceeded: { code: "olostep_deadline_exceeded", message: "The Olostep request timed out." },
      inputLimit: { code: "olostep_input_limit", message: "The Olostep request exceeds 4 MiB." },
      outputLimit: { code: "olostep_output_limit", message: "Olostep's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "olostep_outcome_unknown",
        transportMessage: () => "Olostep did not return a result. Inspect crawl jobs before retrying.",
        serverErrorMessage: "Olostep reported an error after this crawl was submitted. Inspect crawl jobs before retrying.",
        interruptedMessage: "Olostep's response was interrupted.",
        unparseableWriteMessage: "Olostep returned an unreadable response after the crawl was submitted.",
      },
      invalidResponse: { code: "olostep_invalid_response", message: "Olostep returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "olostep_request_failed",
          status === 401 || status === 402 || status === 403
            ? "Olostep denied access. Check your API key and credit balance, then reconnect."
            : status === 429
              ? "Olostep rate limited this request. Wait before retrying."
              : status === 404
                ? "Olostep resource not found."
                : "Olostep could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({
      path: "/retrieve?retrieve_id=probe_check",
      method: "GET",
    });
    const body = record(response.body);
    if (body.success !== true) {
      throw failure(502, "olostep_invalid_response", "Olostep did not confirm API key validity.");
    }
    return sanitize({ authenticated: true, service: "olostep" });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = olostepOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "olostep_tool_not_found", "Olostep action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "olostep_arguments_invalid", "Invalid Olostep action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "olostep_scrape_url": {
        const body: Record<string, unknown> = {
          url_to_scrape: args.url,
          formats: Array.isArray(args.formats) ? args.formats : ["markdown"],
        };
        if (typeof args.country === "string") body.country = args.country.toUpperCase();
        if (typeof args.waitBeforeScraping === "number") body.wait_before_scraping = args.waitBeforeScraping;
        const response = await transport.send({ path: "/scrapes", method: "POST", jsonBody: body });
        result = { scrape: summarizeScrape(response.body) };
        break;
      }
      case "olostep_get_scrape": {
        const scrapeId = String(args.scrapeId);
        const response = await transport.send({ path: `/scrapes/${encodeURIComponent(scrapeId)}`, method: "GET" });
        result = { scrape: summarizeScrape(response.body) };
        break;
      }
      case "olostep_retrieve_content": {
        const retrieveId = String(args.retrieveId);
        const params = new URLSearchParams({ retrieve_id: retrieveId });
        if (Array.isArray(args.formats)) {
          for (const format of args.formats) {
            if (typeof format === "string") params.append("formats", format);
          }
        }
        const response = await transport.send({ path: `/retrieve?${params.toString()}`, method: "GET" });
        const raw = response.body;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw failure(502, "olostep_invalid_response", "Olostep returned an invalid retrieval response.");
        }
        const body = raw as Record<string, unknown>;
        if (body.success === false) {
          throw failure(502, "olostep_invalid_response", "Olostep reported an unsuccessful retrieval response.");
        }
        const hasRetrievalFields =
          body.success === true ||
          "markdown_content" in body ||
          "text_content" in body ||
          "html_content" in body ||
          "json_content" in body ||
          "markdown_hosted_url" in body ||
          "html_hosted_url" in body ||
          "json_hosted_url" in body;
        if (!hasRetrievalFields) {
          throw failure(502, "olostep_invalid_response", "Olostep returned an incomplete retrieval response.");
        }
        result = {
          retrieveId,
          success: body.success === true,
          sizeExceeded: typeof body.size_exceeded === "boolean" ? body.size_exceeded : false,
          markdownContent: typeof body.markdown_content === "string" ? body.markdown_content : null,
          textContent: typeof body.text_content === "string" ? body.text_content : null,
          htmlContent: typeof body.html_content === "string" ? body.html_content : null,
          jsonContent: body.json_content ?? null,
          markdownHostedUrl: typeof body.markdown_hosted_url === "string" ? body.markdown_hosted_url : null,
          htmlHostedUrl: typeof body.html_hosted_url === "string" ? body.html_hosted_url : null,
          jsonHostedUrl: typeof body.json_hosted_url === "string" ? body.json_hosted_url : null,
        };
        break;
      }
      case "olostep_map_website": {
        const body: Record<string, unknown> = { url: args.url };
        if (typeof args.searchQuery === "string") body.search_query = args.searchQuery;
        if (typeof args.topN === "number") body.top_n = args.topN;
        if (typeof args.includeSubdomain === "boolean") body.include_subdomain = args.includeSubdomain;
        const response = await transport.send({ path: "/maps", method: "POST", jsonBody: body });
        const value = record(response.body);
        const urls = Array.isArray(value.urls)
          ? value.urls.filter((entry): entry is string => typeof entry === "string")
          : [];
        result = {
          id: typeof value.id === "string" ? value.id : null,
          urlsCount: typeof value.urls_count === "number" ? value.urls_count : urls.length,
          urls,
        };
        break;
      }
      case "olostep_get_crawl": {
        const crawlId = String(args.crawlId);
        const response = await transport.send({ path: `/crawls/${encodeURIComponent(crawlId)}`, method: "GET" });
        result = { crawl: summarizeCrawl(response.body) };
        break;
      }
      case "olostep_list_crawl_pages": {
        const crawlId = String(args.crawlId);
        const limit = typeof args.limit === "number" ? args.limit : 25;
        const params = new URLSearchParams({ limit: String(limit) });
        if (typeof args.cursor === "string") params.set("cursor", args.cursor);
        const response = await transport.send({
          path: `/crawls/${encodeURIComponent(crawlId)}/pages?${params.toString()}`,
          method: "GET",
        });
        const value = record(response.body);
        const pages = Array.isArray(value.pages) ? value.pages.map(summarizeCrawlPage) : [];
        const nextCursor = typeof value.cursor === "string" && value.cursor.length > 0 ? value.cursor : null;
        result = {
          crawlId,
          pages,
          nextCursor,
          hasNext: nextCursor !== null,
        };
        break;
      }
      case "olostep_start_crawl": {
        const body: Record<string, unknown> = { start_url: args.startUrl };
        if (typeof args.maxPages === "number") body.max_pages = args.maxPages;
        if (typeof args.maxDepth === "number") body.max_depth = args.maxDepth;
        if (Array.isArray(args.includeUrls)) body.include_urls = args.includeUrls;
        if (Array.isArray(args.excludeUrls)) body.exclude_urls = args.excludeUrls;
        const response = await transport.send({ path: "/crawls", method: "POST", jsonBody: body });
        const value = record(response.body);
        if (typeof value.id !== "string" || value.id.length === 0) {
          throw failure(
            502,
            "olostep_outcome_unknown",
            "Olostep returned an incomplete response when starting the crawl. Inspect crawl jobs before retrying.",
          );
        }
        result = { crawl: summarizeCrawl(value) };
        break;
      }
      default:
        throw failure(404, "olostep_tool_not_found", "Olostep action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
