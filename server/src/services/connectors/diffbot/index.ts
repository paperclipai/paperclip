import { isIP } from "node:net";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { DIFFBOT_EXTRACT_API_URL, DIFFBOT_KG_API_URL } from "./catalog.js";
export {
  DIFFBOT_EXTRACT_API_URL,
  DIFFBOT_KG_API_URL,
  DIFFBOT_METHOD,
  DIFFBOT_TOOLS,
  diffbotRisk,
  isCurrentDiffbotCatalogEntry,
  isDiffbotConnection,
} from "./catalog.js";

export type DiffbotRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_CHARS = 12_000;
const MAX_USAGE_DAYS = 14;
const MAX_ERROR_CHARS = 300;
const ENHANCE_TYPES = new Set(["Organization", "Person", "Product", "Place", "Article"]);
const ANALYZE_MODES = new Set(["article", "product", "discussion", "event", "image", "list", "video"]);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractApiToken(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization") continue;
    const trimmed = value.trim();
    const match = /^bearer\s+(.+)$/i.exec(trimmed);
    const token = (match ? match[1] : trimmed).trim();
    if (token) return token;
  }
  throw failure(401, "diffbot_credential_missing", "Reconnect Diffbot to restore its API token.");
}

function redactToken(text: string, token: string): string {
  let out = text;
  if (token) {
    out = out.split(token).join("[REDACTED]");
    const encoded = encodeURIComponent(token);
    if (encoded !== token) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out.replace(/([?&]token=)[^&\s"']+/gi, "$1[REDACTED]");
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, "");
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice("::ffff:".length);
    if (isIP(mapped) === 4) return isPrivateIpv4(mapped);
  }
  if (/^(fc|fd)/i.test(ip)) return true;
  if (/^fe[89ab]/i.test(ip)) return true;
  if (ip.startsWith("ff")) return true;
  return false;
}

function validatePublicHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.trim().length > 2000) {
    throw failure(400, "diffbot_invalid_input", "url must be a non-empty public http:// or https:// URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw failure(400, "diffbot_invalid_input", "url must be a valid public http:// or https:// URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw failure(400, "diffbot_invalid_input", "url must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw failure(400, "diffbot_invalid_input", "url must not contain embedded credentials.");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw failure(400, "diffbot_invalid_input", "url host must be a public internet domain.");
  }
  const bareHost = host.replace(/^\[|\]$/g, "");
  const ipVersion = isIP(bareHost);
  if (ipVersion === 4 && isPrivateIpv4(bareHost)) {
    throw failure(400, "diffbot_invalid_input", "url host must not target a private or loopback IP address.");
  }
  if (ipVersion === 6 && isPrivateIpv6(bareHost)) {
    throw failure(400, "diffbot_invalid_input", "url host must not target a private or loopback IP address.");
  }
  return parsed.toString();
}

function optionalString(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLen) {
    throw failure(400, "diffbot_invalid_input", `${field} must be a non-empty string up to ${maxLen} characters.`);
  }
  return value.trim();
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(400, "diffbot_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function assertAllowedKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(params)) {
    if (!allowedSet.has(key)) {
      throw failure(400, "diffbot_invalid_input", `Unexpected parameter "${key}".`);
    }
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function truncateString(value: string | undefined, maxChars: number): string | undefined {
  if (!value) return undefined;
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

function summarizeEntity(item: unknown): Record<string, unknown> {
  const row = record(item);
  const entity = record(row.entity && typeof row.entity === "object" ? row.entity : row);
  const location = record(entity.location);
  const industries = Array.isArray(entity.industries)
    ? entity.industries.filter((x): x is string => typeof x === "string").slice(0, 10)
    : undefined;
  const summary: Record<string, unknown> = {};
  if (typeof row.score === "number") summary.score = row.score;
  if (asNonEmptyString(entity.id)) summary.id = entity.id;
  if (asNonEmptyString(entity.name)) summary.name = entity.name;
  if (asNonEmptyString(entity.type)) summary.type = entity.type;
  if (asNonEmptyString(entity.summary)) summary.summary = truncateString(entity.summary as string, 600);
  if (asNonEmptyString(entity.description)) summary.description = truncateString(entity.description as string, 1000);
  if (asNonEmptyString(entity.homepageUri)) summary.homepageUri = entity.homepageUri;
  if (asNonEmptyString(entity.diffbotUri)) summary.diffbotUri = entity.diffbotUri;
  if (asNonEmptyString(entity.linkedInUri)) summary.linkedInUri = entity.linkedInUri;
  if (asNonEmptyString(entity.twitterUri)) summary.twitterUri = entity.twitterUri;
  if (typeof entity.nbEmployees === "number") summary.nbEmployees = entity.nbEmployees;
  if (typeof entity.nbEmployeesMin === "number") summary.nbEmployeesMin = entity.nbEmployeesMin;
  if (typeof entity.nbEmployeesMax === "number") summary.nbEmployeesMax = entity.nbEmployeesMax;
  if (asNonEmptyString(location.address)) summary.location = location.address;
  if (industries && industries.length > 0) summary.industries = industries;
  if (asNonEmptyString(entity.title)) summary.title = entity.title;
  return summary;
}

function summarizeExtractedObject(obj: unknown): Record<string, unknown> {
  const rec = record(obj);
  const out: Record<string, unknown> = {};
  if (asNonEmptyString(rec.type)) out.type = rec.type;
  if (asNonEmptyString(rec.title)) out.title = rec.title;
  if (asNonEmptyString(rec.pageUrl)) out.pageUrl = rec.pageUrl;
  if (asNonEmptyString(rec.resolvedPageUrl)) out.resolvedPageUrl = rec.resolvedPageUrl;
  if (asNonEmptyString(rec.siteName)) out.siteName = rec.siteName;
  if (asNonEmptyString(rec.author)) out.author = rec.author;
  if (asNonEmptyString(rec.date)) out.date = rec.date;
  if (asNonEmptyString(rec.humanLanguage)) out.humanLanguage = rec.humanLanguage;
  const textBody = asNonEmptyString(rec.text) ?? asNonEmptyString(rec.content);
  if (textBody) out.text = truncateString(textBody, MAX_TEXT_CHARS);
  if (Array.isArray(rec.tags)) {
    const tags = rec.tags
      .map((tag) => {
        const t = record(tag);
        if (!asNonEmptyString(t.label)) return null;
        return {
          label: t.label,
          score: typeof t.score === "number" ? t.score : undefined,
        };
      })
      .filter((t): t is { label: string; score: number | undefined } => t !== null)
      .slice(0, 20);
    if (tags.length > 0) out.tags = tags;
  }
  return out;
}

function mapDiffbotErrorCode(errorCode: number): { status: number; code: string } {
  if (errorCode === 401 || errorCode === 403) return { status: errorCode, code: "diffbot_auth_failed" };
  if (errorCode === 404) return { status: 404, code: "diffbot_not_found" };
  if (errorCode === 429) return { status: 429, code: "diffbot_rate_limited" };
  if (errorCode >= 400 && errorCode < 500) return { status: errorCode, code: "diffbot_request_failed" };
  return { status: 502, code: "diffbot_upstream_error" };
}

export function diffbotClient(
  headers: Record<string, string>,
  request: DiffbotRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const token = extractApiToken(headers);

  const wireRequest: DiffbotRequest = (rawUrl, init) => {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set("token", token);
    const outHeaders: Record<string, string> = {};
    const rawHeaders = init.headers;
    if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders) && !(rawHeaders instanceof Headers)) {
      for (const [key, value] of Object.entries(rawHeaders as Record<string, string>)) {
        if (key.toLowerCase() === "authorization") continue;
        outHeaders[key] = value;
      }
    }
    return request(parsed.toString(), { ...init, headers: outHeaders });
  };

  function makeTransport(baseUrl: string) {
    return createGovernedRestTransport({
      headers,
      request: wireRequest,
      baseUrl,
      maxBytes: MAX_BYTES,
      signal,
      deadlineAt,
      defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
      errors: {
        credentialMissing: {
          code: "diffbot_credential_missing",
          message: "Reconnect Diffbot to restore its API token.",
        },
        invalidEndpoint: { code: "diffbot_invalid_endpoint", message: "Unexpected Diffbot endpoint." },
        deadlineExceeded: { code: "diffbot_deadline_exceeded", message: "The Diffbot request timed out." },
        inputLimit: { code: "diffbot_input_limit", message: "The Diffbot request exceeds 4 MiB." },
        outputLimit: { code: "diffbot_output_limit", message: "Diffbot's response exceeded 4 MiB." },
        outcomeUnknown: {
          code: "diffbot_outcome_unknown",
          transportMessage: () => "Diffbot could not be reached. Retry the read request.",
          serverErrorMessage: "Diffbot reported a server error.",
          interruptedMessage: "Diffbot's response was interrupted.",
          unparseableWriteMessage: "Diffbot returned an unreadable response.",
        },
        invalidResponse: { code: "diffbot_invalid_response", message: "Diffbot returned an invalid response." },
        httpError: (responseStatus) => {
          const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
          return failure(
            status,
            status === 401 || status === 403 ? "diffbot_auth_failed" : "diffbot_request_failed",
            status === 401 || status === 403
              ? "Diffbot denied access. Check your API token and reconnect."
              : status === 429
                ? "Diffbot rate limited this request or exhausted credits. Wait before retrying."
                : status === 404
                  ? "Diffbot could not find the requested resource or web page."
                  : "Diffbot could not complete this request. Check the arguments and retry.",
          );
        },
      },
    });
  }

  const kgTransport = makeTransport(DIFFBOT_KG_API_URL);
  const apiTransport = makeTransport(DIFFBOT_EXTRACT_API_URL);

  async function getJson(
    transport: ReturnType<typeof makeTransport>,
    path: string,
    query: Record<string, string | number | undefined> = {},
  ): Promise<Record<string, unknown>> {
    const res = await transport.send({ method: "GET", path, query });
    const raw = res.body;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw failure(502, "diffbot_invalid_response", "Diffbot returned an unexpected payload.");
    }
    const payload = raw as Record<string, unknown>;
    if (typeof payload.errorCode === "number" || typeof payload.error === "string") {
      const errCode = typeof payload.errorCode === "number" ? payload.errorCode : 502;
      const mapped = mapDiffbotErrorCode(errCode);
      const rawMsg =
        typeof payload.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : `Diffbot API error (${errCode})`;
      throw failure(
        mapped.status,
        mapped.code,
        `Diffbot error: ${redactToken(rawMsg, token).slice(0, MAX_ERROR_CHARS)}`,
      );
    }
    return payload;
  }

  return {
    async probe(): Promise<{ plan: string; planCredits: number | null; status: string | null }> {
      const account = await getJson(apiTransport, "/v4/account");
      const plan = asNonEmptyString(account.plan);
      const planCredits = typeof account.planCredits === "number" ? account.planCredits : null;
      const status = asNonEmptyString(account.status) ?? null;
      if (!plan && planCredits === null) {
        throw failure(502, "diffbot_invalid_response", "Diffbot account probe returned an unexpected payload.");
      }
      return { plan: plan ?? "unknown", planCredits, status };
    },

    async invoke(name: string, parameters: unknown): Promise<unknown> {
      const params = record(parameters);

      switch (name) {
        case "diffbot_get_account": {
          assertAllowedKeys(params, []);
          const account = await getJson(apiTransport, "/v4/account");
          const usage = Array.isArray(account.usage)
            ? account.usage.slice(0, MAX_USAGE_DAYS).map((entry) => {
                const row = record(entry);
                return {
                  date: asNonEmptyString(row.date) ?? null,
                  credits: typeof row.credits === "number" ? row.credits : 0,
                  entities: typeof row.entities === "number" ? row.entities : 0,
                  extractions: typeof row.extractions === "number" ? row.extractions : 0,
                  facets: typeof row.facets === "number" ? row.facets : 0,
                };
              })
            : [];
          return apiTransport.sanitize({
            status: asNonEmptyString(account.status) ?? null,
            plan: asNonEmptyString(account.plan) ?? null,
            planCredits: typeof account.planCredits === "number" ? account.planCredits : null,
            planStart: asNonEmptyString(account.planStart) ?? null,
            created: asNonEmptyString(account.created) ?? null,
            usage,
          });
        }

        case "diffbot_search_knowledge_graph": {
          assertAllowedKeys(params, ["query", "type", "size", "from"]);
          const query = optionalString(params.query, "query", 2000);
          if (!query) {
            throw failure(400, "diffbot_invalid_input", "query is required.");
          }
          const type = params.type === undefined ? "query" : params.type;
          if (type !== "query" && type !== "text") {
            throw failure(400, "diffbot_invalid_input", "type must be 'query' or 'text'.");
          }
          const size = optionalInt(params.size, "size", 1, 25) ?? 10;
          const from = optionalInt(params.from, "from", 0, 10000) ?? 0;

          const payload = await getJson(kgTransport, "/dql", { type, query, size, from });
          const rawData = Array.isArray(payload.data) ? payload.data : [];
          const entities = rawData.map(summarizeEntity);
          const hits = typeof payload.hits === "number" ? payload.hits : null;
          const hasMore = hits !== null && entities.length > 0 && from + entities.length < hits;
          return kgTransport.sanitize({
            hits,
            returned: entities.length,
            from,
            size,
            hasMore,
            nextFrom: hasMore ? from + entities.length : null,
            kgVersion: asNonEmptyString(payload.kgversion) ?? null,
            entities,
          });
        }

        case "diffbot_enhance_entity": {
          assertAllowedKeys(params, [
            "type",
            "id",
            "name",
            "url",
            "email",
            "phone",
            "location",
            "employer",
            "title",
            "size",
          ]);
          if (typeof params.type !== "string" || !ENHANCE_TYPES.has(params.type)) {
            throw failure(
              400,
              "diffbot_invalid_input",
              "type must be one of Organization, Person, Product, Place, or Article.",
            );
          }
          const id = optionalString(params.id, "id", 200);
          const entityName = optionalString(params.name, "name", 300);
          const url = optionalString(params.url, "url", 1000);
          const email = optionalString(params.email, "email", 320);
          const phone = optionalString(params.phone, "phone", 60);
          const location = optionalString(params.location, "location", 300);
          const employer = optionalString(params.employer, "employer", 300);
          const title = optionalString(params.title, "title", 300);
          const size = optionalInt(params.size, "size", 1, 10) ?? 1;

          if (!id && !entityName && !url && !email && !phone && !location && !employer && !title) {
            throw failure(
              400,
              "diffbot_invalid_input",
              "Provide at least one identifying field (id, name, url, email, phone, location, employer, or title).",
            );
          }

          const payload = await getJson(kgTransport, "/enhance", {
            type: params.type,
            id,
            name: entityName,
            url,
            email,
            phone,
            location,
            employer,
            title,
            size,
          });
          const rawData = Array.isArray(payload.data) ? payload.data : [];
          const matches = rawData.map(summarizeEntity);
          return kgTransport.sanitize({
            hits: typeof payload.hits === "number" ? payload.hits : matches.length,
            kgVersion: asNonEmptyString(payload.kgversion) ?? null,
            matches,
          });
        }

        case "diffbot_analyze_url": {
          assertAllowedKeys(params, ["url", "mode"]);
          const safeUrl = validatePublicHttpUrl(params.url);
          let mode: string | undefined;
          if (params.mode !== undefined) {
            if (typeof params.mode !== "string" || !ANALYZE_MODES.has(params.mode)) {
              throw failure(400, "diffbot_invalid_input", "mode must be a valid Diffbot extraction mode.");
            }
            mode = params.mode;
          }
          const payload = await getJson(apiTransport, "/v3/analyze", { url: safeUrl, mode });
          const rawObjects = Array.isArray(payload.objects) ? payload.objects : [];
          return apiTransport.sanitize({
            pageUrl: safeUrl,
            humanLanguage: asNonEmptyString(payload.humanLanguage) ?? null,
            objectCount: rawObjects.length,
            objects: rawObjects.map(summarizeExtractedObject),
          });
        }

        case "diffbot_extract_article": {
          assertAllowedKeys(params, ["url", "maxTags"]);
          const safeUrl = validatePublicHttpUrl(params.url);
          const maxTags = optionalInt(params.maxTags, "maxTags", 0, 20);
          const payload = await getJson(apiTransport, "/v3/article", { url: safeUrl, maxTags });
          const rawObjects = Array.isArray(payload.objects) ? payload.objects : [];
          return apiTransport.sanitize({
            pageUrl: safeUrl,
            humanLanguage: asNonEmptyString(payload.humanLanguage) ?? null,
            article: rawObjects.length > 0 ? summarizeExtractedObject(rawObjects[0]) : null,
          });
        }

        default:
          throw failure(404, "diffbot_unknown_tool", `Unknown Diffbot tool "${name}".`);
      }
    },
  };
}
