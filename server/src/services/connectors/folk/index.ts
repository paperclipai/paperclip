import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { FOLK_API_URL, folkOperations } from "./catalog.js";
export {
  FOLK_API_URL,
  FOLK_METHOD,
  FOLK_TOOLS,
  folkRisk,
  isCurrentFolkCatalogEntry,
  isFolkConnection,
} from "./catalog.js";

export type FolkRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractNextCursor(pagination: unknown): string | null {
  const pag = record(pagination);
  if (!pag || typeof pag.nextLink !== "string" || pag.nextLink.length === 0) return null;
  try {
    const parsed = new URL(pag.nextLink);
    if (parsed.origin !== "https://api.folk.app") return null;
    const cursor = parsed.searchParams.get("cursor");
    return cursor && cursor.length > 0 ? cursor : null;
  } catch {
    return null;
  }
}

function summarizeGroup(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    id: typeof row.id === "string" ? row.id : null,
    name: typeof row.name === "string" ? row.name : null,
    visibility: typeof row.visibility === "string" ? row.visibility : null,
    emoji: typeof row.emoji === "string" ? row.emoji : null,
  };
}

function summarizePerson(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const groups = Array.isArray(row.groups)
    ? row.groups.map((entry) => {
        const grp = record(entry) ?? {};
        return {
          id: typeof grp.id === "string" ? grp.id : null,
          name: typeof grp.name === "string" ? grp.name : null,
        };
      })
    : [];
  const companies = Array.isArray(row.companies)
    ? row.companies.map((entry) => {
        const comp = record(entry) ?? {};
        return {
          id: typeof comp.id === "string" ? comp.id : null,
          name: typeof comp.name === "string" ? comp.name : null,
        };
      })
    : [];
  return {
    id: typeof row.id === "string" ? row.id : null,
    firstName: typeof row.firstName === "string" ? row.firstName : null,
    lastName: typeof row.lastName === "string" ? row.lastName : null,
    fullName: typeof row.fullName === "string" ? row.fullName : null,
    jobTitle: typeof row.jobTitle === "string" ? row.jobTitle : null,
    description: typeof row.description === "string" ? row.description : null,
    emails: Array.isArray(row.emails) ? row.emails.filter((e): e is string => typeof e === "string") : [],
    phones: Array.isArray(row.phones) ? row.phones.filter((p): p is string => typeof p === "string") : [],
    groups,
    companies,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : null,
  };
}

function summarizeCompany(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const groups = Array.isArray(row.groups)
    ? row.groups.map((entry) => {
        const grp = record(entry) ?? {};
        return {
          id: typeof grp.id === "string" ? grp.id : null,
          name: typeof grp.name === "string" ? grp.name : null,
        };
      })
    : [];
  return {
    id: typeof row.id === "string" ? row.id : null,
    name: typeof row.name === "string" ? row.name : null,
    description: typeof row.description === "string" ? row.description : null,
    industry: typeof row.industry === "string" ? row.industry : null,
    employeeRange: typeof row.employeeRange === "string" ? row.employeeRange : null,
    foundationYear: typeof row.foundationYear === "number" ? row.foundationYear : null,
    emails: Array.isArray(row.emails) ? row.emails.filter((e): e is string => typeof e === "string") : [],
    urls: Array.isArray(row.urls) ? row.urls.filter((u): u is string => typeof u === "string") : [],
    groups,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : null,
  };
}

function summarizeNote(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const entity = record(row.entity);
  return {
    id: typeof row.id === "string" ? row.id : null,
    content: typeof row.content === "string" ? row.content : null,
    visibility: typeof row.visibility === "string" ? row.visibility : null,
    entityId: typeof entity?.id === "string" ? entity.id : null,
    entityType: typeof entity?.entityType === "string" ? entity.entityType : null,
    entityName:
      (typeof entity?.fullName === "string" && entity.fullName) ||
      (typeof entity?.name === "string" && entity.name) ||
      null,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : null,
  };
}

export function folkClient(
  headers: Record<string, string>,
  request: FolkRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: FOLK_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "folk_credential_missing",
        message: "Reconnect Folk to restore its API key.",
      },
      invalidEndpoint: { code: "folk_invalid_endpoint", message: "Unexpected Folk endpoint." },
      deadlineExceeded: { code: "folk_deadline_exceeded", message: "The Folk request timed out." },
      inputLimit: { code: "folk_input_limit", message: "The Folk request exceeds 4 MiB." },
      outputLimit: { code: "folk_output_limit", message: "Folk's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "folk_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Folk did not return a result after submitting this write. Inspect Folk CRM before retrying to avoid duplicate records."
            : "Folk did not return a result.",
        serverErrorMessage: "Folk reported a server error after this write was submitted. Inspect Folk CRM before retrying to avoid duplicates.",
        interruptedMessage: "Folk's response was interrupted. Inspect Folk CRM before retrying any write.",
        unparseableWriteMessage: "Folk returned an unreadable response after the write was submitted. Inspect Folk CRM before retrying.",
      },
      invalidResponse: { code: "folk_invalid_response", message: "Folk returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "folk_request_failed",
          status === 401 || status === 403
            ? "Folk denied access. Check your API key permissions and reconnect."
            : status === 429
              ? "Folk rate limited this request. Wait before retrying."
              : status === 404
                ? "Folk record not found."
                : "Folk could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function sendWrite(path: string, jsonBody: Record<string, unknown>) {
    try {
      return await transport.send({ path, method: "POST", jsonBody });
    } catch (error) {
      if (error instanceof HttpError && error.status === 504) {
        throw failure(
          504,
          "folk_outcome_unknown",
          "Folk timed out after submitting this write; the record may already exist. Inspect Folk CRM before retrying to avoid duplicates.",
        );
      }
      throw error;
    }
  }

  async function probe() {
    const response = await transport.send({ path: "/users/me", method: "GET" });
    const data = record(record(response.body)?.data);
    if (!data || typeof data.id !== "string" || data.id.length === 0) {
      throw failure(502, "folk_invalid_response", "Folk did not return a valid user profile.");
    }
    return sanitize({
      id: data.id,
      fullName: typeof data.fullName === "string" ? data.fullName : null,
      email: typeof data.email === "string" ? data.email : null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = folkOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "folk_tool_not_found", "Folk action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "folk_arguments_invalid", "Invalid Folk action arguments.");
    const args = parsed.data as Record<string, unknown>;

    let result: unknown;
    switch (name) {
      case "folk_get_current_user": {
        const response = await transport.send({ path: "/users/me", method: "GET" });
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string") {
          throw failure(502, "folk_invalid_response", "Folk returned an invalid current user payload.");
        }
        result = {
          user: {
            id: data.id,
            fullName: typeof data.fullName === "string" ? data.fullName : null,
            email: typeof data.email === "string" ? data.email : null,
          },
        };
        break;
      }
      case "folk_list_groups":
      case "folk_list_people":
      case "folk_list_companies":
      case "folk_list_notes": {
        const limit = typeof args.limit === "number" ? args.limit : 25;
        const query: Record<string, unknown> = { limit };
        if (typeof args.cursor === "string") query.cursor = args.cursor;
        const pathByTool: Record<string, string> = {
          folk_list_groups: "/groups",
          folk_list_people: "/people",
          folk_list_companies: "/companies",
          folk_list_notes: "/notes",
        };
        const response = await transport.send({ path: pathByTool[name]!, method: "GET", query });
        const data = record(record(response.body)?.data);
        if (!data || !Array.isArray(data.items)) {
          throw failure(502, "folk_invalid_response", "Folk returned an invalid list payload.");
        }
        const nextCursor = extractNextCursor(data.pagination);
        if (name === "folk_list_groups") {
          result = { groups: data.items.map(summarizeGroup), nextCursor, hasNext: nextCursor !== null };
        } else if (name === "folk_list_people") {
          result = { people: data.items.map(summarizePerson), nextCursor, hasNext: nextCursor !== null };
        } else if (name === "folk_list_companies") {
          result = { companies: data.items.map(summarizeCompany), nextCursor, hasNext: nextCursor !== null };
        } else {
          result = { notes: data.items.map(summarizeNote), nextCursor, hasNext: nextCursor !== null };
        }
        break;
      }
      case "folk_get_person": {
        const personId = String(args.personId);
        const response = await transport.send({ path: `/people/${encodeURIComponent(personId)}`, method: "GET" });
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string") {
          throw failure(502, "folk_invalid_response", "Folk returned an invalid person payload.");
        }
        result = { person: summarizePerson(data) };
        break;
      }
      case "folk_get_company": {
        const companyId = String(args.companyId);
        const response = await transport.send({ path: `/companies/${encodeURIComponent(companyId)}`, method: "GET" });
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string") {
          throw failure(502, "folk_invalid_response", "Folk returned an invalid company payload.");
        }
        result = { company: summarizeCompany(data) };
        break;
      }
      case "folk_create_person": {
        const body: Record<string, unknown> = {};
        if (typeof args.firstName === "string") body.firstName = args.firstName;
        if (typeof args.lastName === "string") body.lastName = args.lastName;
        if (typeof args.jobTitle === "string") body.jobTitle = args.jobTitle;
        if (typeof args.description === "string") body.description = args.description;
        if (Array.isArray(args.emails)) body.emails = args.emails;
        if (Array.isArray(args.phones)) body.phones = args.phones;
        if (Array.isArray(args.groupIds)) body.groups = args.groupIds.map((id) => ({ id }));
        const response = await sendWrite("/people", body);
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string" || data.id.length === 0) {
          throw failure(
            502,
            "folk_outcome_unknown",
            "Folk returned an incomplete response when creating the person. Inspect Folk CRM before retrying.",
          );
        }
        result = { person: summarizePerson(data) };
        break;
      }
      case "folk_create_note": {
        const body: Record<string, unknown> = {
          entity: { id: String(args.entityId) },
          content: String(args.content),
        };
        if (typeof args.visibility === "string") body.visibility = args.visibility;
        const response = await sendWrite("/notes", body);
        const data = record(record(response.body)?.data);
        if (!data || typeof data.id !== "string" || data.id.length === 0) {
          throw failure(
            502,
            "folk_outcome_unknown",
            "Folk returned an incomplete response when creating the note. Inspect Folk CRM before retrying.",
          );
        }
        result = { note: summarizeNote(data) };
        break;
      }
      default:
        throw failure(404, "folk_tool_not_found", "Folk action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
