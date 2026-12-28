import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TYPEFORM_API_URL, typeformOperations } from "./catalog.js";
export {
  TYPEFORM_API_URL,
  TYPEFORM_METHOD,
  TYPEFORM_TOOLS,
  isCurrentTypeformCatalogEntry,
  isTypeformConnection,
  typeformRisk,
} from "./catalog.js";

export type TypeformRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function requireItems(value: Record<string, unknown>, label: string): unknown[] {
  if (!Array.isArray(value.items)) {
    throw failure(502, "typeform_invalid_response", `Typeform returned an invalid ${label} list response.`);
  }
  return value.items;
}

function summarizeForm(value: unknown) {
  const f = record(value);
  const links = record(f._links);
  const settings = record(f.settings);
  return {
    id: f.id,
    title: f.title,
    type: f.type,
    workspaceId: f.workspace_id ?? null,
    workspaceName: f.workspace_name ?? null,
    isPublic: settings.is_public ?? null,
    createdAt: f.created_at ?? null,
    lastUpdatedAt: f.last_updated_at ?? null,
    displayUrl: typeof links.display === "string" ? links.display : null,
  };
}

function summarizeWorkspace(value: unknown) {
  const w = record(value);
  const forms = record(w.forms);
  return {
    id: w.id,
    name: w.name,
    default: w.default ?? false,
    shared: w.shared ?? false,
    formCount: typeof forms.count === "number" ? forms.count : null,
  };
}

function summarizeWebhook(value: unknown) {
  const wh = record(value);
  return {
    id: wh.id,
    formId: wh.form_id,
    tag: wh.tag,
    url: wh.url,
    enabled: wh.enabled,
    verifySsl: wh.verify_ssl,
    createdAt: wh.created_at,
    updatedAt: wh.updated_at,
  };
}

export function typeformClient(
  headers: Record<string, string>,
  request: TypeformRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TYPEFORM_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "typeform_credential_missing",
        message: "Reconnect Typeform to restore its Personal Access Token.",
      },
      invalidEndpoint: { code: "typeform_invalid_endpoint", message: "Unexpected Typeform endpoint." },
      deadlineExceeded: {
        code: "typeform_deadline_exceeded",
        message: "The Typeform request timed out. A submitted write may still complete; inspect its state before retrying.",
      },
      inputLimit: { code: "typeform_input_limit", message: "The Typeform request exceeds 4 MiB." },
      outputLimit: { code: "typeform_output_limit", message: "Typeform's response exceeded 4 MiB. Request a smaller page." },
      outcomeUnknown: {
        code: "typeform_outcome_unknown",
        transportMessage: () => "Typeform did not return a result. A submitted write may still complete; inspect its state before retrying.",
        serverErrorMessage: "Typeform reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "Typeform's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "Typeform returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "typeform_invalid_response", message: "Typeform returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "typeform_request_failed",
          status === 401 || status === 403
            ? "Typeform denied access. Check your Personal Access Token scopes (accounts:read, forms:read/write, responses:read, workspaces:read/write) and reconnect."
            : status === 429
              ? "Typeform rate limited this request. Wait before retrying."
              : status === 404
                ? "Typeform could not find the requested form, workspace, or webhook."
                : "Typeform could not complete this operation. Check the arguments and token scopes before retrying.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function send(
    path: string,
    method: "GET" | "POST" | "PATCH" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function probe() {
    const me = record(await send("/me"));
    if (typeof me.user_id !== "string" && typeof me.email !== "string") {
      throw failure(502, "typeform_invalid_response", "Typeform did not return a valid user profile.");
    }
    return sanitize({
      userId: me.user_id ?? null,
      email: me.email ?? null,
      alias: me.alias ?? null,
      language: me.language ?? null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = typeformOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "typeform_tool_not_found", "Typeform action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "typeform_arguments_invalid", "Invalid Typeform action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "typeform_get_account": {
        result = await probe();
        break;
      }
      case "typeform_list_workspaces": {
        const data = record(
          await send("/workspaces", "GET", undefined, {
            search: args.search,
            page: args.page,
            page_size: args.pageSize ?? 20,
          }),
        );
        result = {
          totalItems: typeof data.total_items === "number" ? data.total_items : null,
          pageCount: typeof data.page_count === "number" ? data.page_count : null,
          workspaces: requireItems(data, "workspace").map(summarizeWorkspace),
        };
        break;
      }
      case "typeform_list_forms": {
        const data = record(
          await send("/forms", "GET", undefined, {
            search: args.search,
            workspace_id: args.workspaceId,
            page: args.page,
            page_size: args.pageSize ?? 20,
          }),
        );
        result = {
          totalItems: typeof data.total_items === "number" ? data.total_items : null,
          pageCount: typeof data.page_count === "number" ? data.page_count : null,
          forms: requireItems(data, "form").map(summarizeForm),
        };
        break;
      }
      case "typeform_get_form": {
        const id = encodeURIComponent(String(args.formId));
        const form = record(await send(`/forms/${id}`));
        result = {
          ...summarizeForm(form),
          settings: form.settings ?? null,
          fields: Array.isArray(form.fields)
            ? form.fields.map((field) => {
                const f = record(field);
                return {
                  id: f.id,
                  ref: f.ref,
                  title: f.title,
                  type: f.type,
                  properties: f.properties ?? null,
                  validations: f.validations ?? null,
                };
              })
            : [],
        };
        break;
      }
      case "typeform_list_responses": {
        const id = encodeURIComponent(String(args.formId));
        const data = record(
          await send(`/forms/${id}/responses`, "GET", undefined, {
            page_size: args.pageSize ?? 25,
            since: args.since,
            until: args.until,
            after: args.after,
            before: args.before,
            completed: args.completed,
            query: args.query,
          }),
        );
        result = {
          totalItems: typeof data.total_items === "number" ? data.total_items : null,
          pageCount: typeof data.page_count === "number" ? data.page_count : null,
          responses: requireItems(data, "response").map((item) => {
            const r = record(item);
            return {
              responseId: r.response_id ?? r.token ?? null,
              token: r.token ?? null,
              landedAt: r.landed_at ?? null,
              submittedAt: r.submitted_at ?? null,
              answers: Array.isArray(r.answers) ? r.answers : [],
            };
          }),
        };
        break;
      }
      case "typeform_list_webhooks": {
        const id = encodeURIComponent(String(args.formId));
        const data = record(await send(`/forms/${id}/webhooks`));
        result = {
          webhooks: requireItems(data, "webhook").map(summarizeWebhook),
        };
        break;
      }
      case "typeform_create_form": {
        const payload: Record<string, unknown> = {
          title: args.title,
          type: args.type ?? "form",
        };
        if (typeof args.workspaceId === "string") {
          payload.workspace = { href: `${TYPEFORM_API_URL}/workspaces/${encodeURIComponent(args.workspaceId)}` };
        }
        if (Array.isArray(args.fields)) {
          payload.fields = args.fields.map((field) => {
            const f = record(field);
            const built: Record<string, unknown> = { title: f.title, type: f.type };
            if (f.ref) built.ref = f.ref;
            if (typeof f.required === "boolean") built.validations = { required: f.required };
            if (Array.isArray(f.choices) && f.choices.length > 0) {
              built.properties = { choices: f.choices.map((label) => ({ label: String(label) })) };
            }
            return built;
          });
        }
        const createdForm = record(await send("/forms", "POST", payload));
        if (typeof createdForm.id !== "string" || createdForm.id.trim().length === 0) {
          throw failure(504, "typeform_outcome_unknown", "Typeform create form returned no record ID; outcome is unknown.");
        }
        result = summarizeForm(createdForm);
        break;
      }
      case "typeform_update_form_title": {
        const id = encodeURIComponent(String(args.formId));
        await send(`/forms/${id}`, "PATCH", [{ op: "replace", path: "/title", value: args.title }]);
        result = { formId: args.formId, title: args.title, updated: true };
        break;
      }
      case "typeform_create_workspace": {
        const createdWorkspace = record(await send("/workspaces", "POST", { name: args.name }));
        if (typeof createdWorkspace.id !== "string" || createdWorkspace.id.trim().length === 0) {
          throw failure(504, "typeform_outcome_unknown", "Typeform create workspace returned no record ID; outcome is unknown.");
        }
        result = summarizeWorkspace(createdWorkspace);
        break;
      }
      default:
        throw failure(404, "typeform_tool_not_found", "Typeform action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
