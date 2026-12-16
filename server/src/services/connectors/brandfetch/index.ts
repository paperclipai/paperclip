import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  BRANDFETCH_API_URL,
  BRANDFETCH_METHOD,
  BRANDFETCH_TOOLS,
  brandfetchOperation,
  brandfetchRisk,
  isCurrentBrandfetchCatalogEntry,
} from "./catalog.js";

export {
  BRANDFETCH_API_URL,
  BRANDFETCH_METHOD,
  BRANDFETCH_TOOLS,
  brandfetchRisk,
  isCurrentBrandfetchCatalogEntry,
};

type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "brandfetch_invalid_response", `Brandfetch returned an invalid ${label} payload.`);
  }
  return value;
}

function expectObjectArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "brandfetch_invalid_response", `Brandfetch returned an invalid ${label} list.`);
  }
  const out: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw failure(502, "brandfetch_invalid_response", `Brandfetch returned a non-object entry in ${label} list.`);
    }
    out.push(item);
  }
  return out;
}

function summarizeLogos(rawLogos: unknown, theme?: string, logoType?: string) {
  if (rawLogos === undefined || rawLogos === null) return [];
  const items = expectObjectArray(rawLogos, "logos");
  return items
    .filter((logo) => {
      if (theme && optionalString(logo.theme) !== theme) return false;
      if (logoType && optionalString(logo.type) !== logoType) return false;
      return true;
    })
    .map((logo) => {
      const formats = Array.isArray(logo.formats)
        ? logo.formats.filter(isPlainObject).map((f) => ({
            format: optionalString(f.format),
            src: optionalString(f.src),
            width: optionalNumber(f.width),
            height: optionalNumber(f.height),
            background: optionalString(f.background),
          }))
        : [];
      return {
        type: optionalString(logo.type),
        theme: optionalString(logo.theme),
        formats,
      };
    });
}

function summarizeColors(rawColors: unknown) {
  if (rawColors === undefined || rawColors === null) return [];
  return expectObjectArray(rawColors, "colors").map((c) => ({
    hex: optionalString(c.hex),
    type: optionalString(c.type),
    brightness: optionalNumber(c.brightness),
  }));
}

function summarizeFonts(rawFonts: unknown) {
  if (rawFonts === undefined || rawFonts === null) return [];
  return expectObjectArray(rawFonts, "fonts").map((f) => ({
    name: optionalString(f.name),
    type: optionalString(f.type),
    origin: optionalString(f.origin),
  }));
}

function summarizeLinks(rawLinks: unknown) {
  if (rawLinks === undefined || rawLinks === null) return [];
  return expectObjectArray(rawLinks, "links").map((l) => ({
    name: optionalString(l.name),
    url: optionalString(l.url),
  }));
}

function summarizeBrand(body: Record<string, unknown>) {
  const company = isPlainObject(body.company)
    ? {
        employees: optionalNumber(body.company.employees),
        foundedYear: optionalNumber(body.company.foundedYear),
        kind: optionalString(body.company.kind),
        location: isPlainObject(body.company.location)
          ? {
              city: optionalString(body.company.location.city),
              state: optionalString(body.company.location.state),
              country: optionalString(body.company.location.country),
              countryCode: optionalString(body.company.location.countryCode),
            }
          : null,
        industries: Array.isArray(body.company.industries)
          ? body.company.industries
              .filter(isPlainObject)
              .map((ind) => optionalString(ind.name))
              .filter((n): n is string => Boolean(n))
          : [],
      }
    : null;

  return {
    id: optionalString(body.id),
    name: optionalString(body.name),
    domain: optionalString(body.domain),
    claimed: optionalBoolean(body.claimed),
    description: optionalString(body.description),
    qualityScore: optionalNumber(body.qualityScore),
    links: summarizeLinks(body.links),
    logos: summarizeLogos(body.logos),
    colors: summarizeColors(body.colors),
    fonts: summarizeFonts(body.fonts),
    company,
  };
}

export function isBrandfetchConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config;
  if (!cfg || typeof cfg !== "object") return false;
  const rawUrl = typeof cfg.url === "string"
    ? cfg.url.trim().replace(/\/+$/, "")
    : typeof cfg.serverUrl === "string"
      ? cfg.serverUrl.trim().replace(/\/+$/, "")
      : "";
  const template = typeof cfg.sourceTemplateKey === "string" ? cfg.sourceTemplateKey : "";
  const method = typeof cfg.connectionMethodKey === "string"
    ? cfg.connectionMethodKey
    : typeof cfg.methodKey === "string"
      ? cfg.methodKey
      : "";
  if (rawUrl !== BRANDFETCH_API_URL) return false;
  if (template && template !== "brandfetch") return false;
  if (method && method !== BRANDFETCH_METHOD) return false;
  return true;
}

export function brandfetchClient(
  headers: Record<string, string>,
  request: FetchRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    baseUrl: BRANDFETCH_API_URL,
    headers,
    request,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: { code: "brandfetch_missing_key", message: "Brandfetch API key is required." },
      invalidEndpoint: { code: "brandfetch_invalid_endpoint", message: "Brandfetch request URL is outside the allowed origin." },
      deadlineExceeded: { code: "brandfetch_deadline_exceeded", message: "Brandfetch request timed out." },
      inputLimit: { code: "brandfetch_input_limit", message: "Brandfetch request payload exceeds the size limit." },
      outputLimit: { code: "brandfetch_output_limit", message: "Brandfetch response exceeds the 4 MiB size limit." },
      outcomeUnknown: {
        code: "brandfetch_outcome_unknown",
        transportMessage: () => "Brandfetch request failed due to a transport error.",
        serverErrorMessage: "Brandfetch returned a server error.",
        interruptedMessage: "Brandfetch request was interrupted.",
        unparseableWriteMessage: "Brandfetch returned an unparseable response.",
      },
      invalidResponse: { code: "brandfetch_invalid_response", message: "Brandfetch returned an invalid response payload." },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "brandfetch_auth_failed", `Brandfetch rejected the API key (HTTP ${status}).`);
        }
        if (status === 404) {
          return failure(404, "brandfetch_not_found", "Brandfetch brand was not found.");
        }
        if (status === 429) {
          return failure(429, "brandfetch_rate_limited", "Brandfetch rate limit exceeded.");
        }
        return failure(status >= 500 ? 502 : status, "brandfetch_http_error", `Brandfetch returned HTTP ${status}.`);
      },
    },
  });

  async function sendRead(path: string): Promise<unknown> {
    const res = await transport.send({ method: "GET", path });
    return res.body;
  }

  return {
    async probe() {
      const body = expectObject(await sendRead("/v2/brands/brandfetch.com"), "brand");
      const sampleDomain = optionalString(body.domain);
      const sampleId = optionalString(body.id);
      if (!sampleDomain && !sampleId) {
        throw failure(502, "brandfetch_invalid_response", "Brandfetch probe response is missing brand identity fields.");
      }
      return transport.sanitize({
        ok: true,
        sampleBrand: optionalString(body.name),
        sampleDomain,
      });
    },

    async invoke(name: string, parameters: unknown) {
      const op = brandfetchOperation(name);
      if (!op) {
        throw failure(404, "brandfetch_unknown_tool", `Unknown Brandfetch tool: ${name}`);
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw failure(422, "brandfetch_invalid_arguments", msg);
      }
      const args = parsed.data as Record<string, unknown>;

      switch (op.name) {
        case "brandfetch_search_brands": {
          const query = args.query as string;
          const limit = (args.limit as number | undefined) ?? 10;
          const items = expectObjectArray(
            await sendRead(`/v2/search/${encodeURIComponent(query)}`),
            "search results",
          )
            .slice(0, limit)
            .map((item) => ({
              brandId: optionalString(item.brandId),
              name: optionalString(item.name),
              domain: optionalString(item.domain),
              claimed: optionalBoolean(item.claimed),
              verified: optionalBoolean(item.verified),
              qualityScore: optionalNumber(item.qualityScore),
              icon: optionalString(item.icon),
            }));
          return transport.sanitize({ query, count: items.length, brands: items });
        }

        case "brandfetch_get_brand_by_domain": {
          const domain = (args.domain as string).toLowerCase();
          const body = expectObject(
            await sendRead(`/v2/brands/${encodeURIComponent(domain)}`),
            "brand",
          );
          return transport.sanitize(summarizeBrand(body));
        }

        case "brandfetch_get_brand_by_ticker": {
          const ticker = (args.ticker as string).toUpperCase();
          const body = expectObject(
            await sendRead(`/v2/brands/ticker/${encodeURIComponent(ticker)}`),
            "brand",
          );
          return transport.sanitize(summarizeBrand(body));
        }

        case "brandfetch_get_brand_assets": {
          const domain = (args.domain as string).toLowerCase();
          const theme = typeof args.theme === "string" ? args.theme : undefined;
          const logoType = typeof args.logoType === "string" ? args.logoType : undefined;
          const body = expectObject(
            await sendRead(`/v2/brands/${encodeURIComponent(domain)}`),
            "brand",
          );
          return transport.sanitize({
            id: optionalString(body.id),
            name: optionalString(body.name),
            domain: optionalString(body.domain) ?? domain,
            logos: summarizeLogos(body.logos, theme, logoType),
            colors: summarizeColors(body.colors),
            fonts: summarizeFonts(body.fonts),
          });
        }
      }
    },
  };
}
