import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  SURVICATE_API_URL,
  SURVICATE_METHOD,
  SURVICATE_TOOLS,
  isCurrentSurvicateCatalogEntry,
  survicateOperations,
  survicateRisk,
} from "./catalog.js";

export { SURVICATE_API_URL, SURVICATE_METHOD, SURVICATE_TOOLS, isCurrentSurvicateCatalogEntry, survicateRisk };

export type SurvicateRequest = GovernedRestRequest;

const SURVICATE_BY_NAME = new Map(survicateOperations.map((op) => [op.name, op]));
const SURVICATE_ORIGIN = "https://data-api.survicate.com";

export function isSurvicateConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const cfg = connection.config ?? {};
  return (
    connection.transport === "rest_api" &&
    cfg.sourceTemplateKey === "survicate" &&
    cfg.connectionMethodKey === SURVICATE_METHOD &&
    (cfg.url === undefined || cfg.url === SURVICATE_API_URL || cfg.url === `${SURVICATE_API_URL}/`)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeNextUrl(raw: unknown, expectedPath: string): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  try {
    const u = new URL(raw, SURVICATE_ORIGIN);
    if (u.origin !== SURVICATE_ORIGIN || u.pathname !== `/v2${expectedPath}`) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

function assertNextUrlPrefix(nextUrl: string, expectedPath: string): void {
  const parsed = new URL(nextUrl);
  if (parsed.origin !== SURVICATE_ORIGIN || parsed.pathname !== `/v2${expectedPath}`) {
    throw new HttpError(422, `Invalid Survicate nextUrl: must stay on ${SURVICATE_API_URL}${expectedPath}.`, {
      code: "survicate_invalid_arguments",
    });
  }
}

function survicateHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Survicate rejected the Data Export API key. Reconnect Survicate with a valid key.", {
      code: "survicate_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Survicate denied access to this resource.", { code: "survicate_forbidden" });
  }
  if (status === 404) {
    return new HttpError(404, "Survicate resource not found.", { code: "survicate_not_found" });
  }
  if (status === 429) {
    return new HttpError(429, "Survicate rate limit exceeded; retry shortly.", { code: "survicate_rate_limited" });
  }
  return new HttpError(502, `Survicate API request failed with HTTP ${status}.`, { code: "survicate_upstream_error" });
}

export function survicateClient(
  headers: Record<string, string>,
  request: SurvicateRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1] ?? "";
  const token = rawAuth.replace(/^(?:Bearer|Basic)\s+/i, "").trim();
  const normalizedHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const wireRequest: SurvicateRequest = (url, init) => {
    const wireHeaders = new Headers(init.headers);
    wireHeaders.set("Authorization", `Basic ${token}`);
    wireHeaders.set("Accept", "application/json");
    return request(url, { ...init, headers: wireHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: normalizedHeaders,
    request: wireRequest,
    baseUrl: SURVICATE_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "survicate_unauthorized",
        message: "Missing Survicate Data Export API key. Reconnect Survicate with a valid key.",
      },
      invalidEndpoint: {
        code: "survicate_invalid_endpoint",
        message: "Survicate request URL must stay on https://data-api.survicate.com/v2.",
      },
      deadlineExceeded: {
        code: "survicate_deadline_exceeded",
        message: "Survicate request exceeded deadline.",
      },
      inputLimit: {
        code: "survicate_input_limit",
        message: "Survicate request body exceeded size limit.",
      },
      outputLimit: {
        code: "survicate_output_limit",
        message: "Survicate response exceeded the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "survicate_outcome_unknown",
        transportMessage: () => "Survicate request failed in transit.",
        serverErrorMessage: "Survicate returned a server error.",
        interruptedMessage: "Survicate response was interrupted.",
        unparseableWriteMessage: "Survicate returned an unparseable response.",
      },
      invalidResponse: {
        code: "survicate_bad_response",
        message: "Survicate returned an invalid JSON response.",
      },
      httpError: survicateHttpError,
    },
  });

  async function sendSanitized(path: string, query?: Record<string, unknown>) {
    const res = await transport.send({
      method: "GET",
      path,
      ...(query !== undefined ? { query } : {}),
    });
    return transport.sanitize(res.body);
  }

  function expectPaged(body: unknown, label: string, expectedPath: string) {
    const rec = asRecord(body);
    if (!rec || !Array.isArray(rec.data)) {
      throw new HttpError(502, `Survicate returned an unexpected ${label} payload.`, {
        code: "survicate_bad_response",
      });
    }
    const page = asRecord(rec.pagination_data);
    const nextUrl = sanitizeNextUrl(page?.next_url, expectedPath);
    const hasMore = Boolean(page?.has_more && nextUrl);
    return { items: rec.data, hasMore, ...(nextUrl ? { nextUrl } : {}) };
  }

  return {
    async probe() {
      const body = await sendSanitized("/surveys", { items_per_page: 1 });
      const paged = expectPaged(body, "surveys", "/surveys");
      return {
        ok: true,
        surveySampleCount: paged.items.length,
        hasMore: paged.hasMore,
      };
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = SURVICATE_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Survicate tool: ${toolName}`, { code: "survicate_unknown_tool" });
      }
      const parsed = (op.schema as z.ZodType).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new HttpError(422, `Invalid Survicate arguments (${path}${issue?.message ?? "validation failed"}).`, {
          code: "survicate_invalid_arguments",
        });
      }
      const args = parsed.data;

      switch (toolName) {
        case "survicate_list_surveys": {
          const a = args as { itemsPerPage?: number; nextUrl?: string };
          if (a.nextUrl) assertNextUrlPrefix(a.nextUrl, "/surveys");
          const body = a.nextUrl
            ? await sendSanitized(a.nextUrl)
            : await sendSanitized("/surveys", { items_per_page: a.itemsPerPage });
          const paged = expectPaged(body, "surveys", "/surveys");
          return {
            count: paged.items.length,
            surveys: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextUrl ? { nextUrl: paged.nextUrl } : {}),
          };
        }
        case "survicate_get_survey": {
          const a = args as { surveyId: string };
          const body = await sendSanitized(`/surveys/${encodeURIComponent(a.surveyId)}`);
          const survey = asRecord(body);
          if (!survey) {
            throw new HttpError(502, "Survicate returned an unexpected survey payload.", {
              code: "survicate_bad_response",
            });
          }
          return { survey };
        }
        case "survicate_list_survey_questions": {
          const a = args as { surveyId: string; itemsPerPage?: number; nextUrl?: string };
          const expected = `/surveys/${encodeURIComponent(a.surveyId)}/questions`;
          if (a.nextUrl) assertNextUrlPrefix(a.nextUrl, expected);
          const body = a.nextUrl
            ? await sendSanitized(a.nextUrl)
            : await sendSanitized(expected, { items_per_page: a.itemsPerPage });
          const paged = expectPaged(body, "questions", expected);
          return {
            count: paged.items.length,
            questions: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextUrl ? { nextUrl: paged.nextUrl } : {}),
          };
        }
        case "survicate_list_survey_responses": {
          const a = args as {
            surveyId: string;
            start?: string;
            end?: string;
            itemsPerPage?: number;
            nextUrl?: string;
          };
          const expected = `/surveys/${encodeURIComponent(a.surveyId)}/responses`;
          if (a.nextUrl) assertNextUrlPrefix(a.nextUrl, expected);
          const body = a.nextUrl
            ? await sendSanitized(a.nextUrl)
            : await sendSanitized(expected, {
                start: a.start,
                end: a.end,
                items_per_page: a.itemsPerPage,
              });
          const paged = expectPaged(body, "responses", expected);
          return {
            count: paged.items.length,
            responses: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextUrl ? { nextUrl: paged.nextUrl } : {}),
          };
        }
        case "survicate_get_respondent_attributes": {
          const a = args as { respondentUuid: string };
          const body = await sendSanitized(`/respondents/${encodeURIComponent(a.respondentUuid)}/attributes`);
          const rec = asRecord(body);
          if (!rec) {
            throw new HttpError(502, "Survicate returned an unexpected respondent attributes payload.", {
              code: "survicate_bad_response",
            });
          }
          return { attributes: rec };
        }
        case "survicate_list_respondent_responses": {
          const a = args as { respondentUuid: string; itemsPerPage?: number; nextUrl?: string };
          const expected = `/respondents/${encodeURIComponent(a.respondentUuid)}/responses`;
          if (a.nextUrl) assertNextUrlPrefix(a.nextUrl, expected);
          const body = a.nextUrl
            ? await sendSanitized(a.nextUrl)
            : await sendSanitized(expected, { items_per_page: a.itemsPerPage });
          const paged = expectPaged(body, "respondent responses", expected);
          return {
            count: paged.items.length,
            responses: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextUrl ? { nextUrl: paged.nextUrl } : {}),
          };
        }
        default:
          throw new HttpError(404, `Unknown Survicate tool: ${toolName}`, { code: "survicate_unknown_tool" });
      }
    },
  };
}
