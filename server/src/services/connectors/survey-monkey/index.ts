import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  SURVEY_MONKEY_API_URL,
  SURVEY_MONKEY_TOOL_BY_NAME,
  surveymonkeyNumericId,
} from "./catalog.js";
export {
  SURVEY_MONKEY_API_URL,
  SURVEY_MONKEY_METHOD,
  SURVEY_MONKEY_TOOLS,
  isCurrentSurveyMonkeyCatalogEntry,
  isSurveyMonkeyConnection,
  surveyMonkeyRisk,
} from "./catalog.js";

export type SurveyMonkeyRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function mapSurveyMonkeyError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, `SurveyMonkey rejected the Access Token or scopes (HTTP ${status}).`, {
      code: "surveymonkey_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "SurveyMonkey resource not found.", {
      code: "surveymonkey_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "SurveyMonkey API rate limit exceeded.", {
      code: "surveymonkey_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `SurveyMonkey rejected the request (HTTP ${status}).`, {
      code: "surveymonkey_bad_request",
    });
  }
  return new HttpError(502, `SurveyMonkey returned an upstream server error (HTTP ${status}).`, {
    code: "surveymonkey_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `SurveyMonkey ${context} returned an unexpected non-object response.`, {
      code: "surveymonkey_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertPagedData(
  body: unknown,
  context: string,
): { items: unknown[]; page: unknown; perPage: unknown; total: unknown; hasNext: boolean } {
  const obj = assertObject(body, context);
  if (!Array.isArray(obj.data)) {
    throw new HttpError(502, `SurveyMonkey ${context} is missing array field 'data'.`, {
      code: "surveymonkey_invalid_response",
    });
  }
  const links =
    obj.links && typeof obj.links === "object" && !Array.isArray(obj.links)
      ? (obj.links as Record<string, unknown>)
      : null;
  return {
    items: obj.data,
    page: obj.page ?? null,
    perPage: obj.per_page ?? null,
    total: obj.total ?? null,
    hasNext: typeof links?.next === "string" && links.next.length > 0,
  };
}

export function surveyMonkeyClient(
  headers: Record<string, string>,
  request: SurveyMonkeyRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: SURVEY_MONKEY_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "surveymonkey_credential_missing",
        message: "SurveyMonkey connection is missing a valid Bearer Access Token.",
      },
      invalidEndpoint: {
        code: "surveymonkey_invalid_endpoint",
        message: "SurveyMonkey request path escaped the pinned api.surveymonkey.com/v3 endpoint.",
      },
      deadlineExceeded: {
        code: "surveymonkey_deadline_exceeded",
        message: "SurveyMonkey request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "surveymonkey_input_limit",
        message: "SurveyMonkey request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "surveymonkey_output_limit",
        message: "SurveyMonkey response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "surveymonkey_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "SurveyMonkey write outcome is unknown after a transport error. Inspect surveymonkey_list_surveys or surveymonkey_list_collectors before retrying."
            : "SurveyMonkey request failed due to a network transport error.",
        serverErrorMessage:
          "SurveyMonkey returned a 5xx response during a write. Inspect surveymonkey_list_surveys or surveymonkey_list_collectors before retrying.",
        interruptedMessage:
          "SurveyMonkey write response was interrupted before completion. Inspect surveymonkey_list_surveys or surveymonkey_list_collectors before retrying.",
        unparseableWriteMessage:
          "SurveyMonkey write returned an unparseable response. Inspect surveymonkey_list_surveys or surveymonkey_list_collectors before retrying.",
      },
      invalidResponse: {
        code: "surveymonkey_invalid_response",
        message: "SurveyMonkey returned an invalid JSON response.",
      },
      httpError: mapSurveyMonkeyError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/users/me", method: "GET" });
      const user = assertObject(res.body, "probe");
      return transport.sanitize({
        ok: true,
        userId: user.id ?? null,
        username: typeof user.username === "string" ? user.username : null,
        accountType: typeof user.account_type === "string" ? user.account_type : null,
      });
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = SURVEY_MONKEY_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown SurveyMonkey tool: ${toolName}`, {
          code: "surveymonkey_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new HttpError(
          400,
          `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          { code: "surveymonkey_invalid_arguments" },
        );
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "surveymonkey_get_current_user": {
          const res = await transport.send({ path: "/users/me", method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_current_user"));
        }
        case "surveymonkey_list_surveys": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.per_page = input.perPage;
          if (input.title !== undefined) query.title = input.title;
          if (input.sortBy !== undefined) query.sort_by = input.sortBy;
          if (input.sortOrder !== undefined) query.sort_order = input.sortOrder;
          const res = await transport.send({ path: "/surveys", method: "GET", query });
          const paged = assertPagedData(res.body, "list_surveys");
          return transport.sanitize({
            surveys: paged.items,
            count: paged.items.length,
            page: paged.page,
            perPage: paged.perPage,
            total: paged.total,
            hasNext: paged.hasNext,
          });
        }
        case "surveymonkey_get_survey": {
          const res = await transport.send({ path: `/surveys/${input.surveyId}`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_survey"));
        }
        case "surveymonkey_get_survey_details": {
          const res = await transport.send({
            path: `/surveys/${input.surveyId}/details`,
            method: "GET",
          });
          return transport.sanitize(assertObject(res.body, "get_survey_details"));
        }
        case "surveymonkey_list_collectors": {
          const query: Record<string, unknown> = {};
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.per_page = input.perPage;
          const res = await transport.send({
            path: `/surveys/${input.surveyId}/collectors`,
            method: "GET",
            query,
          });
          const paged = assertPagedData(res.body, "list_collectors");
          return transport.sanitize({
            collectors: paged.items,
            count: paged.items.length,
            page: paged.page,
            perPage: paged.perPage,
            total: paged.total,
            hasNext: paged.hasNext,
          });
        }
        case "surveymonkey_list_responses": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.page !== undefined) query.page = input.page;
          if (input.perPage !== undefined) query.per_page = input.perPage;
          const res = await transport.send({
            path: `/surveys/${input.surveyId}/responses`,
            method: "GET",
            query,
          });
          const paged = assertPagedData(res.body, "list_responses");
          return transport.sanitize({
            responses: paged.items,
            count: paged.items.length,
            page: paged.page,
            perPage: paged.perPage,
            total: paged.total,
            hasNext: paged.hasNext,
          });
        }
        case "surveymonkey_create_survey": {
          const jsonBody: Record<string, unknown> = { title: input.title };
          if (input.nickname !== undefined) jsonBody.nickname = input.nickname;
          if (input.language !== undefined) jsonBody.language = input.language;
          const res = await transport.send({
            path: "/surveys",
            method: "POST",
            jsonBody,
          });
          const created =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!created || !surveymonkeyNumericId.safeParse(created.id).success) {
            throw new HttpError(
              502,
              "SurveyMonkey create_survey returned an unconfirmed 2xx response; inspect surveymonkey_list_surveys before retrying.",
              { code: "surveymonkey_outcome_unknown" },
            );
          }
          return transport.sanitize(created);
        }
        case "surveymonkey_create_collector": {
          const jsonBody: Record<string, unknown> = { type: input.type };
          if (input.name !== undefined) jsonBody.name = input.name;
          const res = await transport.send({
            path: `/surveys/${input.surveyId}/collectors`,
            method: "POST",
            jsonBody,
          });
          const created =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!created || !surveymonkeyNumericId.safeParse(created.id).success) {
            throw new HttpError(
              502,
              "SurveyMonkey create_collector returned an unconfirmed 2xx response; inspect surveymonkey_list_collectors before retrying.",
              { code: "surveymonkey_outcome_unknown" },
            );
          }
          return transport.sanitize(created);
        }
        default:
          throw new HttpError(404, `Unknown SurveyMonkey tool: ${toolName}`, {
            code: "surveymonkey_unknown_tool",
          });
      }
    },
  };
}
