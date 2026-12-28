import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { PANDADOC_API_URL, pandadocOperations } from "./catalog.js";

export {
  PANDADOC_API_URL,
  PANDADOC_METHOD,
  PANDADOC_TOOLS,
  isCurrentPandadocCatalogEntry,
  isPandadocConnection,
  pandadocRisk,
} from "./catalog.js";

export type PandadocRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractPandaDocApiKey(headers: Record<string, string>): string {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1]?.trim();
  if (!raw || !/^API-Key [^\r\n]+$/.test(raw)) {
    throw failure(401, "pandadoc_credential_missing", "Reconnect PandaDoc to restore its API key.");
  }
  return raw.slice(8).trim();
}

export function pandadocClient(
  headers: Record<string, string>,
  request: PandadocRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractPandaDocApiKey(headers);

  // Swap Bearer back to PandaDoc's native `Authorization: API-Key <key>` header on the wire.
  const pandadocRequest: PandadocRequest = (url, init) => {
    const wireHeaders = new Headers(init.headers);
    wireHeaders.set("Authorization", `API-Key ${apiKey}`);
    return request(url, { ...init, headers: wireHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: pandadocRequest,
    baseUrl: PANDADOC_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "pandadoc_credential_missing",
        message: "Reconnect PandaDoc to restore its API key.",
      },
      invalidEndpoint: { code: "pandadoc_invalid_endpoint", message: "Unexpected PandaDoc endpoint." },
      deadlineExceeded: { code: "pandadoc_deadline_exceeded", message: "The PandaDoc request timed out." },
      inputLimit: { code: "pandadoc_input_limit", message: "The PandaDoc request exceeds 4 MiB." },
      outputLimit: { code: "pandadoc_output_limit", message: "PandaDoc's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "pandadoc_outcome_unknown",
        transportMessage: () => "PandaDoc did not return a result. Inspect documents or contacts before retrying.",
        serverErrorMessage: "PandaDoc reported an error after this write. Inspect documents or contacts before retrying.",
        interruptedMessage: "PandaDoc's response was interrupted.",
        unparseableWriteMessage: "PandaDoc returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "pandadoc_invalid_response", message: "PandaDoc returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "pandadoc_request_failed",
          status === 401 || status === 403
            ? "PandaDoc denied access. Check your API key in PandaDoc Developer Dashboard and reconnect."
            : status === 404
              ? "PandaDoc could not find the requested document, template, or contact."
              : status === 429
                ? "PandaDoc rate limited this request. Wait before retrying."
                : "PandaDoc could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw failure(
        502,
        isWrite ? "pandadoc_outcome_unknown" : "pandadoc_invalid_response",
        isWrite
          ? `PandaDoc returned an incomplete ${label} write response. Inspect existing records before retrying.`
          : `PandaDoc did not return a valid ${label} object.`,
      );
    }
    const obj = body as Record<string, unknown>;
    if (isWrite && (typeof obj.id !== "string" || obj.id.length === 0)) {
      throw failure(
        502,
        "pandadoc_outcome_unknown",
        `PandaDoc returned an incomplete ${label} write response without an ID. Inspect existing records before retrying.`,
      );
    }
    return obj;
  }

  function expectResultsArray(body: unknown, label: string): unknown[] {
    const obj = expectObject(body, label);
    if (!Array.isArray(obj.results)) {
      throw failure(502, "pandadoc_invalid_response", `PandaDoc did not return a valid ${label} list.`);
    }
    return obj.results;
  }

  async function probe() {
    const res = await transport.send({ path: "/templates", method: "GET", query: { count: 1 } });
    const results = expectResultsArray(res.body, "templates");
    return sanitize({ status: "ok", templateSampleCount: results.length });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = pandadocOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "pandadoc_tool_not_found", "PandaDoc action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "pandadoc_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "pandadoc_list_documents": {
        const res = await transport.send({
          path: "/documents",
          method: "GET",
          query: { q: args.q, status: args.status, count: args.count ?? 20, page: args.page ?? 1 },
        });
        const documents = expectResultsArray(res.body, "documents");
        return sanitize({ documents, count: documents.length });
      }
      case "pandadoc_get_document": {
        const documentId = encodeURIComponent(args.documentId as string);
        const res = await transport.send({ path: `/documents/${documentId}`, method: "GET" });
        return sanitize(expectObject(res.body, "document"));
      }
      case "pandadoc_get_document_details": {
        const documentId = encodeURIComponent(args.documentId as string);
        const res = await transport.send({ path: `/documents/${documentId}/details`, method: "GET" });
        return sanitize(expectObject(res.body, "document details"));
      }
      case "pandadoc_list_templates": {
        const res = await transport.send({
          path: "/templates",
          method: "GET",
          query: { q: args.q, count: args.count ?? 20, page: args.page ?? 1 },
        });
        const templates = expectResultsArray(res.body, "templates");
        return sanitize({ templates, count: templates.length });
      }
      case "pandadoc_list_contacts": {
        const res = await transport.send({
          path: "/contacts",
          method: "GET",
          query: { email: args.email, count: args.count ?? 20, page: args.page ?? 1 },
        });
        const contacts = expectResultsArray(res.body, "contacts");
        return sanitize({ contacts, count: contacts.length });
      }
      case "pandadoc_list_folders": {
        const res = await transport.send({
          path: "/documents/folders",
          method: "GET",
          query: { count: args.count ?? 20, page: args.page ?? 1 },
        });
        const folders = expectResultsArray(res.body, "folders");
        return sanitize({ folders, count: folders.length });
      }
      case "pandadoc_create_document_from_template": {
        const recipients = (args.recipients as Array<Record<string, unknown>>).map((r) => ({
          email: r.email,
          ...(r.firstName !== undefined ? { first_name: r.firstName } : {}),
          ...(r.lastName !== undefined ? { last_name: r.lastName } : {}),
          ...(r.role !== undefined ? { role: r.role } : {}),
        }));
        const jsonBody: Record<string, unknown> = {
          name: args.name,
          template_uuid: args.templateUuid,
          recipients,
        };
        if (args.tokens !== undefined) jsonBody.tokens = args.tokens;
        if (args.tags !== undefined) jsonBody.tags = args.tags;
        const res = await transport.send({ path: "/documents", method: "POST", jsonBody });
        return sanitize(expectObject(res.body, "document", true));
      }
      case "pandadoc_send_document": {
        const documentId = encodeURIComponent(args.documentId as string);
        const jsonBody: Record<string, unknown> = {};
        if (args.subject !== undefined) jsonBody.subject = args.subject;
        if (args.message !== undefined) jsonBody.message = args.message;
        if (args.silent !== undefined) jsonBody.silent = args.silent;
        const res = await transport.send({ path: `/documents/${documentId}/send`, method: "POST", jsonBody });
        return sanitize(expectObject(res.body, "document", true));
      }
      case "pandadoc_create_contact": {
        const jsonBody: Record<string, unknown> = { email: args.email };
        if (args.firstName !== undefined) jsonBody.first_name = args.firstName;
        if (args.lastName !== undefined) jsonBody.last_name = args.lastName;
        if (args.company !== undefined) jsonBody.company = args.company;
        if (args.jobTitle !== undefined) jsonBody.job_title = args.jobTitle;
        const res = await transport.send({ path: "/contacts", method: "POST", jsonBody });
        return sanitize(expectObject(res.body, "contact", true));
      }
      default:
        throw failure(404, "pandadoc_tool_not_found", "PandaDoc action not found.");
    }
  }

  return { probe, invoke };
}
