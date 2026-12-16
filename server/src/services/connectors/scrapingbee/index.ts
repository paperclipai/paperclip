import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { SCRAPINGBEE_API_URL, scrapingbeeOperations } from "./catalog.js";
export {
  SCRAPINGBEE_API_URL,
  SCRAPINGBEE_METHOD,
  SCRAPINGBEE_TOOLS,
  isCurrentScrapingbeeCatalogEntry,
  isScrapingbeeConnection,
  scrapingbeeRisk,
} from "./catalog.js";

export type ScrapingbeeRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

export function scrapingbeeClient(
  headers: Record<string, string>,
  request: ScrapingbeeRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const wireRequest: ScrapingbeeRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const auth = nextHeaders.get("authorization");
    let targetUrl = url;
    if (auth?.startsWith("Bearer ")) {
      nextHeaders.delete("authorization");
      const parsed = new URL(url);
      parsed.searchParams.set("api_key", auth.slice(7));
      targetUrl = parsed.toString();
    }
    return request(targetUrl, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: SCRAPINGBEE_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "scrapingbee_credential_missing",
        message: "Reconnect ScrapingBee to restore its API key.",
      },
      invalidEndpoint: { code: "scrapingbee_invalid_endpoint", message: "Unexpected ScrapingBee endpoint." },
      deadlineExceeded: { code: "scrapingbee_deadline_exceeded", message: "The ScrapingBee request timed out." },
      inputLimit: { code: "scrapingbee_input_limit", message: "The ScrapingBee request exceeds 4 MiB." },
      outputLimit: { code: "scrapingbee_output_limit", message: "ScrapingBee's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "scrapingbee_outcome_unknown",
        transportMessage: () => "ScrapingBee did not return a result. Retry or check your credit usage.",
        serverErrorMessage: "ScrapingBee reported an upstream error while processing the request.",
        interruptedMessage: "ScrapingBee's response was interrupted.",
        unparseableWriteMessage: "ScrapingBee returned an unreadable response.",
      },
      invalidResponse: { code: "scrapingbee_invalid_response", message: "ScrapingBee returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "scrapingbee_request_failed",
          status === 401 || status === 403
            ? "ScrapingBee denied access. Check your API key and credit balance, then reconnect."
            : status === 429
              ? "ScrapingBee rate limited this request. Wait before retrying."
              : "ScrapingBee could not complete this request. Check the target URL and parameters and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({ path: "/usage", method: "GET" });
    const usage = record(response.body);
    if (typeof usage.max_api_credit !== "number" || typeof usage.used_api_credit !== "number") {
      throw failure(502, "scrapingbee_invalid_response", "ScrapingBee did not return valid usage metrics.");
    }
    return sanitize(pick(usage, [
      "max_api_credit", "used_api_credit", "max_concurrency",
      "current_concurrency", "renewal_subscription_date",
    ]));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = scrapingbeeOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "scrapingbee_tool_not_found", "ScrapingBee action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "scrapingbee_arguments_invalid", "Invalid ScrapingBee action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "scrapingbee_get_usage":
        return probe();
      case "scrapingbee_scrape_url": {
        const format = typeof args.format === "string" ? args.format : "markdown";
        const query = compact({
          url: args.url,
          json_response: true,
          render_js: args.renderJs ?? false,
          premium_proxy: args.premiumProxy,
          country_code: args.countryCode,
          block_resources: args.blockResources,
          return_page_markdown: format === "markdown" ? true : undefined,
          return_page_text: format === "text" ? true : undefined,
        });
        const response = await transport.send({ path: "/", method: "GET", query });
        const data = record(response.body);
        if (typeof data.body !== "string") {
          throw failure(502, "scrapingbee_invalid_response", "ScrapingBee did not return a page body.");
        }
        result = {
          body: data.body,
          resolvedUrl: typeof data["resolved-url"] === "string" ? data["resolved-url"] : undefined,
          statusCode: typeof data["initial-status-code"] === "number" ? data["initial-status-code"] : undefined,
          cost: typeof data.cost === "number" ? data.cost : undefined,
          type: typeof data.type === "string" ? data.type : format,
        };
        break;
      }
      case "scrapingbee_extract_url": {
        const query = compact({
          url: args.url,
          json_response: true,
          render_js: args.renderJs ?? false,
          country_code: args.countryCode,
          extract_rules: JSON.stringify(args.extractRules),
        });
        const response = await transport.send({ path: "/", method: "GET", query });
        const data = record(response.body);
        if (data.body === undefined) {
          throw failure(502, "scrapingbee_invalid_response", "ScrapingBee did not return extracted data.");
        }
        result = {
          extracted: data.body,
          resolvedUrl: typeof data["resolved-url"] === "string" ? data["resolved-url"] : undefined,
          statusCode: typeof data["initial-status-code"] === "number" ? data["initial-status-code"] : undefined,
          cost: typeof data.cost === "number" ? data.cost : undefined,
        };
        break;
      }
      case "scrapingbee_google_search": {
        const query = compact({
          search: args.search,
          search_type: args.searchType,
          country_code: args.countryCode,
          language: args.language,
          nb_results: args.nbResults,
          page: args.page,
        });
        const response = await transport.send({ path: "/store/google", method: "GET", query });
        const data = record(response.body);
        if (!Array.isArray(data.organic_results) && !Array.isArray(data.news_results) && !Array.isArray(data.local_results)) {
          throw failure(502, "scrapingbee_invalid_response", "ScrapingBee did not return valid Google search results.");
        }
        result = pick(data, [
          "meta_data", "organic_results", "news_results", "local_results",
          "questions", "related_queries", "top_stories",
        ]);
        break;
      }
      default:
        throw failure(404, "scrapingbee_tool_not_found", "ScrapingBee action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
