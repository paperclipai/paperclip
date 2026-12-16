import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { WORLD_BANK_API_URL } from "./catalog.js";
export {
  WORLD_BANK_API_URL,
  WORLD_BANK_METHOD,
  WORLD_BANK_TOOLS,
  isCurrentWorldBankCatalogEntry,
  isWorldBankConnection,
  worldBankRisk,
} from "./catalog.js";

export type WorldBankRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const COUNTRY_CODE_RE = /^[A-Za-z0-9]{2,3}$/;
const MULTI_COUNTRY_RE = /^(?:all|[A-Za-z0-9]{2,3}(?:;[A-Za-z0-9]{2,3})*)$/i;
const CODE_FILTER_RE = /^[A-Za-z0-9]{2,10}$/;
const INDICATOR_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const DATE_RANGE_RE = /^\d{4}(?::\d{4})?$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(400, "world_bank_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function assertAllowedKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(params)) {
    if (!allowedSet.has(key)) {
      throw failure(400, "world_bank_invalid_input", `Unexpected parameter "${key}".`);
    }
  }
}

function parseWorldBankEnvelope(raw: unknown): {
  meta: {
    page: number | null;
    pages: number | null;
    perPage: number | null;
    total: number | null;
    lastUpdated: string | null;
  };
  items: Record<string, unknown>[];
} {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw failure(502, "world_bank_invalid_response", "World Bank returned an unexpected response shape.");
  }
  const first = record(raw[0]);
  if (Array.isArray(first.message) && first.message.length > 0) {
    const msg = record(first.message[0]);
    const key = asNonEmptyString(msg.key) ?? "Invalid parameter";
    const val = asNonEmptyString(msg.value) ?? "World Bank rejected the requested parameter.";
    throw failure(400, "world_bank_invalid_parameter", `World Bank error (${key}): ${val.slice(0, 240)}`);
  }
  if (raw.length < 2) {
    throw failure(502, "world_bank_invalid_response", "World Bank response is missing the data payload.");
  }
  const page = asFiniteNumber(first.page);
  const pages = asFiniteNumber(first.pages);
  const perPage = asFiniteNumber(first.per_page);
  const total = asFiniteNumber(first.total);
  let itemsRaw: unknown[];
  if (Array.isArray(raw[1])) {
    itemsRaw = raw[1];
  } else if (raw[1] === null && (total === 0 || pages === 0)) {
    itemsRaw = [];
  } else {
    throw failure(502, "world_bank_invalid_response", "World Bank response data payload is not an array.");
  }
  return {
    meta: {
      page,
      pages,
      perPage,
      total,
      lastUpdated: asNonEmptyString(first.lastupdated) ?? null,
    },
    items: itemsRaw.map((item) => record(item)),
  };
}

function summarizeCountry(item: Record<string, unknown>): Record<string, unknown> {
  const region = record(item.region);
  const income = record(item.incomeLevel);
  const lending = record(item.lendingType);
  return {
    id: asNonEmptyString(item.id) ?? null,
    iso2Code: asNonEmptyString(item.iso2Code) ?? null,
    name: asNonEmptyString(item.name) ?? null,
    region: asNonEmptyString(region.value) ?? null,
    regionId: asNonEmptyString(region.id) ?? null,
    incomeLevel: asNonEmptyString(income.value) ?? null,
    incomeLevelId: asNonEmptyString(income.id) ?? null,
    lendingType: asNonEmptyString(lending.value) ?? null,
    capitalCity: asNonEmptyString(item.capitalCity) ?? null,
    longitude: asFiniteNumber(item.longitude),
    latitude: asFiniteNumber(item.latitude),
  };
}

function summarizeIndicator(item: Record<string, unknown>): Record<string, unknown> {
  const source = record(item.source);
  const note = asNonEmptyString(item.sourceNote);
  return {
    id: asNonEmptyString(item.id) ?? null,
    name: asNonEmptyString(item.name) ?? null,
    unit: asNonEmptyString(item.unit) ?? null,
    sourceId: asNonEmptyString(source.id) ?? null,
    sourceName: asNonEmptyString(source.value) ?? null,
    sourceOrganization: asNonEmptyString(item.sourceOrganization) ?? null,
    sourceNote: note ? (note.length <= 600 ? note : `${note.slice(0, 600)}…`) : null,
  };
}

function summarizeObservation(item: Record<string, unknown>): Record<string, unknown> {
  const indicator = record(item.indicator);
  const country = record(item.country);
  return {
    indicatorId: asNonEmptyString(indicator.id) ?? null,
    indicatorName: asNonEmptyString(indicator.value) ?? null,
    countryId: asNonEmptyString(country.id) ?? null,
    countryIso3: asNonEmptyString(item.countryiso3code) ?? null,
    countryName: asNonEmptyString(country.value) ?? null,
    date: asNonEmptyString(item.date) ?? null,
    value: typeof item.value === "number" ? item.value : null,
    unit: asNonEmptyString(item.unit) ?? null,
    obsStatus: asNonEmptyString(item.obs_status) ?? null,
  };
}

export function worldBankClient(
  headers: Record<string, string>,
  request: WorldBankRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const wireRequest: WorldBankRequest = (rawUrl, init) => {
    const outHeaders: Record<string, string> = {};
    const rawHeaders = init.headers;
    if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders) && !(rawHeaders instanceof Headers)) {
      for (const [key, value] of Object.entries(rawHeaders as Record<string, string>)) {
        if (key.toLowerCase() === "authorization") continue;
        outHeaders[key] = value;
      }
    }
    return request(rawUrl, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { ...headers, Authorization: "Bearer world-bank-public" },
    request: wireRequest,
    baseUrl: WORLD_BANK_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "world_bank_credential_missing",
        message: "World Bank transport initialization failed.",
      },
      invalidEndpoint: { code: "world_bank_invalid_endpoint", message: "Unexpected World Bank endpoint." },
      deadlineExceeded: { code: "world_bank_deadline_exceeded", message: "The World Bank request timed out." },
      inputLimit: { code: "world_bank_input_limit", message: "The World Bank request exceeds 4 MiB." },
      outputLimit: { code: "world_bank_output_limit", message: "World Bank's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "world_bank_outcome_unknown",
        transportMessage: () => "World Bank API could not be reached. Retry the read request.",
        serverErrorMessage: "World Bank API reported a server error.",
        interruptedMessage: "World Bank's response was interrupted.",
        unparseableWriteMessage: "World Bank returned an unreadable response.",
      },
      invalidResponse: { code: "world_bank_invalid_response", message: "World Bank returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 404, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "world_bank_request_failed",
          status === 429
            ? "World Bank rate limited this request. Wait before retrying."
            : status === 404
              ? "World Bank could not find the requested country or indicator."
              : "World Bank could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  async function fetchTuple(path: string, query: Record<string, string | number | undefined> = {}) {
    const res = await transport.send({
      method: "GET",
      path,
      query: { format: "json", ...query },
    });
    return parseWorldBankEnvelope(res.body);
  }

  return {
    async probe(): Promise<{ ok: boolean; sampleCountry: string | null }> {
      const { items } = await fetchTuple("/country/US", { per_page: 1 });
      if (items.length === 0) {
        throw failure(502, "world_bank_invalid_response", "World Bank probe returned no country metadata.");
      }
      return { ok: true, sampleCountry: asNonEmptyString(items[0]!.name) ?? null };
    },

    async invoke(name: string, parameters: unknown): Promise<unknown> {
      const params = record(parameters);

      switch (name) {
        case "world_bank_list_countries": {
          assertAllowedKeys(params, ["region", "incomeLevel", "page", "perPage"]);
          let region: string | undefined;
          if (params.region !== undefined) {
            if (typeof params.region !== "string" || !CODE_FILTER_RE.test(params.region.trim())) {
              throw failure(400, "world_bank_invalid_input", "region must be a 2-10 character alphanumeric code.");
            }
            region = params.region.trim().toUpperCase();
          }
          let incomeLevel: string | undefined;
          if (params.incomeLevel !== undefined) {
            if (typeof params.incomeLevel !== "string" || !CODE_FILTER_RE.test(params.incomeLevel.trim())) {
              throw failure(400, "world_bank_invalid_input", "incomeLevel must be a 2-10 character alphanumeric code.");
            }
            incomeLevel = params.incomeLevel.trim().toUpperCase();
          }
          const page = optionalInt(params.page, "page", 1, 10000) ?? 1;
          const perPage = optionalInt(params.perPage, "perPage", 1, 100) ?? 25;

          const { meta, items } = await fetchTuple("/country", {
            region,
            incomeLevel,
            page,
            per_page: perPage,
          });
          const countries = items.map(summarizeCountry);
          const hasMore = meta.page !== null && meta.pages !== null && countries.length > 0 && meta.page < meta.pages;
          return transport.sanitize({
            page: meta.page ?? page,
            pages: meta.pages,
            perPage: meta.perPage ?? perPage,
            total: meta.total,
            hasMore,
            nextPage: hasMore && meta.page !== null ? meta.page + 1 : null,
            countries,
          });
        }

        case "world_bank_get_country": {
          assertAllowedKeys(params, ["countryCode"]);
          if (typeof params.countryCode !== "string" || !COUNTRY_CODE_RE.test(params.countryCode.trim())) {
            throw failure(400, "world_bank_invalid_input", "countryCode must be a 2- or 3-character ISO code.");
          }
          const code = params.countryCode.trim().toUpperCase();
          const { items } = await fetchTuple(`/country/${encodeURIComponent(code)}`);
          if (items.length === 0) {
            throw failure(404, "world_bank_not_found", `Country "${code}" was not found.`);
          }
          return transport.sanitize(summarizeCountry(items[0]!));
        }

        case "world_bank_list_indicators": {
          assertAllowedKeys(params, ["indicatorId", "source", "page", "perPage"]);
          let indicatorId: string | undefined;
          if (params.indicatorId !== undefined) {
            if (typeof params.indicatorId !== "string" || !INDICATOR_ID_RE.test(params.indicatorId.trim())) {
              throw failure(400, "world_bank_invalid_input", "indicatorId contains invalid characters.");
            }
            indicatorId = params.indicatorId.trim();
          }
          const source = optionalInt(params.source, "source", 1, 1000);
          const page = optionalInt(params.page, "page", 1, 10000) ?? 1;
          const perPage = optionalInt(params.perPage, "perPage", 1, 100) ?? 25;

          const path = indicatorId ? `/indicator/${encodeURIComponent(indicatorId)}` : "/indicator";
          const { meta, items } = await fetchTuple(path, {
            source,
            page,
            per_page: perPage,
          });
          const indicators = items.map(summarizeIndicator);
          const hasMore = meta.page !== null && meta.pages !== null && indicators.length > 0 && meta.page < meta.pages;
          return transport.sanitize({
            page: meta.page ?? page,
            pages: meta.pages,
            perPage: meta.perPage ?? perPage,
            total: meta.total,
            hasMore,
            nextPage: hasMore && meta.page !== null ? meta.page + 1 : null,
            indicators,
          });
        }

        case "world_bank_get_indicator_data": {
          assertAllowedKeys(params, ["countryCode", "indicatorId", "date", "mrv", "page", "perPage"]);
          if (
            typeof params.countryCode !== "string" ||
            params.countryCode.trim().length > 64 ||
            !MULTI_COUNTRY_RE.test(params.countryCode.trim())
          ) {
            throw failure(
              400,
              "world_bank_invalid_input",
              "countryCode must be an ISO-2/ISO-3 code, semicolon-separated codes (e.g. US;GB), or 'all'.",
            );
          }
          if (typeof params.indicatorId !== "string" || !INDICATOR_ID_RE.test(params.indicatorId.trim())) {
            throw failure(400, "world_bank_invalid_input", "indicatorId must be a valid World Bank indicator code.");
          }
          let date: string | undefined;
          if (params.date !== undefined) {
            if (typeof params.date !== "string" || !DATE_RANGE_RE.test(params.date.trim())) {
              throw failure(400, "world_bank_invalid_input", "date must be YYYY or YYYY:YYYY.");
            }
            const trimmedDate = params.date.trim();
            if (trimmedDate.includes(":")) {
              const [startStr, endStr] = trimmedDate.split(":");
              if (Number(startStr) > Number(endStr)) {
                throw failure(400, "world_bank_invalid_input", "date start year cannot exceed end year.");
              }
            }
            date = trimmedDate;
          }
          const mrv = optionalInt(params.mrv, "mrv", 1, 50);
          const page = optionalInt(params.page, "page", 1, 10000) ?? 1;
          const perPage = optionalInt(params.perPage, "perPage", 1, 100) ?? 25;

          const rawCountry = params.countryCode.trim();
          const countrySegment = rawCountry.toLowerCase() === "all" ? "all" : rawCountry.toUpperCase();
          const indicatorId = params.indicatorId.trim();

          const { meta, items } = await fetchTuple(
            `/country/${encodeURIComponent(countrySegment)}/indicator/${encodeURIComponent(indicatorId)}`,
            {
              date,
              mrv,
              page,
              per_page: perPage,
            },
          );
          const observations = items.map(summarizeObservation);
          const hasMore = meta.page !== null && meta.pages !== null && observations.length > 0 && meta.page < meta.pages;
          return transport.sanitize({
            page: meta.page ?? page,
            pages: meta.pages,
            perPage: meta.perPage ?? perPage,
            total: meta.total,
            lastUpdated: meta.lastUpdated,
            hasMore,
            nextPage: hasMore && meta.page !== null ? meta.page + 1 : null,
            observations,
          });
        }

        default:
          throw failure(404, "world_bank_unknown_tool", `Unknown World Bank tool "${name}".`);
      }
    },
  };
}
