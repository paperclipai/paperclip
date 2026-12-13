import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { FIBERY_API_SENTINEL_URL, fiberyOperations, fiberyWorkspaceSchema } from "./catalog.js";
export {
  FIBERY_API_SENTINEL_URL,
  FIBERY_METHOD,
  FIBERY_TOOLS,
  fiberyRisk,
  fiberyWorkspaceSchema,
  isCurrentFiberyCatalogEntry,
  isFiberyConnection,
} from "./catalog.js";

export type FiberyRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_SELECT = ["fibery/id", "fibery/public-id", "fibery/creation-date", "fibery/modification-date"];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw failure(502, "fibery_invalid_response", "Fibery returned an invalid response.");
  return value;
}

function summarizeType(raw: unknown) {
  const t = record(raw);
  const meta = record(t["fibery/meta"]);
  const fields = Array.isArray(t["fibery/fields"])
    ? t["fibery/fields"]
      .map(f => record(f))
      .filter(f => f["fibery/deleted?"] !== true)
      .map(f => {
        const fMeta = record(f["fibery/meta"]);
        return {
          name: f["fibery/name"],
          type: f["fibery/type"],
          readOnly: fMeta["fibery/readonly?"] === true,
          required: fMeta["fibery/required?"] === true,
          collection: fMeta["fibery/collection?"] === true,
        };
      })
    : [];
  return {
    id: t["fibery/id"],
    name: t["fibery/name"],
    uiName: meta["ui/title?"] ?? null,
    domain: meta["fibery/domain?"] === true,
    fields,
  };
}

export function fiberyClient(
  headers: Record<string, string>,
  request: FiberyRequest,
  configuredWorkspace: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "fibery_credential_missing",
    message: "Reconnect Fibery to restore its API token.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);
  const parsedWorkspace = fiberyWorkspaceSchema.safeParse(configuredWorkspace);
  if (!parsedWorkspace.success) {
    throw failure(422, "fibery_workspace_required", "Configure the Fibery workspace subdomain (e.g. 'acme' for acme.fibery.io).");
  }
  const workspace = parsedWorkspace.data;
  const baseUrl = `https://${workspace}.fibery.io/api`;

  const fiberyRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders = {
      ...(init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers) ? init.headers : {}),
      Authorization: `Token ${token}`,
    };
    const wireMethod = init.method === "GET" && init.body !== undefined ? "POST" : init.method;
    return request(url, { ...init, method: wireMethod, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: fiberyRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "fibery_invalid_endpoint", message: "Unexpected Fibery endpoint." },
      deadlineExceeded: {
        code: "fibery_deadline_exceeded",
        message: "The Fibery request timed out. A submitted operation may still complete; inspect its state before retrying.",
      },
      inputLimit: { code: "fibery_input_limit", message: "The Fibery request exceeds 4 MiB." },
      outputLimit: { code: "fibery_output_limit", message: "Fibery's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "fibery_outcome_unknown",
        transportMessage: () => "Fibery did not return a result. A submitted operation may still complete; inspect its state before retrying.",
        serverErrorMessage: "Fibery reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "Fibery's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "Fibery returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "fibery_invalid_response", message: "Fibery returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "fibery_request_failed",
          status === 401 || status === 403
            ? "Fibery denied access. Check your workspace subdomain and API token, then reconnect."
            : status === 429
              ? "Fibery rate limited this request. Wait before retrying."
              : status === 404
                ? "Fibery workspace or endpoint was not found. Check the workspace subdomain."
                : "Fibery could not complete this operation. Check the arguments and schema before retrying.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function runCommand(command: string, args: Record<string, unknown> | undefined, write: boolean): Promise<unknown> {
    const payload = args ? [{ command, args }] : [{ command }];
    const response = await transport.send({
      path: "/commands",
      method: write ? "POST" : "GET",
      jsonBody: payload,
    });
    if (!Array.isArray(response.body) || response.body.length === 0) {
      throw write
        ? failure(502, "fibery_outcome_unknown", "Fibery returned an empty or unexpected command response after the write. Inspect the database before retrying.")
        : failure(502, "fibery_invalid_response", "Fibery returned an empty or invalid command response.");
    }
    const entries = response.body;
    const first = record(entries[0]);
    if (first.success !== true) {
      const errResult = record(first.result);
      const errName = typeof errResult.name === "string" ? errResult.name : "";
      const errMsg = typeof errResult.message === "string" && errResult.message.trim()
        ? sanitize(errResult.message) as string
        : "Fibery rejected the command.";
      if (errName.includes("not-found") || errName.includes("schema-field-not-found") || errName.includes("schema-type-not-found")) {
        throw failure(422, "fibery_schema_error", errMsg);
      }
      throw failure(400, "fibery_command_failed", errMsg);
    }
    return first.result;
  }

  async function fetchSchema() {
    const result = record(await runCommand("fibery.schema/query", undefined, false));
    const types = asArray(result["fibery/types"]);
    return {
      version: typeof result["fibery/version"] === "number" ? result["fibery/version"] : null,
      types,
    };
  }

  async function probe() {
    const schema = await fetchSchema();
    const domainTypes = schema.types.filter(
      t => record(record(t)["fibery/meta"])["fibery/domain?"] === true && record(t)["fibery/deleted?"] !== true,
    );
    return sanitize({
      workspace,
      schemaVersion: schema.version,
      databaseCount: domainTypes.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = fiberyOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "fibery_tool_not_found", "Fibery action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "fibery_arguments_invalid", "Invalid Fibery action arguments.");
    const args = record(parsed.data);

    switch (name) {
      case "fibery_list_databases": {
        const includeSystem = args.includeSystem === true;
        const schema = await fetchSchema();
        const databases = schema.types
          .filter(t => {
            const rec = record(t);
            if (rec["fibery/deleted?"] === true) return false;
            return includeSystem || record(rec["fibery/meta"])["fibery/domain?"] === true;
          })
          .map(summarizeType);
        return sanitize({ workspace, schemaVersion: schema.version, databases });
      }
      case "fibery_get_database_schema": {
        const database = String(args.database);
        const schema = await fetchSchema();
        const match = schema.types.find(
          t => record(t)["fibery/name"] === database && record(t)["fibery/deleted?"] !== true,
        );
        if (!match) {
          throw failure(404, "fibery_database_not_found", `Fibery database '${database}' was not found.`);
        }
        return sanitize({ workspace, schemaVersion: schema.version, database: summarizeType(match) });
      }
      case "fibery_query_entities": {
        const database = String(args.database);
        const select = Array.isArray(args.select) && args.select.length > 0 ? args.select : DEFAULT_SELECT;
        const limit = typeof args.limit === "number" ? args.limit : 25;
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const query: Record<string, unknown> = {
          "q/from": database,
          "q/select": select,
          "q/limit": limit,
          "q/offset": offset,
        };
        if (Array.isArray(args.where)) query["q/where"] = args.where;
        if (Array.isArray(args.orderBy) && args.orderBy.length > 0) {
          query["q/order-by"] = args.orderBy.map(clause => {
            const c = record(clause);
            return [[String(c.field)], c.direction === "desc" ? "q/desc" : "q/asc"];
          });
        }
        const cmdArgs: Record<string, unknown> = { query };
        if (args.params && typeof args.params === "object" && !Array.isArray(args.params)) {
          cmdArgs.params = args.params;
        }
        const entities = asArray(await runCommand("fibery.entity/query", cmdArgs, false));
        return sanitize({ workspace, database, count: entities.length, entities });
      }
      case "fibery_get_entity": {
        const database = String(args.database);
        const id = typeof args.id === "string" ? args.id : undefined;
        const publicId = typeof args.publicId === "string" ? args.publicId : undefined;
        if (!id && !publicId) {
          throw failure(422, "fibery_arguments_invalid", "Provide either 'id' or 'publicId' to fetch a Fibery entity.");
        }
        const select = Array.isArray(args.select) && args.select.length > 0 ? args.select : DEFAULT_SELECT;
        const where = id ? ["=", ["fibery/id"], "$target"] : ["=", ["fibery/public-id"], "$target"];
        const entities = asArray(
          await runCommand(
            "fibery.entity/query",
            {
              query: {
                "q/from": database,
                "q/select": select,
                "q/where": where,
                "q/limit": 1,
              },
              params: { $target: id ?? publicId },
            },
            false,
          ),
        );
        if (entities.length === 0) {
          throw failure(404, "fibery_entity_not_found", "Fibery entity not found.");
        }
        return sanitize({ workspace, database, entity: record(entities[0]) });
      }
      case "fibery_create_entity": {
        const database = String(args.database);
        const entity = record(args.entity);
        if (Object.keys(entity).length === 0) {
          throw failure(422, "fibery_arguments_invalid", "Provide at least one field in 'entity'.");
        }
        const created = record(await runCommand("fibery.entity/create", { type: database, entity }, true));
        if (typeof created["fibery/id"] !== "string" || !created["fibery/id"]) {
          throw failure(
            502,
            "fibery_outcome_unknown",
            "Fibery returned a response without 'fibery/id' after create. Query the database before retrying.",
          );
        }
        return sanitize({ workspace, database, entity: created });
      }
      case "fibery_update_entity": {
        const database = String(args.database);
        const id = String(args.id);
        const fields = record(args.fields);
        if (Object.keys(fields).length === 0) {
          throw failure(422, "fibery_arguments_invalid", "Provide at least one field in 'fields'.");
        }
        const updated = await runCommand(
          "fibery.entity/update",
          { type: database, entity: { ...fields, "fibery/id": id } },
          true,
        );
        return sanitize({ workspace, database, id, result: updated });
      }
      default:
        throw failure(404, "fibery_tool_not_found", "Fibery action not found.");
    }
  }

  return { probe, invoke };
}
