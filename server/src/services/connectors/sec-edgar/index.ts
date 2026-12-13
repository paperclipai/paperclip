import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  SEC_EDGAR_API_URL,
  SEC_EDGAR_EFTS_URL,
  SEC_EDGAR_WWW_URL,
  secEdgarContactEmailSchema,
  secEdgarOperations,
} from "./catalog.js";
export {
  SEC_EDGAR_API_URL,
  SEC_EDGAR_METHOD,
  SEC_EDGAR_TOOLS,
  secEdgarRisk,
  isCurrentSecEdgarCatalogEntry,
  isSecEdgarConnection,
} from "./catalog.js";

export type SecEdgarRequest = GovernedRestRequest;
const MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_CONTACT_EMAIL = "contact@paperclip.ing";
const INTERNAL_PUBLIC_HEADERS = { Authorization: "Bearer sec-edgar-public" };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function padCik(cik: string): string {
  return cik.replace(/^0+/, "").padStart(10, "0");
}

function expectObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "sec_edgar_invalid_response", "SEC EDGAR returned an invalid response.");
  }
  return value;
}

function buildTransport(
  baseUrl: string,
  userAgent: string,
  request: SecEdgarRequest,
  signal: AbortSignal,
  deadlineAt: number,
) {
  const wrappedRequest: SecEdgarRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("Authorization");
    reqHeaders.set("User-Agent", userAgent);
    return request(url, { ...init, headers: reqHeaders });
  };

  return createGovernedRestTransport({
    headers: INTERNAL_PUBLIC_HEADERS,
    request: wrappedRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "User-Agent": userAgent,
    },
    errors: {
      credentialMissing: {
        code: "sec_edgar_credential_missing",
        message: "SEC EDGAR configuration error.",
      },
      invalidEndpoint: {
        code: "sec_edgar_invalid_endpoint",
        message: "Unexpected SEC EDGAR endpoint.",
      },
      deadlineExceeded: {
        code: "sec_edgar_deadline_exceeded",
        message: "The SEC EDGAR request timed out. Retry when ready.",
      },
      inputLimit: {
        code: "sec_edgar_input_limit",
        message: "The SEC EDGAR request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "sec_edgar_output_limit",
        message: "SEC EDGAR's response exceeded 4 MiB. Narrow the query or concept tag.",
      },
      outcomeUnknown: {
        code: "sec_edgar_outcome_unknown",
        transportMessage: () => "SEC EDGAR did not return a result. Retry when ready.",
        serverErrorMessage: "SEC EDGAR reported a server error. Retry when ready.",
        interruptedMessage: "SEC EDGAR's response was interrupted. Retry when ready.",
        unparseableWriteMessage: "SEC EDGAR returned an unreadable response.",
      },
      invalidResponse: {
        code: "sec_edgar_invalid_response",
        message: "SEC EDGAR returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 403, 404, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "sec_edgar_request_failed",
          status === 403
            ? "SEC EDGAR rejected the request. Check the configured contact email for the User-Agent header."
            : status === 429
              ? "SEC EDGAR rate limited this request (max 10 req/s). Wait before retrying."
              : status === 404
                ? "SEC EDGAR could not find the requested CIK, concept tag, or frame."
                : "SEC EDGAR could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });
}

function resolveUserAgent(configuredContactEmail: unknown): string {
  if (configuredContactEmail === undefined || configuredContactEmail === null || configuredContactEmail === "") {
    return `Paperclip/1.0 (${DEFAULT_CONTACT_EMAIL})`;
  }
  const parsed = secEdgarContactEmailSchema.safeParse(configuredContactEmail);
  if (!parsed.success) {
    throw failure(422, "sec_edgar_invalid_contact_email", "Configure a valid contact email for SEC EDGAR User-Agent.");
  }
  return `Paperclip/1.0 (${parsed.data})`;
}

export function secEdgarClient(
  _headers: Record<string, string>,
  request: SecEdgarRequest,
  configuredContactEmail: unknown = undefined,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const userAgent = resolveUserAgent(configuredContactEmail);
  const dataTransport = buildTransport(SEC_EDGAR_API_URL, userAgent, request, signal, deadlineAt);
  const wwwTransport = buildTransport(SEC_EDGAR_WWW_URL, userAgent, request, signal, deadlineAt);
  const eftsTransport = buildTransport(SEC_EDGAR_EFTS_URL, userAgent, request, signal, deadlineAt);

  return {
    async probe() {
      const res = await dataTransport.send({ method: "GET", path: "/submissions/CIK0000320193.json" });
      const body = expectObject(dataTransport.sanitize(res.body));
      const name = optionalString(body.name);
      if (!name) {
        throw failure(502, "sec_edgar_invalid_response", "SEC EDGAR probe returned an unexpected payload.");
      }
      return {
        ok: true,
        sampleEntity: name,
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = secEdgarOperations.find((entry) => entry.name === name);
      if (!op) throw failure(404, "sec_edgar_unknown_tool", `Unknown SEC EDGAR tool: ${name}`);
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "sec_edgar_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid arguments.");
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "sec_edgar_lookup_ticker": {
          const query = (args.query as string).toLowerCase();
          const limit = (args.limit as number | undefined) ?? 10;
          const res = await wwwTransport.send({ method: "GET", path: "/files/company_tickers.json" });
          const body = expectObject(res.body);
          const entries = Object.values(body);
          if (entries.length === 0) {
            throw failure(502, "sec_edgar_invalid_response", "SEC EDGAR company tickers response was empty.");
          }
          const exactMatches: Record<string, unknown>[] = [];
          const partialMatches: Record<string, unknown>[] = [];
          for (const raw of entries) {
            if (!isPlainObject(raw)) continue;
            const ticker = optionalString(raw.ticker);
            const title = optionalString(raw.title);
            const cikNum = optionalNumber(raw.cik_str);
            if (!ticker || !title || cikNum === null) continue;
            const tickerLower = ticker.toLowerCase();
            const titleLower = title.toLowerCase();
            const summary = {
              cik: padCik(String(Math.trunc(cikNum))),
              ticker,
              title,
            };
            if (tickerLower === query) {
              exactMatches.push(summary);
            } else if (tickerLower.includes(query) || titleLower.includes(query)) {
              partialMatches.push(summary);
            }
          }
          const matches = [...exactMatches, ...partialMatches].slice(0, limit);
          return wwwTransport.sanitize({ count: matches.length, matches });
        }

        case "sec_edgar_get_company_submissions": {
          const cik10 = padCik(args.cik as string);
          const formFilter = typeof args.form === "string" ? args.form.toUpperCase() : undefined;
          const limit = (args.limit as number | undefined) ?? 15;
          const res = await dataTransport.send({ method: "GET", path: `/submissions/CIK${cik10}.json` });
          const body = expectObject(res.body);
          const entityName = optionalString(body.name);
          if (!entityName) {
            throw failure(502, "sec_edgar_invalid_response", "SEC EDGAR submissions response is missing company name.");
          }
          const recent = record(record(body.filings).recent);
          const accns = Array.isArray(recent.accessionNumber) ? recent.accessionNumber : [];
          const forms = Array.isArray(recent.form) ? recent.form : [];
          const filingDates = Array.isArray(recent.filingDate) ? recent.filingDate : [];
          const reportDates = Array.isArray(recent.reportDate) ? recent.reportDate : [];
          const primaryDocs = Array.isArray(recent.primaryDocument) ? recent.primaryDocument : [];
          const descriptions = Array.isArray(recent.primaryDocDescription) ? recent.primaryDocDescription : [];

          const recentFilings: Record<string, unknown>[] = [];
          const cikNoZeros = cik10.replace(/^0+/, "") || "0";
          for (let i = 0; i < accns.length && recentFilings.length < limit; i += 1) {
            const form = optionalString(forms[i]);
            if (formFilter && form?.toUpperCase() !== formFilter) continue;
            const accessionNumber = optionalString(accns[i]);
            const primaryDocument = optionalString(primaryDocs[i]);
            const edgarUrl =
              accessionNumber && primaryDocument
                ? `https://www.sec.gov/Archives/edgar/data/${cikNoZeros}/${accessionNumber.replace(/-/g, "")}/${primaryDocument}`
                : null;
            recentFilings.push({
              accessionNumber,
              form,
              filingDate: optionalString(filingDates[i]),
              reportDate: optionalString(reportDates[i]),
              primaryDocument,
              primaryDocDescription: optionalString(descriptions[i]),
              edgarUrl,
            });
          }

          return dataTransport.sanitize({
            cik: cik10,
            name: entityName,
            entityType: optionalString(body.entityType),
            sic: optionalString(body.sic),
            sicDescription: optionalString(body.sicDescription),
            tickers: Array.isArray(body.tickers) ? body.tickers : [],
            exchanges: Array.isArray(body.exchanges) ? body.exchanges : [],
            category: optionalString(body.category),
            fiscalYearEnd: optionalString(body.fiscalYearEnd),
            stateOfIncorporation: optionalString(body.stateOfIncorporation),
            recentFilings,
          });
        }

        case "sec_edgar_get_company_concept": {
          const cik10 = padCik(args.cik as string);
          const taxonomy = args.taxonomy as string;
          const tag = args.tag as string;
          const unitFilter = typeof args.unit === "string" ? args.unit : undefined;
          const limit = (args.limit as number | undefined) ?? 12;

          const res = await dataTransport.send({
            method: "GET",
            path: `/api/xbrl/companyconcept/CIK${cik10}/${encodeURIComponent(taxonomy)}/${encodeURIComponent(tag)}.json`,
          });
          const body = expectObject(res.body);
          const unitsObj = expectObject(body.units);
          const unitKeys = unitFilter
            ? Object.keys(unitsObj).filter((k) => k === unitFilter)
            : Object.keys(unitsObj);

          const factsByUnit: Record<string, Record<string, unknown>[]> = {};
          for (const unitKey of unitKeys) {
            const rawFacts = unitsObj[unitKey];
            if (!Array.isArray(rawFacts)) continue;
            const normalized = rawFacts
              .filter(isPlainObject)
              .map((fact) => ({
                start: optionalString(fact.start),
                end: optionalString(fact.end),
                val: optionalNumber(fact.val),
                accn: optionalString(fact.accn),
                fy: optionalNumber(fact.fy),
                fp: optionalString(fact.fp),
                form: optionalString(fact.form),
                filed: optionalString(fact.filed),
              }))
              .sort(
                (a, b) =>
                  (b.end ?? "").localeCompare(a.end ?? "") ||
                  (b.start ?? "").localeCompare(a.start ?? "") ||
                  (b.filed ?? "").localeCompare(a.filed ?? ""),
              )
              .slice(0, limit);
            factsByUnit[unitKey] = normalized;
          }

          return dataTransport.sanitize({
            cik: cik10,
            entityName: optionalString(body.entityName),
            taxonomy: optionalString(body.taxonomy) ?? taxonomy,
            tag: optionalString(body.tag) ?? tag,
            label: optionalString(body.label),
            units: factsByUnit,
          });
        }

        case "sec_edgar_get_xbrl_frame": {
          const taxonomy = args.taxonomy as string;
          const tag = args.tag as string;
          const unit = args.unit as string;
          const period = args.period as string;
          const limit = (args.limit as number | undefined) ?? 20;

          const res = await dataTransport.send({
            method: "GET",
            path: `/api/xbrl/frames/${encodeURIComponent(taxonomy)}/${encodeURIComponent(tag)}/${encodeURIComponent(unit)}/${encodeURIComponent(period)}.json`,
          });
          const body = expectObject(res.body);
          if (!Array.isArray(body.data)) {
            throw failure(502, "sec_edgar_invalid_response", "SEC EDGAR XBRL frame response is missing data array.");
          }
          const entries = body.data
            .filter(isPlainObject)
            .slice(0, limit)
            .map((entry) => ({
              cik: optionalNumber(entry.cik) !== null ? padCik(String(Math.trunc(entry.cik as number))) : null,
              entityName: optionalString(entry.entityName),
              accn: optionalString(entry.accn),
              loc: optionalString(entry.loc),
              start: optionalString(entry.start),
              end: optionalString(entry.end),
              val: optionalNumber(entry.val),
            }));

          return dataTransport.sanitize({
            taxonomy: optionalString(body.taxonomy) ?? taxonomy,
            tag: optionalString(body.tag) ?? tag,
            unit: optionalString(body.uom) ?? unit,
            period: optionalString(body.ccp) ?? period,
            label: optionalString(body.label),
            totalPoints: optionalNumber(body.pts),
            entries,
          });
        }

        case "sec_edgar_search_filings": {
          const query = args.query as string;
          const forms = args.forms as string[] | undefined;
          const startDate = args.startDate as string | undefined;
          const endDate = args.endDate as string | undefined;
          const limit = (args.limit as number | undefined) ?? 10;

          const params = new URLSearchParams({ q: query });
          if (forms && forms.length > 0) params.set("forms", forms.join(","));
          if (startDate || endDate) {
            params.set("dateRange", "custom");
            if (startDate) params.set("startdt", startDate);
            if (endDate) params.set("enddt", endDate);
          }

          const res = await eftsTransport.send({
            method: "GET",
            path: `/LATEST/search-index?${params.toString()}`,
          });
          const body = expectObject(res.body);
          const hitsObj = expectObject(body.hits);
          if (!Array.isArray(hitsObj.hits)) {
            throw failure(502, "sec_edgar_invalid_response", "SEC EDGAR search response is missing hits array.");
          }
          const total = optionalNumber(record(hitsObj.total).value);
          const hits = hitsObj.hits.slice(0, limit).map((rawHit) => {
            const hit = expectObject(rawHit);
            const src = record(hit._source);
            return {
              id: optionalString(hit._id),
              form: optionalString(src.form),
              fileDate: optionalString(src.file_date),
              periodEnding: optionalString(src.period_ending),
              adsh: optionalString(src.adsh),
              displayNames: Array.isArray(src.display_names) ? src.display_names : [],
              ciks: Array.isArray(src.ciks) ? src.ciks : [],
              fileDescription: optionalString(src.file_description),
            };
          });

          return eftsTransport.sanitize({ total, hits });
        }

        default:
          throw failure(404, "sec_edgar_unknown_tool", `Unknown SEC EDGAR tool: ${name}`);
      }
    },
  };
}
