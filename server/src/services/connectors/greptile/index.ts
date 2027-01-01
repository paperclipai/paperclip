import { HttpError, notFound, unprocessable } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { GREPTILE_API_URL, GREPTILE_METHOD, REVIEW_FINAL_STATUSES, greptileOperations } from "./catalog.js";

export {
  GREPTILE_API_URL,
  GREPTILE_METHOD,
  GREPTILE_TOOLS,
  greptileRisk,
  isCurrentGreptileCatalogEntry,
} from "./catalog.js";

export type GreptileRequest = (url: string, init: RequestInit) => Promise<Response>;

// Diffs can be up to 3,000,000 bytes and the JSON envelope adds escaping, so
// allow 4 MiB for requests and responses.
const MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_POLL_SECONDS = 30;

export function isGreptileConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "greptile" &&
    connection.config.connectionMethodKey === GREPTILE_METHOD &&
    (connection.config.url === GREPTILE_API_URL || connection.config.url === `${GREPTILE_API_URL}/`)
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Greptile returned an unexpected ${label} response.`, {
      code: "greptile_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function page(body: unknown, label: string, key: string) {
  const obj = asObject(body, label);
  if (!Array.isArray(obj.items)) {
    throw new HttpError(502, `Greptile returned an unexpected ${label} list response.`, {
      code: "greptile_invalid_response",
    });
  }
  return {
    count: obj.items.length,
    [key]: obj.items,
    nextCursor: typeof obj.nextCursor === "string" ? obj.nextCursor : null,
  };
}

function greptileHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Greptile rejected the API key. Reconnect Greptile with a valid, unexpired API key.", {
      code: "greptile_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(
      403,
      "Greptile denied this request. The API key may lack the required role, the repository may not be accessible, or merge request reviews or posting may be disabled for the repository.",
      { code: "greptile_forbidden" },
    );
  }
  if (status === 404) {
    return new HttpError(404, "The requested Greptile resource was not found.", { code: "greptile_not_found" });
  }
  if (status === 413) {
    return new HttpError(413, "Greptile rejected the request because it is too large.", {
      code: "greptile_payload_too_large",
    });
  }
  if (status === 422) {
    return new HttpError(
      422,
      "Greptile could not process the review request. A commit may not exist on the code host, or the merge request may be closed or merged.",
      { code: "greptile_unprocessable" },
    );
  }
  if (status === 429) {
    return new HttpError(429, "Greptile rate-limited this request. Retry later.", { code: "greptile_rate_limited" });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Greptile rejected the request (HTTP ${status}).`, { code: "greptile_bad_request" });
  }
  return new HttpError(502, `Greptile API failed with HTTP ${status}.`, { code: "greptile_upstream_error" });
}

function retryAfterSeconds(headers: Headers): number {
  const raw = headers.get("retry-after");
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 3600) return parsed;
  return DEFAULT_POLL_SECONDS;
}

function compactQuery(values: Record<string, unknown>): Record<string, unknown> | undefined {
  const query: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) query[key] = value;
  }
  return Object.keys(query).length > 0 ? query : undefined;
}

export function greptileClient(
  headers: Record<string, string>,
  request: GreptileRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: GREPTILE_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "greptile_credential_missing",
        message: "Reconnect Greptile with a valid Greptile API key.",
        pattern: /^Bearer [^\s\r\n]+$/,
      },
      invalidEndpoint: {
        code: "greptile_invalid_endpoint",
        message: "Greptile request resolved outside the allowed Greptile API origin.",
      },
      deadlineExceeded: {
        code: "greptile_deadline_exceeded",
        message: "Greptile request exceeded the execution deadline.",
      },
      inputLimit: {
        code: "greptile_input_limit",
        message: "Greptile request body exceeded the maximum allowed size.",
      },
      outputLimit: {
        code: "greptile_output_limit",
        message: "Greptile response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "greptile_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Greptile review request failed over the network; list recent code reviews before retrying."
            : "Greptile read request failed over the network.",
        serverErrorMessage:
          "Greptile returned a server error while creating a review; list recent code reviews before retrying.",
        interruptedMessage: "Greptile review request was interrupted; list recent code reviews before retrying.",
        unparseableWriteMessage:
          "Greptile returned an unparseable response while creating a review; list recent code reviews before retrying.",
      },
      invalidResponse: {
        code: "greptile_invalid_response",
        message: "Greptile returned an invalid JSON response.",
      },
      httpError: greptileHttpError,
    },
  });

  async function get(path: string, query?: Record<string, unknown>) {
    const response = await transport.send({ method: "GET", path, query });
    return { body: transport.sanitize(response.body), headers: response.headers };
  }

  async function probe() {
    const { body } = await get("/whoami");
    const obj = asObject(body, "API key details");
    const organizations = Array.isArray(obj.organizations) ? obj.organizations : [];
    const first = organizations[0] as { organization?: { name?: unknown }; role?: unknown } | undefined;
    return {
      ok: true,
      organization: typeof first?.organization?.name === "string" ? first.organization.name : null,
      role: typeof first?.role === "string" ? first.role : null,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const op = greptileOperations.find((entry) => entry.name === name);
    if (!op) throw notFound(`Unknown Greptile tool: ${name}`);

    const parsed = op.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw unprocessable(
        issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid Greptile arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    switch (name) {
      case "greptile_whoami": {
        const { body } = await get("/whoami");
        return asObject(body, "API key details");
      }
      case "greptile_list_repositories": {
        const { body } = await get(
          "/repositories",
          compactQuery({ name: args.name, remoteUrl: args.remoteUrl, pageSize: args.pageSize, cursor: args.cursor }),
        );
        return page(body, "repositories", "repositories");
      }
      case "greptile_get_repository": {
        const { body } = await get(`/repositories/${encodeURIComponent(args.id as string)}`);
        return asObject(body, "repository");
      }
      case "greptile_create_code_review": {
        let response: Awaited<ReturnType<typeof transport.send>>;
        try {
          response = await transport.send({ method: "POST", path: "/code-reviews", jsonBody: args });
        } catch (error) {
          // Greptile may have accepted the review before the deadline fired, so
          // a retry could spend credits twice or cancel the first review.
          if (error instanceof HttpError && error.status === 504) {
            throw new HttpError(
              502,
              "Greptile review request timed out and may have started; list recent code reviews before retrying.",
              { code: "greptile_outcome_unknown" },
            );
          }
          throw error;
        }
        const review = asObject(transport.sanitize(response.body), "code review");
        if (typeof review.id !== "string" || review.id.length === 0) {
          throw new HttpError(
            502,
            "Greptile accepted the review request but returned no review id; list recent code reviews before retrying.",
            { code: "greptile_outcome_unknown" },
          );
        }
        return { ...review, nextCheckAfterSeconds: DEFAULT_POLL_SECONDS };
      }
      case "greptile_get_code_review": {
        const { body, headers: responseHeaders } = await get(
          `/code-reviews/${encodeURIComponent(args.id as string)}`,
        );
        const review = asObject(body, "code review");
        const final = typeof review.status === "string" && REVIEW_FINAL_STATUSES.has(review.status);
        return { ...review, nextCheckAfterSeconds: final ? null : retryAfterSeconds(responseHeaders) };
      }
      case "greptile_list_code_reviews": {
        const { body } = await get(
          "/code-reviews",
          compactQuery({
            repositoryId: args.repositoryId,
            remoteUrl: args.remoteUrl,
            mergeRequestKey: args.mergeRequestKey,
            status: args.status,
            pageSize: args.pageSize,
            cursor: args.cursor,
          }),
        );
        return page(body, "code reviews", "codeReviews");
      }
      case "greptile_list_findings": {
        const { body } = await get(
          "/findings",
          compactQuery({
            reviewId: args.reviewId,
            customRuleId: args.customRuleId,
            repositoryId: args.repositoryId,
            mergeRequestKey: args.mergeRequestKey,
            pageSize: args.pageSize,
            cursor: args.cursor,
          }),
        );
        return page(body, "findings", "findings");
      }
      default:
        throw notFound(`Unknown Greptile tool: ${name}`);
    }
  }

  return { probe, invoke };
}
