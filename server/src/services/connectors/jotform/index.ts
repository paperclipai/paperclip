import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { JOTFORM_API_URL, jotformOperations } from "./catalog.js";

export {
  JOTFORM_API_URL,
  JOTFORM_METHOD,
  JOTFORM_TOOLS,
  isCurrentJotformCatalogEntry,
  isJotformConnection,
  jotformRisk,
} from "./catalog.js";

export type JotformRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractApiKey(headers: Record<string, string>): string {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === "apikey")?.[1]?.trim();
  if (!raw || /[\r\n]/.test(raw)) {
    throw failure(401, "jotform_credential_missing", "Reconnect Jotform to restore its API key.");
  }
  return raw;
}

export function jotformClient(
  headers: Record<string, string>,
  request: JotformRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractApiKey(headers);

  // Rewrite the transport's Authorization header to Jotform's native APIKEY header on the wire.
  const jotformRequest: JotformRequest = (url, init) => {
    const wireHeaders = new Headers(init.headers);
    wireHeaders.delete("authorization");
    wireHeaders.set("APIKEY", apiKey);
    return request(url, { ...init, headers: wireHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: jotformRequest,
    baseUrl: JOTFORM_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "jotform_credential_missing",
        message: "Reconnect Jotform to restore its API key.",
      },
      invalidEndpoint: { code: "jotform_invalid_endpoint", message: "Unexpected Jotform endpoint." },
      deadlineExceeded: { code: "jotform_deadline_exceeded", message: "The Jotform request timed out." },
      inputLimit: { code: "jotform_input_limit", message: "The Jotform request exceeds 4 MiB." },
      outputLimit: { code: "jotform_output_limit", message: "Jotform's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "jotform_outcome_unknown",
        transportMessage: () => "Jotform did not return a result. Inspect form submissions before retrying.",
        serverErrorMessage: "Jotform reported an error after this write. Inspect form submissions before retrying.",
        interruptedMessage: "Jotform's response was interrupted.",
        unparseableWriteMessage: "Jotform returned an unreadable response after the submission was sent.",
      },
      invalidResponse: { code: "jotform_invalid_response", message: "Jotform returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "jotform_request_failed",
          status === 401 || status === 403
            ? "Jotform denied access. Check your API key permissions under Settings -> API and reconnect."
            : status === 404
              ? "Jotform could not find the requested form or submission."
              : status === 429
                ? "Jotform rate limited this request. Wait before retrying."
                : "Jotform could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectObjectContent(body: unknown, label: string): Record<string, unknown> {
    const envelope = record(body);
    if (!envelope.content || typeof envelope.content !== "object" || Array.isArray(envelope.content)) {
      throw failure(502, "jotform_invalid_response", `Jotform did not return a valid ${label} object.`);
    }
    return envelope.content as Record<string, unknown>;
  }

  function expectArrayContent(body: unknown, label: string): unknown[] {
    const envelope = record(body);
    if (!Array.isArray(envelope.content)) {
      throw failure(502, "jotform_invalid_response", `Jotform did not return a valid ${label} list.`);
    }
    return envelope.content;
  }

  async function probe() {
    const response = await transport.send({ path: "/user", method: "GET" });
    const content = expectObjectContent(response.body, "user");
    return sanitize({
      status: "ok",
      username: typeof content.username === "string" ? content.username : undefined,
      accountType: typeof content.account_type === "string" ? content.account_type : undefined,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = jotformOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "jotform_tool_not_found", "Jotform action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "jotform_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "jotform_get_user": {
        const res = await transport.send({ path: "/user", method: "GET" });
        return sanitize(expectObjectContent(res.body, "user"));
      }
      case "jotform_get_usage": {
        const res = await transport.send({ path: "/user/usage", method: "GET" });
        return sanitize(expectObjectContent(res.body, "usage"));
      }
      case "jotform_list_forms": {
        const res = await transport.send({
          path: "/user/forms",
          method: "GET",
          query: {
            offset: args.offset,
            limit: args.limit ?? 20,
            orderby: args.orderby,
          },
        });
        const forms = expectArrayContent(res.body, "forms");
        return sanitize({ forms, count: forms.length });
      }
      case "jotform_get_form": {
        const formId = args.formId as string;
        const res = await transport.send({ path: `/form/${formId}`, method: "GET" });
        return sanitize(expectObjectContent(res.body, "form"));
      }
      case "jotform_list_form_questions": {
        const formId = args.formId as string;
        const res = await transport.send({ path: `/form/${formId}/questions`, method: "GET" });
        return sanitize({ formId, questions: expectObjectContent(res.body, "questions") });
      }
      case "jotform_list_form_submissions": {
        const formId = args.formId as string;
        const res = await transport.send({
          path: `/form/${formId}/submissions`,
          method: "GET",
          query: {
            offset: args.offset,
            limit: args.limit ?? 20,
            orderby: args.orderby,
          },
        });
        const submissions = expectArrayContent(res.body, "submissions");
        return sanitize({ formId, submissions, count: submissions.length });
      }
      case "jotform_get_submission": {
        const submissionId = args.submissionId as string;
        const res = await transport.send({ path: `/submission/${submissionId}`, method: "GET" });
        return sanitize(expectObjectContent(res.body, "submission"));
      }
      case "jotform_create_form_submission": {
        const formId = args.formId as string;
        const answers = record(args.answers);
        const formParams = new URLSearchParams();
        for (const [key, value] of Object.entries(answers)) {
          formParams.set(`submission[${key}]`, String(value));
        }
        const res = await transport.send({
          path: `/form/${formId}/submissions`,
          method: "POST",
          rawBody: formParams.toString(),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
        const envelope = record(res.body);
        const content = record(envelope.content);
        if (typeof content.submissionID !== "string" || content.submissionID.length === 0) {
          throw failure(
            502,
            "jotform_outcome_unknown",
            "Jotform returned an incomplete submission response. Inspect form submissions before retrying.",
          );
        }
        return sanitize({
          formId,
          submissionID: content.submissionID,
          url: typeof content.URL === "string" ? content.URL : undefined,
        });
      }
      default:
        throw failure(404, "jotform_tool_not_found", "Jotform action not found.");
    }
  }

  return { probe, invoke };
}
