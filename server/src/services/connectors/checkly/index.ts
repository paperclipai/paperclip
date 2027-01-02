import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  CHECKLY_API_URL,
  CHECKLY_TOOLS,
  checklyAccountIdSchema,
  checklyOperations,
  checklyRisk,
  isChecklyConnection,
  isCurrentChecklyCatalogEntry,
} from "./catalog.js";

export {
  CHECKLY_API_URL,
  CHECKLY_TOOLS,
  checklyRisk,
  isChecklyConnection,
  isCurrentChecklyCatalogEntry,
};

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const operationsByName = new Map(checklyOperations.map((op) => [op.name, op]));

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function expectArray(body: unknown, label: string): unknown[] {
  if (!Array.isArray(body)) {
    throw failure(502, "checkly_invalid_response", `Checkly returned a malformed ${label} list response.`);
  }
  return body;
}

function expectObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) {
    if (isWrite) {
      throw failure(
        502,
        "checkly_outcome_unknown",
        `Checkly returned an incomplete ${label} write response. Inspect existing checks via checkly_list_checks before retrying.`,
      );
    }
    throw failure(502, "checkly_invalid_response", `Checkly returned a malformed ${label} response.`);
  }
  return rec;
}

function expectWriteId(body: unknown, label: string): Record<string, unknown> {
  const rec = expectObject(body, label, true);
  if (typeof rec.id !== "string" || !checklyAccountIdSchema.safeParse(rec.id).success) {
    throw failure(
      502,
      "checkly_outcome_unknown",
      `Checkly ${label} response omitted a valid check UUID. Inspect existing checks via checkly_list_checks before retrying.`,
    );
  }
  return rec;
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = operationsByName.get(name);
  if (!operation) {
    throw failure(404, "checkly_tool_not_found", "Checkly action not found.");
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(400, "checkly_invalid_input", `Invalid Checkly input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function checklyClient(
  headers: Record<string, string>,
  request: RequestFn = fetch,
  accountIdRaw?: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const parsedAccountId = checklyAccountIdSchema.safeParse(accountIdRaw);
  if (!parsedAccountId.success) {
    throw failure(422, "checkly_missing_account_id", "Checkly Account ID is required and must be a valid UUID.");
  }
  const accountId = parsedAccountId.data;

  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CHECKLY_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "X-Checkly-Account": accountId,
    },
    errors: {
      credentialMissing: {
        code: "checkly_missing_credentials",
        message: "Checkly API key is missing.",
      },
      invalidEndpoint: {
        code: "checkly_invalid_endpoint",
        message: "Checkly endpoint URL is not allowed.",
      },
      deadlineExceeded: {
        code: "checkly_deadline_exceeded",
        message: "Checkly request timed out.",
      },
      inputLimit: {
        code: "checkly_input_too_large",
        message: "Checkly request payload exceeded size limit.",
      },
      outputLimit: {
        code: "checkly_output_limit",
        message: "Checkly response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "checkly_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "Checkly write failed due to a network error; inspect checks via checkly_list_checks before retrying."
            : "Checkly request failed due to a network error.",
        serverErrorMessage: "Checkly returned an upstream server error.",
        interruptedMessage: "Checkly response stream was interrupted.",
        unparseableWriteMessage:
          "Checkly returned an unparseable write response; inspect checks via checkly_list_checks before retrying.",
      },
      invalidResponse: {
        code: "checkly_invalid_response",
        message: "Checkly returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "Checkly authentication failed.", { code: "checkly_auth_failed" });
        }
        if (status === 429) {
          return new HttpError(429, "Checkly rate limit exceeded.", { code: "checkly_rate_limited" });
        }
        return new HttpError(status, `Checkly API request failed with HTTP ${status}.`, { code: "checkly_http_error" });
      },
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function probe() {
    const res = await transport.send({
      path: "/checks",
      method: "GET",
      query: { limit: 1 },
    });
    const items = expectArray(res.body, "checks");
    return sanitize({
      status: "ok",
      accountId,
      sampleCheckCount: items.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "checkly_list_checks": {
        const query: Record<string, unknown> = {};
        if (args.limit !== undefined) query.limit = args.limit;
        if (args.page !== undefined) query.page = args.page;
        const res = await transport.send({ path: "/checks", method: "GET", query });
        const checks = expectArray(res.body, "checks");
        return sanitize({ count: checks.length, checks });
      }
      case "checkly_get_check": {
        const checkId = encodeURIComponent(String(args.checkId));
        const res = await transport.send({ path: `/checks/${checkId}`, method: "GET" });
        return sanitize(expectObject(res.body, "check"));
      }
      case "checkly_list_check_results": {
        const checkId = encodeURIComponent(String(args.checkId));
        const query: Record<string, unknown> = {};
        if (args.limit !== undefined) query.limit = args.limit;
        if (args.page !== undefined) query.page = args.page;
        if (args.hasFailures !== undefined) query.hasFailures = args.hasFailures;
        const res = await transport.send({ path: `/check-results/${checkId}`, method: "GET", query });
        const results = expectArray(res.body, "check results");
        return sanitize({ count: results.length, results });
      }
      case "checkly_list_check_groups": {
        const query: Record<string, unknown> = {};
        if (args.limit !== undefined) query.limit = args.limit;
        if (args.page !== undefined) query.page = args.page;
        const res = await transport.send({ path: "/check-groups", method: "GET", query });
        const groups = expectArray(res.body, "check groups");
        return sanitize({ count: groups.length, groups });
      }
      case "checkly_list_alert_channels": {
        const query: Record<string, unknown> = {};
        if (args.limit !== undefined) query.limit = args.limit;
        if (args.page !== undefined) query.page = args.page;
        const res = await transport.send({ path: "/alert-channels", method: "GET", query });
        const alertChannels = expectArray(res.body, "alert channels");
        return sanitize({ count: alertChannels.length, alertChannels });
      }
      case "checkly_list_dashboards": {
        const query: Record<string, unknown> = {};
        if (args.limit !== undefined) query.limit = args.limit;
        if (args.page !== undefined) query.page = args.page;
        const res = await transport.send({ path: "/dashboards", method: "GET", query });
        const dashboards = expectArray(res.body, "dashboards");
        return sanitize({ count: dashboards.length, dashboards });
      }
      case "checkly_create_api_check": {
        const jsonBody: Record<string, unknown> = {
          name: args.name,
          checkType: "API",
          activated: args.activated ?? true,
          frequency: args.frequency ?? 10,
          locations: args.locations ?? ["us-east-1"],
          request: {
            method: args.method ?? "GET",
            url: args.url,
          },
        };
        if (args.tags !== undefined) jsonBody.tags = args.tags;
        const res = await transport.send({ path: "/checks/api", method: "POST", jsonBody });
        return sanitize(expectWriteId(res.body, "create API check"));
      }
      case "checkly_update_check": {
        const checkId = encodeURIComponent(String(args.checkId));
        const jsonBody: Record<string, unknown> = {};
        if (args.name !== undefined) jsonBody.name = args.name;
        if (args.activated !== undefined) jsonBody.activated = args.activated;
        if (args.muted !== undefined) jsonBody.muted = args.muted;
        if (args.frequency !== undefined) jsonBody.frequency = args.frequency;
        if (args.tags !== undefined) jsonBody.tags = args.tags;
        if (Object.keys(jsonBody).length === 0) {
          throw failure(400, "checkly_invalid_input", "Provide at least one field to update on the Checkly check.");
        }
        const res = await transport.send({ path: `/checks/${checkId}`, method: "PUT", jsonBody });
        return sanitize(expectWriteId(res.body, "update check"));
      }
      default:
        throw failure(404, "checkly_tool_not_found", "Checkly action not found.");
    }
  }

  return { probe, invoke };
}
