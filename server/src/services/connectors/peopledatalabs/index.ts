import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { PEOPLEDATALABS_API_URL, peopledatalabsOperations } from "./catalog.js";
export {
  PEOPLEDATALABS_API_URL,
  PEOPLEDATALABS_METHOD,
  PEOPLEDATALABS_TOOLS,
  peopledatalabsRisk,
  isCurrentPeopledatalabsCatalogEntry,
  isPeopledatalabsConnection,
} from "./catalog.js";

export type PeopledatalabsRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: readonly string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const companyFields = [
  "id",
  "name",
  "display_name",
  "size",
  "employee_count",
  "founded",
  "industry",
  "industry_v2",
  "website",
  "linkedin_url",
  "ticker",
  "type",
  "summary",
  "headline",
  "location",
] as const;

const locationFields = [
  "name",
  "locality",
  "region",
  "metro",
  "subregion",
  "country",
  "continent",
  "geo",
] as const;

const schoolFields = [
  "id",
  "name",
  "type",
  "website",
  "linkedin_url",
  "location",
] as const;

const personFields = [
  "id",
  "full_name",
  "first_name",
  "last_name",
  "job_title",
  "job_title_role",
  "job_title_levels",
  "job_company_name",
  "job_company_website",
  "job_company_size",
  "job_company_industry",
  "location_name",
  "location_country",
  "linkedin_url",
  "work_email",
  "recommended_personal_email",
  "skills",
  "industry",
] as const;

const jobTitleFields = ["id", "relevant_skills", "similar_job_titles"] as const;

function asDataArray(value: Record<string, unknown>): unknown[] {
  if (!Array.isArray(value.data)) {
    throw failure(502, "peopledatalabs_invalid_response", "People Data Labs returned an invalid autocomplete response.");
  }
  return value.data;
}

export function peopledatalabsClient(
  headers: Record<string, string>,
  request: PeopledatalabsRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const rawKey = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-api-key")?.[1];
  const apiKey = typeof rawKey === "string" && !/[\r\n]/.test(rawKey) ? rawKey.trim() : "";
  if (!apiKey) {
    throw failure(422, "peopledatalabs_credential_missing", "Reconnect People Data Labs to restore its API key.");
  }

  const wireRequest: PeopledatalabsRequest = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("authorization");
    outgoingHeaders.set("X-Api-Key", apiKey);
    return await request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    baseUrl: PEOPLEDATALABS_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "peopledatalabs_credential_missing",
        message: "Reconnect People Data Labs to restore its API key.",
      },
      invalidEndpoint: { code: "peopledatalabs_invalid_endpoint", message: "Unexpected People Data Labs endpoint." },
      deadlineExceeded: {
        code: "peopledatalabs_deadline_exceeded",
        message: "The People Data Labs request timed out. Retry if needed.",
      },
      inputLimit: { code: "peopledatalabs_input_limit", message: "The People Data Labs request exceeds 4 MiB." },
      outputLimit: { code: "peopledatalabs_output_limit", message: "People Data Labs response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "peopledatalabs_outcome_unknown",
        transportMessage: () => "People Data Labs did not return a result.",
        serverErrorMessage: "People Data Labs reported a server error.",
        interruptedMessage: "People Data Labs response was interrupted.",
        unparseableWriteMessage: "People Data Labs returned an unreadable response.",
      },
      invalidResponse: { code: "peopledatalabs_invalid_response", message: "People Data Labs returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "peopledatalabs_request_failed",
          status === 401 || status === 403
            ? "People Data Labs rejected this API key. Reconnect People Data Labs with a valid API key."
            : status === 402
              ? "People Data Labs enrichment credits are exhausted for this account."
              : status === 404
                ? "People Data Labs found no matching record."
                : status === 429
                  ? "People Data Labs rate-limited this request. Retry later."
                  : status === 400 || status === 422
                    ? "People Data Labs rejected the request parameters."
                    : `People Data Labs returned HTTP ${responseStatus}.`,
        );
      },
    },
  });

  async function send(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    const response = await transport.send({ path, method: "GET", query });
    return response.body;
  }

  const probe = async () => {
    const raw = record(await send("/autocomplete", { field: "company", text: "google", size: 1 }));
    const items = asDataArray(raw);
    return transport.sanitize({ ok: true, sampleCount: items.length });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = peopledatalabsOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "peopledatalabs_unknown_tool", `Unknown People Data Labs tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "peopledatalabs_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid People Data Labs arguments.");
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "peopledatalabs_autocomplete") {
      const raw = record(await send("/autocomplete", {
        field: args.field,
        text: args.text,
        size: args.size,
      }));
      const suggestions = asDataArray(raw).map(item => pick(item, ["name", "count", "meta"]));
      return transport.sanitize({ count: suggestions.length, suggestions });
    }

    if (name === "peopledatalabs_clean_company") {
      const raw = record(await send("/company/clean", {
        name: args.name,
        website: args.website,
        profile: args.profile,
      }));
      return transport.sanitize({ company: pick(raw, companyFields) });
    }

    if (name === "peopledatalabs_clean_location") {
      const raw = record(await send("/location/clean", {
        location: args.location,
      }));
      return transport.sanitize({ location: pick(raw, locationFields) });
    }

    if (name === "peopledatalabs_clean_school") {
      const raw = record(await send("/school/clean", {
        name: args.name,
        website: args.website,
        profile: args.profile,
      }));
      return transport.sanitize({ school: pick(raw, schoolFields) });
    }

    if (name === "peopledatalabs_enrich_person") {
      const raw = record(await send("/person/enrich", {
        email: args.email,
        profile: args.profile,
        phone: args.phone,
        name: args.name,
        company: args.company,
        location: args.location,
        min_likelihood: args.minLikelihood,
      }));
      return transport.sanitize({
        likelihood: typeof raw.likelihood === "number" ? raw.likelihood : null,
        person: pick(raw.data ?? raw, personFields),
      });
    }

    if (name === "peopledatalabs_enrich_company") {
      const raw = record(await send("/company/enrich", {
        name: args.name,
        website: args.website,
        profile: args.profile,
        ticker: args.ticker,
        min_likelihood: args.minLikelihood,
      }));
      return transport.sanitize({
        likelihood: typeof raw.likelihood === "number" ? raw.likelihood : null,
        company: pick(raw, companyFields),
      });
    }

    if (name === "peopledatalabs_enrich_job_title") {
      const raw = record(await send("/job_title/enrich", {
        job_title: args.jobTitle,
      }));
      return transport.sanitize({ jobTitle: pick(raw.data ?? raw, jobTitleFields) });
    }

    throw failure(404, "peopledatalabs_unknown_tool", `Unknown People Data Labs tool: ${name}`);
  }

  return { probe, invoke };
}
