import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { PROSPEO_API_URL, prospeoOperations } from "./catalog.js";
export { PROSPEO_API_URL, PROSPEO_METHOD, PROSPEO_TOOLS, isCurrentProspeoCatalogEntry, isProspeoConnection, prospeoRisk } from "./catalog.js";

export type ProspeoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WIRE_POST_ID_HEADER = "x-paperclip-wire-post-id";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

const companyFields = [
  "company_id", "name", "website", "domain", "description", "industry",
  "employee_count", "employee_range", "founded", "type", "location",
  "linkedin_url", "funding", "revenue_range", "technologies",
];
const personFields = [
  "person_id", "first_name", "last_name", "full_name", "current_job_title",
  "headline", "linkedin_url", "location", "email", "mobile", "seniority",
  "departments",
];

export function prospeoClient(
  headers: Record<string, string>,
  request: ProspeoRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const pendingPostBodies = new Map<string, string>();

  const wireRequest: ProspeoRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const auth = nextHeaders.get("authorization");
    if (auth?.startsWith("Bearer ")) {
      nextHeaders.delete("authorization");
      nextHeaders.set("X-KEY", auth.slice(7));
    }
    const postId = nextHeaders.get(WIRE_POST_ID_HEADER);
    if (postId) {
      nextHeaders.delete(WIRE_POST_ID_HEADER);
      const rawBody = pendingPostBodies.get(postId);
      if (rawBody !== undefined) {
        nextHeaders.set("Content-Type", "application/json");
        return request(url, { ...init, method: "POST", headers: nextHeaders, body: rawBody });
      }
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: PROSPEO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "prospeo_credential_missing",
        message: "Reconnect Prospeo to restore its API key.",
      },
      invalidEndpoint: { code: "prospeo_invalid_endpoint", message: "Unexpected Prospeo endpoint." },
      deadlineExceeded: { code: "prospeo_deadline_exceeded", message: "The Prospeo request timed out." },
      inputLimit: { code: "prospeo_input_limit", message: "The Prospeo request exceeds 4 MiB." },
      outputLimit: { code: "prospeo_output_limit", message: "Prospeo's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "prospeo_outcome_unknown",
        transportMessage: () => "Prospeo did not return a result. Retry or inspect your credit balance.",
        serverErrorMessage: "Prospeo reported an upstream error while processing the request.",
        interruptedMessage: "Prospeo's response was interrupted.",
        unparseableWriteMessage: "Prospeo returned an unreadable response.",
      },
      invalidResponse: { code: "prospeo_invalid_response", message: "Prospeo returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "prospeo_request_failed",
          status === 401 || status === 403
            ? "Prospeo denied access. Check your API key and credit balance, then reconnect."
            : status === 429
              ? "Prospeo rate limited this request. Wait before retrying."
              : "Prospeo could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function readPost(path: string, payload: Record<string, unknown>, expectedKey: "person" | "company" | "results"): Promise<Record<string, unknown>> {
    const rawBody = JSON.stringify(payload);
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BYTES) {
      throw failure(413, "prospeo_input_limit", "The Prospeo request exceeds 4 MiB.");
    }
    const postId = randomUUID();
    pendingPostBodies.set(postId, rawBody);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { [WIRE_POST_ID_HEADER]: postId },
      });
      const body = record(response.body);
      if (body.error === true) {
        const rawCode = typeof body.error_code === "string" ? String(sanitize(body.error_code)).trim().slice(0, 80) : "";
        const errorCode = rawCode || "prospeo_request_failed";
        throw failure(422, "prospeo_request_failed", `Prospeo returned an error (${errorCode}).`);
      }
      if (body.error !== false) {
        throw failure(502, "prospeo_invalid_response", "Prospeo returned an unexpected response envelope.");
      }
      if (expectedKey === "results" && !Array.isArray(body.results)) {
        throw failure(502, "prospeo_invalid_response", "Prospeo did not return a valid results list.");
      }
      if (expectedKey !== "results" && (!body[expectedKey] || typeof body[expectedKey] !== "object" || Array.isArray(body[expectedKey]))) {
        throw failure(502, "prospeo_invalid_response", `Prospeo did not return a valid ${expectedKey} object.`);
      }
      return body;
    } finally {
      pendingPostBodies.delete(postId);
    }
  }

  async function probe() {
    const response = await transport.send({ path: "/account-information", method: "GET" });
    const body = record(response.body);
    const account = record(body.response);
    if (body.error !== false || typeof account.remaining_credits !== "number") {
      throw failure(502, "prospeo_invalid_response", "Prospeo did not return valid account information.");
    }
    return sanitize(pick(account, [
      "current_plan", "current_team_members", "remaining_credits",
      "used_credits", "next_quota_renewal_days", "next_quota_renewal_date",
    ]));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = prospeoOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "prospeo_tool_not_found", "Prospeo action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "prospeo_arguments_invalid", "Invalid Prospeo action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "prospeo_get_account":
        return probe();
      case "prospeo_enrich_person": {
        const data = compact({
          first_name: args.firstName,
          last_name: args.lastName,
          full_name: args.fullName,
          email: args.email,
          linkedin_url: args.linkedinUrl,
          company_name: args.companyName,
          company_website: args.companyWebsite,
          company_linkedin_url: args.companyLinkedinUrl,
        });
        const payload = compact({
          only_verified_email: args.onlyVerifiedEmail,
          enrich_mobile: args.enrichMobile,
          data,
        });
        const body = await readPost("/enrich-person", payload, "person");
        result = {
          freeEnrichment: typeof body.free_enrichment === "boolean" ? body.free_enrichment : undefined,
          person: pick(body.person, personFields),
          company: body.company ? pick(body.company, companyFields) : undefined,
        };
        break;
      }
      case "prospeo_enrich_company": {
        const data = compact({
          company_website: args.companyWebsite,
          company_linkedin_url: args.companyLinkedinUrl,
          company_name: args.companyName,
        });
        const body = await readPost("/enrich-company", { data }, "company");
        result = {
          freeEnrichment: typeof body.free_enrichment === "boolean" ? body.free_enrichment : undefined,
          company: pick(body.company, companyFields),
        };
        break;
      }
      case "prospeo_search_person": {
        const payload = compact({ page: args.page, filters: args.filters });
        const body = await readPost("/search-person", payload, "results");
        const pagination = record(body.pagination);
        result = {
          pagination: pick(pagination, ["current_page", "per_page", "total_page", "total_count"]),
          results: Array.isArray(body.results)
            ? body.results.map(item => {
              const r = record(item);
              return {
                person: r.person ? pick(r.person, personFields) : pick(r, personFields),
                company: r.company ? pick(r.company, companyFields) : undefined,
              };
            })
            : [],
        };
        break;
      }
      case "prospeo_search_company": {
        const payload = compact({ page: args.page, filters: args.filters });
        const body = await readPost("/search-company", payload, "results");
        const pagination = record(body.pagination);
        result = {
          pagination: pick(pagination, ["current_page", "per_page", "total_page", "total_count"]),
          results: Array.isArray(body.results)
            ? body.results.map(item => {
              const r = record(item);
              return r.company ? pick(r.company, companyFields) : pick(r, companyFields);
            })
            : [],
        };
        break;
      }
      default:
        throw failure(404, "prospeo_tool_not_found", "Prospeo action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
