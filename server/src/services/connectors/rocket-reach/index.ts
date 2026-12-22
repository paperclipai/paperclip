import crypto from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { ROCKET_REACH_API_URL, rocketReachOperations } from "./catalog.js";

export {
  ROCKET_REACH_API_URL,
  ROCKET_REACH_METHOD,
  ROCKET_REACH_TOOLS,
  isCurrentRocketReachCatalogEntry,
  isRocketReachConnection,
  rocketReachRisk,
} from "./catalog.js";

export type RocketReachRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const SEARCH_POST_HEADER = "X-Paperclip-RocketReach-Post";

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function summarizeProfile(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const teaser = record(row.teaser);
  return {
    id: typeof row.id === "number" ? row.id : null,
    status: typeof row.status === "string" ? row.status : null,
    name: typeof row.name === "string" ? row.name : null,
    currentTitle: typeof row.current_title === "string" ? row.current_title : null,
    currentEmployer: typeof row.current_employer === "string" ? row.current_employer : null,
    currentEmployerDomain: typeof row.current_employer_domain === "string" ? row.current_employer_domain : null,
    linkedinUrl: typeof row.linkedin_url === "string" ? row.linkedin_url : null,
    location: typeof row.location === "string" ? row.location : null,
    countryCode: typeof row.country_code === "string" ? row.country_code : null,
    teaserEmails: Array.isArray(teaser?.emails) ? teaser.emails : undefined,
    emails: Array.isArray(row.emails) ? row.emails : undefined,
    phones: Array.isArray(row.phones) ? row.phones : undefined,
    currentWorkEmail: typeof row.current_work_email === "string" ? row.current_work_email : undefined,
    currentPersonalEmail: typeof row.current_personal_email === "string" ? row.current_personal_email : undefined,
  };
}

function summarizeCompany(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    id: typeof row.id === "number" ? row.id : null,
    name: typeof row.name === "string" ? row.name : null,
    domain: typeof row.domain === "string"
      ? row.domain
      : typeof row.email_domain === "string"
        ? row.email_domain
        : null,
    websiteDomain: typeof row.website_domain === "string" ? row.website_domain : undefined,
    tickerSymbol: typeof row.ticker_symbol === "string" ? row.ticker_symbol : null,
    industry: typeof row.industry === "string"
      ? row.industry
      : typeof row.industry_str === "string"
        ? row.industry_str
        : null,
    numEmployees: typeof row.num_employees === "number" ? row.num_employees : undefined,
    revenue: typeof row.revenue === "number" ? row.revenue : undefined,
    foundedYear: typeof row.founded_year === "number" ? row.founded_year : undefined,
    city: typeof row.city === "string" ? row.city : null,
    region: typeof row.region === "string" ? row.region : null,
    countryCode: typeof row.country_code === "string" ? row.country_code : null,
    linkedinUrl: typeof row.linkedin_url === "string" ? row.linkedin_url : undefined,
    description: typeof row.description === "string" ? row.description : undefined,
  };
}

function summarizeAccount(raw: Record<string, unknown>): Record<string, unknown> {
  const credits = Array.isArray(raw.credit_usage)
    ? raw.credit_usage.map((entry) => {
      const item = record(entry) ?? {};
      return {
        creditType: typeof item.credit_type === "string" ? item.credit_type : null,
        allocated: item.allocated ?? null,
        used: typeof item.used === "number" ? item.used : null,
        remaining: item.remaining ?? null,
      };
    })
    : [];
  return {
    id: typeof raw.id === "number" ? raw.id : null,
    firstName: typeof raw.first_name === "string" ? raw.first_name : null,
    lastName: typeof raw.last_name === "string" ? raw.last_name : null,
    email: typeof raw.email === "string" ? raw.email : null,
    state: typeof raw.state === "string" ? raw.state : null,
    creditUsage: credits,
  };
}

export function rocketReachClient(
  headers: Record<string, string>,
  request: RocketReachRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "rocket_reach_credential_missing",
    message: "Reconnect RocketReach to restore its API key.",
  });

  const pendingSearchBodies = new Map<string, string>();

  const wireRequest: RocketReachRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.delete("Authorization");
    nextHeaders.set("Api-Key", token);
    const searchId = nextHeaders.get(SEARCH_POST_HEADER);
    if (searchId) {
      nextHeaders.delete(SEARCH_POST_HEADER);
      const body = pendingSearchBodies.get(searchId);
      pendingSearchBodies.delete(searchId);
      if (body !== undefined) {
        nextHeaders.set("Content-Type", "application/json");
        return request(url, { ...init, method: "POST", headers: nextHeaders, body });
      }
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: ROCKET_REACH_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "rocket_reach_credential_missing",
        message: "Reconnect RocketReach to restore its API key.",
      },
      invalidEndpoint: {
        code: "rocket_reach_invalid_endpoint",
        message: "Unexpected RocketReach endpoint.",
      },
      deadlineExceeded: {
        code: "rocket_reach_deadline_exceeded",
        message: "The RocketReach request timed out.",
      },
      inputLimit: {
        code: "rocket_reach_input_limit",
        message: "The RocketReach request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "rocket_reach_output_limit",
        message: "RocketReach returned more than 4 MiB.",
      },
      outcomeUnknown: {
        code: "rocket_reach_outcome_unknown",
        transportMessage: () => "RocketReach did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "RocketReach reported an error after this request. Inspect its state before retrying.",
        interruptedMessage: "RocketReach's response was interrupted.",
        unparseableWriteMessage: "RocketReach returned an unreadable response.",
      },
      invalidResponse: {
        code: "rocket_reach_invalid_response",
        message: "RocketReach returned an unexpected response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        if (status === 401 || status === 403) {
          return failure(status, "rocket_reach_unauthorized", "RocketReach rejected the API key. Check your key and reconnect.");
        }
        if (status === 404) {
          return failure(404, "rocket_reach_not_found", "Requested RocketReach resource was not found.");
        }
        if (status === 429) {
          return failure(429, "rocket_reach_rate_limited", "RocketReach rate limited this request. Wait before retrying.");
        }
        return failure(status, "rocket_reach_request_failed", "RocketReach could not complete this operation. Check the arguments and retry.");
      },
    },
  });

  const { sanitize } = transport;

  async function getJson(path: string): Promise<unknown> {
    const response = await transport.send({ path, method: "GET" });
    return response.body;
  }

  async function searchPost(path: string, payload: Record<string, unknown>): Promise<unknown> {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_BYTES) {
      throw failure(422, "rocket_reach_input_limit", "The RocketReach request exceeds 4 MiB.");
    }
    const searchId = crypto.randomUUID();
    pendingSearchBodies.set(searchId, serialized);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { [SEARCH_POST_HEADER]: searchId },
      });
      return response.body;
    } finally {
      pendingSearchBodies.delete(searchId);
    }
  }

  function queryString(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const encoded = search.toString();
    return encoded ? `?${encoded}` : "";
  }

  async function probe() {
    const data = record(await getJson("/account"));
    if (!data || (typeof data.id !== "number" && typeof data.email !== "string")) {
      throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected account payload.");
    }
    return sanitize({
      ok: true,
      accountId: typeof data.id === "number" ? data.id : null,
      email: typeof data.email === "string" ? data.email : null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = rocketReachOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "rocket_reach_tool_not_found", `Unknown RocketReach tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "rocket_reach_arguments_invalid", "Invalid RocketReach action arguments.");
    const args = record(parsed.data) ?? {};

    let result: unknown;
    switch (name) {
      case "rocket_reach_get_account": {
        const data = record(await getJson("/account"));
        if (!data || (typeof data.id !== "number" && typeof data.email !== "string")) {
          throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected account payload.");
        }
        result = summarizeAccount(data);
        break;
      }

      case "rocket_reach_search_people": {
        const query: Record<string, unknown> = {};
        if (args.name) query.name = args.name;
        if (args.currentTitle) query.current_title = args.currentTitle;
        if (args.currentEmployer) query.current_employer = args.currentEmployer;
        if (args.companyDomain) query.company_domain = args.companyDomain;
        if (args.location) query.location = args.location;
        if (args.keyword) query.keyword = args.keyword;
        if (args.linkedinUrl) query.linkedin_url = args.linkedinUrl;
        const body: Record<string, unknown> = { query };
        if (args.start !== undefined) body.start = args.start;
        if (args.pageSize !== undefined) body.page_size = args.pageSize;
        if (args.orderBy !== undefined) body.order_by = args.orderBy;
        const data = record(await searchPost("/person/search", body));
        if (!data || !Array.isArray(data.profiles) || !record(data.pagination)) {
          throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected person search payload.");
        }
        const pagination = record(data.pagination)!;
        result = {
          pagination: {
            start: typeof pagination.start === "number" ? pagination.start : null,
            next: typeof pagination.next === "number" ? pagination.next : null,
            total: typeof pagination.total === "number" ? pagination.total : null,
          },
          profiles: data.profiles.map(summarizeProfile),
        };
        break;
      }

      case "rocket_reach_search_companies": {
        const query: Record<string, unknown> = {};
        if (args.name) query.name = args.name;
        if (args.domain) query.domain = args.domain;
        if (args.industry) query.industry = args.industry;
        if (args.location) query.location = args.location;
        if (args.keyword) query.keyword = args.keyword;
        if (args.ticker) query.ticker = args.ticker;
        const body: Record<string, unknown> = { query };
        if (args.start !== undefined) body.start = args.start;
        if (args.pageSize !== undefined) body.page_size = args.pageSize;
        const data = record(await searchPost("/searchCompany", body));
        if (!data || !Array.isArray(data.companies) || !record(data.pagination)) {
          throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected company search payload.");
        }
        const pagination = record(data.pagination)!;
        result = {
          pagination: {
            total: typeof pagination.total === "number" ? pagination.total : null,
            thisPage: typeof pagination.thisPage === "number" ? pagination.thisPage : null,
            nextPage: typeof pagination.nextPage === "number" ? pagination.nextPage : null,
            pageSize: typeof pagination.pageSize === "number" ? pagination.pageSize : null,
          },
          companies: data.companies.map(summarizeCompany),
        };
        break;
      }

      case "rocket_reach_lookup_person": {
        const qs = queryString({
          id: args.id as number | undefined,
          linkedin_url: args.linkedinUrl as string | undefined,
          email: args.email as string | undefined,
          name: args.name as string | undefined,
          current_employer: args.currentEmployer as string | undefined,
          title: args.title as string | undefined,
        });
        const data = record(await getJson(`/person/lookup${qs}`));
        if (!data || (typeof data.id !== "number" && typeof data.status !== "string")) {
          throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected person lookup payload.");
        }
        result = summarizeProfile(data);
        break;
      }

      case "rocket_reach_check_person_status": {
        const ids = args.ids as number[];
        const search = new URLSearchParams();
        for (const id of ids) search.append("ids", String(id));
        const data = await getJson(`/person/checkStatus?${search.toString()}`);
        if (Array.isArray(data)) {
          result = { profiles: data.map(summarizeProfile) };
        } else {
          const obj = record(data);
          if (!obj || (typeof obj.id !== "number" && typeof obj.status !== "string")) {
            throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected status payload.");
          }
          result = { profiles: [summarizeProfile(obj)] };
        }
        break;
      }

      case "rocket_reach_lookup_company": {
        const qs = queryString({
          id: args.id as number | undefined,
          domain: args.domain as string | undefined,
          name: args.name as string | undefined,
          linkedin_url: args.linkedinUrl as string | undefined,
          ticker: args.ticker as string | undefined,
        });
        const data = record(await getJson(`/company/lookup${qs}`));
        if (!data || (typeof data.id !== "number" && typeof data.name !== "string")) {
          throw failure(502, "rocket_reach_invalid_response", "RocketReach returned an unexpected company lookup payload.");
        }
        result = summarizeCompany(data);
        break;
      }

      default:
        throw failure(404, "rocket_reach_tool_not_found", `Unknown RocketReach tool: ${name}`);
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
