import { createGovernedRestTransport } from "../rest-transport.js";
import { HttpError } from "../../../errors.js";
import {
  SCRAPINGANT_DEFAULT_URL,
  SCRAPINGANT_METHOD,
  SCRAPINGANT_TOOLS,
  isCurrentScrapingAntCatalogEntry,
  scrapingantOperationByName,
  scrapingantRisk,
} from "./catalog.js";

export {
  SCRAPINGANT_DEFAULT_URL,
  SCRAPINGANT_METHOD,
  SCRAPINGANT_TOOLS,
  isCurrentScrapingAntCatalogEntry,
  scrapingantRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MARKDOWN_CHARS = 120_000;

function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, details);
}

export function isScrapingAntConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config ?? {};
  if (config.sourceTemplateKey !== "scrapingant") return false;
  if (config.connectionMethodKey !== SCRAPINGANT_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.trim() : "";
  return url === SCRAPINGANT_DEFAULT_URL || url === `${SCRAPINGANT_DEFAULT_URL}/`;
}

function redactKeyInString(text: string, apiKey: string): string {
  if (!apiKey) return text;
  let result = text.split(apiKey).join("[REDACTED]");
  const encoded = encodeURIComponent(apiKey);
  if (encoded && encoded !== apiKey) {
    result = result.split(encoded).join("[REDACTED]");
  }
  return result;
}

function redactKeyInValue(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactKeyInString(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactKeyInString(k, apiKey);
      Object.defineProperty(out, safeKey, {
        value: redactKeyInValue(v, apiKey),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function scrapingantClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  let apiKey = "";

  const wireRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const cleanedHeaders = new Headers(init.headers);
    const auth = cleanedHeaders.get("authorization") ?? "";
    const extracted = auth.trim().replace(/^Bearer\s+/i, "").trim();
    if (extracted) apiKey = extracted;
    cleanedHeaders.delete("authorization");
    cleanedHeaders.set("x-api-key", apiKey);
    return request(url, { ...init, headers: cleanedHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: SCRAPINGANT_DEFAULT_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "scrapingant_missing_credentials",
        message: "Missing ScrapingAnt API key.",
      },
      invalidEndpoint: {
        code: "scrapingant_invalid_endpoint",
        message: "ScrapingAnt request URL escapes the configured API base URL.",
      },
      deadlineExceeded: {
        code: "scrapingant_deadline_exceeded",
        message: "ScrapingAnt request exceeded the configured deadline.",
      },
      inputLimit: {
        code: "scrapingant_input_too_large",
        message: "ScrapingAnt request payload exceeds the size limit.",
      },
      outputLimit: {
        code: "scrapingant_response_too_large",
        message: "ScrapingAnt response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "scrapingant_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "ScrapingAnt write request failed before a response was received; outcome is unknown."
            : "ScrapingAnt read request failed before a response was received.",
        serverErrorMessage: "ScrapingAnt returned a server error.",
        interruptedMessage: "ScrapingAnt response stream was interrupted.",
        unparseableWriteMessage: "ScrapingAnt write response could not be parsed.",
      },
      invalidResponse: {
        code: "scrapingant_invalid_response",
        message: "ScrapingAnt returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "ScrapingAnt authentication or credit authorization failed.", {
            code: "scrapingant_auth_failed",
          });
        }
        if (status === 422) {
          return new HttpError(422, "ScrapingAnt rejected the scrape parameters.", {
            code: "scrapingant_invalid_arguments",
          });
        }
        if (status === 429) {
          return new HttpError(429, "ScrapingAnt rate limit or concurrency limit exceeded.", {
            code: "scrapingant_rate_limited",
          });
        }
        return new HttpError(status >= 500 ? 502 : status, `ScrapingAnt request failed with HTTP ${status}.`, {
          code: "scrapingant_upstream_error",
          upstreamStatus: status,
        });
      },
    },
  });

  function sanitizeOut<T>(value: T): T {
    return transport.sanitize(redactKeyInValue(value, apiKey)) as T;
  }

  function sanitizeError(err: unknown): never {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
      (err as { message: string }).message = String(transport.sanitize(redactKeyInString(err.message, apiKey)));
    }
    throw err;
  }

  async function fetchUsage() {
    const res = await transport.send({ path: "/usage", method: "GET" }).catch(sanitizeError);
    const obj = asPlainObject(res.body);
    const planName = optStr(obj?.plan_name);
    const remainedCredits = optNum(obj?.remained_credits);
    if (!obj || !planName || remainedCredits === null) {
      throw httpError(502, "ScrapingAnt /usage returned an incomplete response.", {
        code: "scrapingant_invalid_response",
      });
    }
    return sanitizeOut({
      planName,
      planTotalCredits: optNum(obj.plan_total_credits),
      remainedCredits,
      startDate: optStr(obj.start_date),
      endDate: optStr(obj.end_date),
    });
  }

  return {
    async probe() {
      const usage = await fetchUsage();
      return { ok: true, ...usage };
    },

    async invoke(name: string, parameters: unknown) {
      const operation = scrapingantOperationByName.get(name);
      if (!operation) {
        throw httpError(404, `Unknown ScrapingAnt tool: ${name}`, { code: "tool_not_found" });
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw httpError(422, parsed.error.issues.map((issue) => issue.message).join("; "), {
          code: "scrapingant_invalid_arguments",
        });
      }

      if (name === "scrapingant_get_usage") {
        return fetchUsage();
      }

      if (name === "scrapingant_scrape_markdown") {
        const input = parsed.data as { url: string; browser?: boolean; proxyCountry?: string };
        const res = await transport.send({
          path: "/markdown",
          method: "GET",
          query: {
            url: input.url,
            browser: input.browser ?? true,
            ...(input.proxyCountry ? { proxy_country: input.proxyCountry } : {}),
          },
        }).catch(sanitizeError);
        const obj = asPlainObject(res.body);
        if (!obj || typeof obj.markdown !== "string") {
          throw httpError(502, "ScrapingAnt /markdown returned an incomplete response.", {
            code: "scrapingant_invalid_response",
          });
        }
        const truncated = obj.markdown.length > MAX_MARKDOWN_CHARS;
        return sanitizeOut({
          url: optStr(obj.url) ?? input.url,
          markdown: truncated ? obj.markdown.slice(0, MAX_MARKDOWN_CHARS) : obj.markdown,
          truncated,
        });
      }

      if (name === "scrapingant_scrape_extended") {
        const input = parsed.data as { url: string; browser?: boolean; proxyCountry?: string; maxHtmlChars?: number };
        const maxHtmlChars = input.maxHtmlChars ?? 20_000;
        const res = await transport.send({
          path: "/extended",
          method: "GET",
          query: {
            url: input.url,
            browser: input.browser ?? true,
            ...(input.proxyCountry ? { proxy_country: input.proxyCountry } : {}),
          },
        }).catch(sanitizeError);
        const obj = asPlainObject(res.body);
        if (!obj || (typeof obj.html !== "string" && typeof obj.text !== "string")) {
          throw httpError(502, "ScrapingAnt /extended returned an incomplete response.", {
            code: "scrapingant_invalid_response",
          });
        }
        const htmlRaw = typeof obj.html === "string" ? obj.html : "";
        const textRaw = typeof obj.text === "string" ? obj.text : "";
        const truncated = htmlRaw.length > maxHtmlChars || textRaw.length > maxHtmlChars;
        return sanitizeOut({
          url: input.url,
          statusCode: optNum(obj.status_code),
          text: textRaw.slice(0, maxHtmlChars),
          html: htmlRaw.slice(0, maxHtmlChars),
          truncated,
          cookiesCount: Array.isArray(obj.cookies) ? obj.cookies.length : 0,
        });
      }

      if (name === "scrapingant_extract_data") {
        const input = parsed.data as {
          url: string;
          extractProperties: string[];
          browser?: boolean;
          proxyCountry?: string;
        };
        const res = await transport.send({
          path: "/extract",
          method: "GET",
          query: {
            url: input.url,
            extract_properties: input.extractProperties.join(","),
            browser: input.browser ?? true,
            ...(input.proxyCountry ? { proxy_country: input.proxyCountry } : {}),
          },
        }).catch(sanitizeError);
        const obj = asPlainObject(res.body);
        if (!obj || Object.keys(obj).length === 0) {
          throw httpError(502, "ScrapingAnt /extract returned an empty or invalid response.", {
            code: "scrapingant_invalid_response",
          });
        }
        return sanitizeOut({
          url: input.url,
          data: obj,
        });
      }

      throw httpError(404, `Unknown ScrapingAnt tool: ${name}`, { code: "tool_not_found" });
    },
  };
}
