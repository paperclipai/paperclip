import { HttpError } from "../../../errors.js";
import {
  CROWDIN_API_URL,
  CROWDIN_METHOD,
  CROWDIN_TOOLS,
  crowdinOperations,
  crowdinRisk,
  isCrowdinConnection,
  isCurrentCrowdinCatalogEntry,
} from "./catalog.js";
import {
  createGovernedRestTransport,
  type GovernedRestRequest,
} from "../rest-transport.js";

export {
  CROWDIN_API_URL,
  CROWDIN_METHOD,
  CROWDIN_TOOLS,
  crowdinRisk,
  isCrowdinConnection,
  isCurrentCrowdinCatalogEntry,
};

const MAX_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string) {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(502, "crowdin_invalid_response", "Crowdin returned an unexpected response shape.");
  }
  return value as Record<string, unknown>;
}

function requireArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw failure(502, "crowdin_invalid_response", "Crowdin returned an unexpected list response shape.");
  }
  return value;
}

function unwrapList(body: unknown): { items: Record<string, unknown>[]; pagination: Record<string, unknown> | null } {
  const root = requireRecord(body);
  const rawList = requireArray(root.data);
  const items = rawList.map((entry) => {
    const obj = requireRecord(entry);
    return obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? obj.data as Record<string, unknown>
      : obj;
  });
  const pagination = root.pagination && typeof root.pagination === "object" && !Array.isArray(root.pagination)
    ? root.pagination as Record<string, unknown>
    : null;
  return { items, pagination };
}

function unwrapItem(body: unknown): Record<string, unknown> {
  const root = requireRecord(body);
  return requireRecord(root.data);
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

export function crowdinClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: CROWDIN_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: { code: "crowdin_credential_missing", message: "Reconnect Crowdin with a valid Personal Access Token." },
      invalidEndpoint: { code: "crowdin_invalid_endpoint", message: "Unexpected Crowdin API endpoint." },
      deadlineExceeded: { code: "crowdin_deadline_exceeded", message: "The Crowdin request timed out." },
      inputLimit: { code: "crowdin_input_limit", message: "The Crowdin request exceeds 4 MiB." },
      outputLimit: { code: "crowdin_output_limit", message: "Crowdin's response exceeded 4 MiB. Use a smaller limit or narrower filter." },
      outcomeUnknown: {
        code: "crowdin_outcome_unknown",
        transportMessage: (isWrite) => isWrite
          ? "Crowdin did not return a result. Inspect the project before retrying."
          : "The Crowdin request timed out or failed before returning a result.",
        serverErrorMessage: "Crowdin reported an error after this write. Inspect the project before retrying.",
        interruptedMessage: "Crowdin's response was interrupted.",
        unparseableWriteMessage: "Crowdin returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "crowdin_invalid_response", message: "Crowdin returned an invalid JSON response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "crowdin_request_failed",
          status === 401 || status === 403
            ? "Crowdin denied access. Check your Personal Access Token scopes and reconnect."
            : status === 429
              ? "Crowdin rate limited this request. Wait before retrying."
              : "Crowdin could not complete this operation. Check the project ID and arguments, then retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({ path: "/user", method: "GET" });
    const user = unwrapItem(response.body);
    return sanitize({
      id: user.id,
      username: user.username,
      email: user.email,
      fullName: user.fullName ?? null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = crowdinOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "crowdin_tool_not_found", "Crowdin action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "crowdin_arguments_invalid", "Invalid Crowdin action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "crowdin_get_user": {
        const response = await transport.send({ path: "/user", method: "GET" });
        const user = unwrapItem(response.body);
        result = {
          id: user.id,
          username: user.username,
          email: user.email,
          fullName: user.fullName ?? null,
          timezone: user.timezone ?? null,
        };
        break;
      }
      case "crowdin_list_projects": {
        const qs = queryString({
          limit: args.limit as number | undefined,
          offset: args.offset as number | undefined,
        });
        const response = await transport.send({ path: `/projects${qs}`, method: "GET" });
        const { items, pagination } = unwrapList(response.body);
        result = {
          projects: items.map((p) => ({
            id: p.id,
            name: p.name,
            identifier: p.identifier,
            sourceLanguageId: p.sourceLanguageId,
            targetLanguageIds: Array.isArray(p.targetLanguageIds) ? p.targetLanguageIds : [],
            visibility: p.visibility ?? null,
          })),
          pagination,
        };
        break;
      }
      case "crowdin_get_project": {
        const response = await transport.send({ path: `/projects/${args.projectId}`, method: "GET" });
        const p = unwrapItem(response.body);
        result = {
          id: p.id,
          name: p.name,
          identifier: p.identifier,
          description: p.description ?? null,
          sourceLanguageId: p.sourceLanguageId,
          targetLanguageIds: Array.isArray(p.targetLanguageIds) ? p.targetLanguageIds : [],
          visibility: p.visibility ?? null,
        };
        break;
      }
      case "crowdin_get_language_progress": {
        const qs = queryString({
          limit: args.limit as number | undefined,
          offset: args.offset as number | undefined,
        });
        const response = await transport.send({ path: `/projects/${args.projectId}/languages/progress${qs}`, method: "GET" });
        const { items, pagination } = unwrapList(response.body);
        result = {
          languages: items.map((item) => ({
            languageId: item.languageId,
            languageName: record(item.language).name ?? null,
            translationProgress: item.translationProgress ?? 0,
            approvalProgress: item.approvalProgress ?? 0,
            words: item.words ?? null,
            phrases: item.phrases ?? null,
          })),
          pagination,
        };
        break;
      }
      case "crowdin_list_files": {
        const qs = queryString({
          limit: args.limit as number | undefined,
          offset: args.offset as number | undefined,
        });
        const response = await transport.send({ path: `/projects/${args.projectId}/files${qs}`, method: "GET" });
        const { items, pagination } = unwrapList(response.body);
        result = {
          files: items.map((f) => ({
            id: f.id,
            name: f.name,
            path: f.path ?? null,
            type: f.type ?? null,
            status: f.status ?? null,
          })),
          pagination,
        };
        break;
      }
      case "crowdin_list_strings": {
        const qs = queryString({
          filter: args.filter as string | undefined,
          limit: args.limit as number | undefined,
          offset: args.offset as number | undefined,
        });
        const response = await transport.send({ path: `/projects/${args.projectId}/strings${qs}`, method: "GET" });
        const { items, pagination } = unwrapList(response.body);
        result = {
          strings: items.map((s) => ({
            id: s.id,
            identifier: s.identifier ?? null,
            text: s.text,
            context: s.context ?? null,
            fileId: s.fileId ?? null,
            isHidden: s.isHidden ?? false,
          })),
          pagination,
        };
        break;
      }
      case "crowdin_list_translations": {
        const qs = queryString({
          stringId: args.stringId as number,
          languageId: args.languageId as string,
          limit: args.limit as number | undefined,
          offset: args.offset as number | undefined,
        });
        const response = await transport.send({ path: `/projects/${args.projectId}/translations${qs}`, method: "GET" });
        const { items, pagination } = unwrapList(response.body);
        result = {
          translations: items.map((t) => ({
            id: t.id,
            text: t.text,
            rating: t.rating ?? 0,
            createdAt: t.createdAt ?? null,
          })),
          pagination,
        };
        break;
      }
      case "crowdin_add_string": {
        const payload: Record<string, unknown> = { text: args.text };
        if (args.identifier !== undefined) payload.identifier = args.identifier;
        if (args.context !== undefined) payload.context = args.context;
        if (args.fileId !== undefined) payload.fileId = args.fileId;
        if (args.maxLength !== undefined) payload.maxLength = args.maxLength;
        const response = await transport.send({
          path: `/projects/${args.projectId}/strings`,
          method: "POST",
          jsonBody: payload,
        });
        const created = unwrapItem(response.body);
        result = {
          id: created.id,
          identifier: created.identifier ?? null,
          text: created.text,
        };
        break;
      }
      case "crowdin_add_translation": {
        const response = await transport.send({
          path: `/projects/${args.projectId}/translations`,
          method: "POST",
          jsonBody: {
            stringId: args.stringId,
            languageId: args.languageId,
            text: args.text,
          },
        });
        const created = unwrapItem(response.body);
        result = {
          id: created.id,
          text: created.text,
          createdAt: created.createdAt ?? null,
        };
        break;
      }
      case "crowdin_add_comment": {
        const payload: Record<string, unknown> = {
          text: args.text,
          stringId: args.stringId,
          targetLanguageId: args.targetLanguageId,
          type: args.type ?? "comment",
        };
        if (args.issueType !== undefined) payload.issueType = args.issueType;
        const response = await transport.send({
          path: `/projects/${args.projectId}/comments`,
          method: "POST",
          jsonBody: payload,
        });
        const created = unwrapItem(response.body);
        result = {
          id: created.id,
          text: created.text,
          type: created.type ?? null,
        };
        break;
      }
      default:
        throw failure(404, "crowdin_tool_not_found", "Crowdin action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
