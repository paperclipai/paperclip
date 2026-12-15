import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import {
  DATAFORSEO_API_URL,
  DATAFORSEO_METHOD,
  DATAFORSEO_TOOLS,
  dataForSeoOperations,
  dataForSeoRisk,
  isCurrentDataForSeoCatalogEntry,
  isDataForSeoConnection,
} from "./catalog.js";

export {
  DATAFORSEO_API_URL,
  DATAFORSEO_METHOD,
  DATAFORSEO_TOOLS,
  dataForSeoOperations,
  dataForSeoRisk,
  isCurrentDataForSeoCatalogEntry,
  isDataForSeoConnection,
} from "./catalog.js";

export type DataForSeoRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_LOCATION_CODE = 2840;
const DEFAULT_LANGUAGE_CODE = "en";
const DEFAULT_SERP_DEPTH = 10;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

function redactValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, redactSecrets(k, secrets), {
        value: redactValue(v, secrets),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function mapDataForSeoStatus(statusCode: number, message: string): HttpError {
  if (statusCode === 40100 || statusCode === 40101) {
    return failure(401, "dataforseo_unauthorized", message);
  }
  if (statusCode === 40104 || statusCode === 40200 || statusCode === 40201 || statusCode === 40204) {
    return failure(403, "dataforseo_forbidden", message);
  }
  if (statusCode === 40202 || statusCode === 42900) {
    return failure(429, "dataforseo_rate_limited", message);
  }
  if ((statusCode >= 40000 && statusCode < 40100) || statusCode === 40501) {
    return failure(422, "dataforseo_arguments_invalid", message);
  }
  return failure(502, "dataforseo_request_failed", message);
}

function flattenTechnologies(raw: unknown): Array<{ category: string; name: string }> {
  const out: Array<{ category: string; name: string }> = [];
  const root = record(raw);
  if (!root) return out;
  for (const [group, groupVal] of Object.entries(root)) {
    const groupObj = record(groupVal);
    if (!groupObj) continue;
    for (const [subCategory, items] of Object.entries(groupObj)) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (typeof item === "string" && item.trim()) {
          out.push({ category: `${group}/${subCategory}`, name: item });
          if (out.length >= 100) return out;
        }
      }
    }
  }
  return out;
}

export function dataForSeoClient(
  headers: Record<string, string>,
  request: DataForSeoRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: rawToken } = extractBearerAuthorization(headers, {
    code: "dataforseo_credential_missing",
    message: "DataForSEO API credential is missing or invalid.",
  });

  const basicToken = rawToken.includes(":") ? Buffer.from(rawToken, "utf8").toString("base64") : rawToken;
  const secrets = [rawToken, basicToken];

  const wrappedRequest: DataForSeoRequest = (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.set("Authorization", `Basic ${basicToken}`);
    const wireMethod = outHeaders.get("x-dataforseo-wire-method");
    if (wireMethod) {
      outHeaders.delete("x-dataforseo-wire-method");
      return request(url, { ...init, method: wireMethod, headers: outHeaders });
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: DATAFORSEO_API_URL,
    headers: { Authorization: `Bearer ${rawToken}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: wrappedRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "dataforseo_credential_missing",
        message: "DataForSEO API credential is missing or invalid.",
      },
      invalidEndpoint: {
        code: "dataforseo_invalid_endpoint",
        message: "DataForSEO request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "dataforseo_deadline_exceeded",
        message: "DataForSEO request timed out before completing.",
      },
      inputLimit: {
        code: "dataforseo_input_limit",
        message: "DataForSEO request exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "dataforseo_output_limit",
        message: "DataForSEO response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "dataforseo_request_failed",
        transportMessage: () => "DataForSEO request failed due to a network error.",
        serverErrorMessage: "DataForSEO returned a server error.",
        interruptedMessage: "DataForSEO response was interrupted.",
        unparseableWriteMessage: "DataForSEO returned an invalid response.",
      },
      invalidResponse: {
        code: "dataforseo_invalid_response",
        message: "DataForSEO returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401) return failure(401, "dataforseo_unauthorized", "DataForSEO rejected the API credentials.");
        if (status === 403) return failure(403, "dataforseo_forbidden", "DataForSEO denied access to this resource.");
        if (status === 404) return failure(404, "dataforseo_not_found", "DataForSEO resource was not found.");
        if (status === 400 || status === 422) return failure(422, "dataforseo_arguments_invalid", "DataForSEO rejected the request parameters.");
        if (status === 429) return failure(429, "dataforseo_rate_limited", "DataForSEO rate limit exceeded.");
        return failure(502, "dataforseo_request_failed", `DataForSEO request failed (${status}).`);
      },
    },
  });

  function sanitizeError(error: unknown): HttpError {
    if (error instanceof HttpError) {
      const details = record(error.details) ?? {};
      const code = typeof details.code === "string" ? details.code : "dataforseo_request_failed";
      return failure(error.status, code, String(transport.sanitize(redactSecrets(error.message, secrets))));
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    return failure(502, "dataforseo_request_failed", String(transport.sanitize(redactSecrets(rawMessage, secrets))));
  }

  async function sendRead(path: string, postBody?: unknown): Promise<{
    task: Record<string, unknown>;
    cost: number | null;
  }> {
    let serialized: string | undefined;
    if (postBody !== undefined) {
      serialized = JSON.stringify(postBody);
      if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
        throw failure(422, "dataforseo_input_limit", "DataForSEO request exceeds the maximum allowed size.");
      }
    }
    try {
      const response = await transport.send({
        path,
        method: "GET",
        ...(serialized !== undefined
          ? {
              rawBody: serialized,
              headers: {
                "Content-Type": "application/json",
                "x-dataforseo-wire-method": "POST",
              },
            }
          : {}),
      });
      const cleaned = transport.sanitize(redactValue(response.body, secrets));
      const root = record(cleaned);
      if (!root || typeof root.status_code !== "number") {
        throw failure(502, "dataforseo_invalid_response", "DataForSEO returned an unexpected response envelope.");
      }
      if (root.status_code !== 20000) {
        const msg = typeof root.status_message === "string" ? root.status_message : `DataForSEO error (${root.status_code}).`;
        throw mapDataForSeoStatus(root.status_code, msg);
      }
      if (!Array.isArray(root.tasks) || root.tasks.length === 0) {
        throw failure(502, "dataforseo_invalid_response", "DataForSEO response omitted task results.");
      }
      const task = record(root.tasks[0]);
      if (!task || typeof task.status_code !== "number") {
        throw failure(502, "dataforseo_invalid_response", "DataForSEO returned a malformed task entry.");
      }
      if (task.status_code !== 20000) {
        const msg = typeof task.status_message === "string" ? task.status_message : `DataForSEO task error (${task.status_code}).`;
        throw mapDataForSeoStatus(task.status_code, msg);
      }
      return {
        task,
        cost: typeof root.cost === "number" ? root.cost : typeof task.cost === "number" ? task.cost : null,
      };
    } catch (error) {
      throw sanitizeError(error);
    }
  }

  async function probe() {
    const { task } = await sendRead("/v3/appendix/user_data");
    const first = Array.isArray(task.result) ? record(task.result[0]) : null;
    if (!first) {
      throw failure(502, "dataforseo_invalid_response", "DataForSEO user_data probe returned an empty result.");
    }
    const money = record(first.money);
    return {
      ok: true,
      balance: typeof money?.balance === "number" ? money.balance : null,
      timezone: typeof first.timezone === "string" ? first.timezone : null,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = dataForSeoOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "dataforseo_tool_not_found", `Unknown DataForSEO tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "dataforseo_arguments_invalid", "Invalid DataForSEO action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "dataforseo_get_account_info": {
        const { task } = await sendRead("/v3/appendix/user_data");
        const first = Array.isArray(task.result) ? record(task.result[0]) : null;
        if (!first) {
          throw failure(502, "dataforseo_invalid_response", "DataForSEO returned an empty user_data result.");
        }
        const money = record(first.money);
        const limits = record(money?.limits);
        const day = record(limits?.day);
        return {
          timezone: typeof first.timezone === "string" ? first.timezone : null,
          balance: typeof money?.balance === "number" ? money.balance : null,
          totalDeposited: typeof money?.total === "number" ? money.total : null,
          dailySpendLimit: typeof day?.total === "number" ? day.total : null,
        };
      }

      case "dataforseo_google_serp_live": {
        const keyword = args.keyword as string;
        const locationCode = typeof args.locationCode === "number" ? args.locationCode : DEFAULT_LOCATION_CODE;
        const languageCode = typeof args.languageCode === "string" ? args.languageCode : DEFAULT_LANGUAGE_CODE;
        const device = typeof args.device === "string" ? args.device : "desktop";
        const depth = typeof args.depth === "number" ? args.depth : DEFAULT_SERP_DEPTH;
        const { task, cost } = await sendRead("/v3/serp/google/organic/live/advanced", [
          {
            keyword,
            location_code: locationCode,
            language_code: languageCode,
            device,
            depth,
          },
        ]);
        const first = Array.isArray(task.result) ? record(task.result[0]) : null;
        if (!first) {
          throw failure(502, "dataforseo_invalid_response", "DataForSEO SERP returned an empty result.");
        }
        const rawItems = Array.isArray(first.items) ? first.items : [];
        const items = rawItems
          .map((item) => record(item))
          .filter((item): item is Record<string, unknown> => item !== null)
          .slice(0, depth)
          .map((item) => ({
            type: typeof item.type === "string" ? item.type : null,
            rankGroup: typeof item.rank_group === "number" ? item.rank_group : null,
            rankAbsolute: typeof item.rank_absolute === "number" ? item.rank_absolute : null,
            domain: typeof item.domain === "string" ? item.domain : null,
            title: typeof item.title === "string" ? item.title : null,
            url: typeof item.url === "string" ? item.url : null,
            description: typeof item.description === "string" ? item.description : null,
          }));
        return {
          keyword: typeof first.keyword === "string" ? first.keyword : keyword,
          seDomain: typeof first.se_domain === "string" ? first.se_domain : null,
          totalResultsCount: typeof first.se_results_count === "number" ? first.se_results_count : null,
          cost,
          items,
        };
      }

      case "dataforseo_google_ads_search_volume": {
        const keywords = args.keywords as string[];
        const locationCode = typeof args.locationCode === "number" ? args.locationCode : DEFAULT_LOCATION_CODE;
        const languageCode = typeof args.languageCode === "string" ? args.languageCode : DEFAULT_LANGUAGE_CODE;
        const { task, cost } = await sendRead("/v3/keywords_data/google_ads/search_volume/live", [
          {
            keywords,
            location_code: locationCode,
            language_code: languageCode,
          },
        ]);
        if (!Array.isArray(task.result)) {
          throw failure(502, "dataforseo_invalid_response", "DataForSEO search volume returned a non-array result.");
        }
        const results = task.result.map((entry) => {
          const obj = record(entry);
          if (!obj || typeof obj.keyword !== "string") {
            throw failure(502, "dataforseo_invalid_response", "DataForSEO search volume returned a malformed entry.");
          }
          return {
            keyword: obj.keyword,
            searchVolume: typeof obj.search_volume === "number" ? obj.search_volume : null,
            competition: typeof obj.competition === "string" ? obj.competition : null,
            competitionIndex: typeof obj.competition_index === "number" ? obj.competition_index : null,
            cpc: typeof obj.cpc === "number" ? obj.cpc : null,
            lowTopOfPageBid: typeof obj.low_top_of_page_bid === "number" ? obj.low_top_of_page_bid : null,
            highTopOfPageBid: typeof obj.high_top_of_page_bid === "number" ? obj.high_top_of_page_bid : null,
          };
        });
        return { count: results.length, cost, results };
      }

      case "dataforseo_domain_technologies": {
        const target = args.target as string;
        const { task, cost } = await sendRead("/v3/domain_analytics/technologies/domain_technologies/live", [
          { target },
        ]);
        const first = Array.isArray(task.result) ? record(task.result[0]) : null;
        if (!first) {
          throw failure(502, "dataforseo_invalid_response", "DataForSEO domain technologies returned an empty result.");
        }
        return {
          domain: typeof first.domain === "string" ? first.domain : target,
          title: typeof first.title === "string" ? first.title : null,
          description: typeof first.description === "string" ? first.description : null,
          countryIsoCode: typeof first.country_iso_code === "string" ? first.country_iso_code : null,
          languageCode: typeof first.language_code === "string" ? first.language_code : null,
          cost,
          technologies: flattenTechnologies(first.technologies),
        };
      }

      default:
        throw failure(404, "dataforseo_tool_not_found", `Unknown DataForSEO tool: ${name}`);
    }
  }

  return { probe, invoke };
}
