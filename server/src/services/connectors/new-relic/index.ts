import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { NEW_RELIC_API_URL, newRelicOperations } from "./catalog.js";
export {
  NEW_RELIC_API_URL,
  NEW_RELIC_METHOD,
  NEW_RELIC_TOOLS,
  isCurrentNewRelicCatalogEntry,
  isNewRelicConnection,
  newRelicRisk,
} from "./catalog.js";

export type NewRelicRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

const Q_LIST_ACCOUNTS = `query { actor { user { id name email } accounts { id name } } }`;
const Q_SEARCH_ENTITIES = `query($query: String!, $cursor: String) {
  actor {
    entitySearch(query: $query) {
      count
      results(cursor: $cursor) {
        nextCursor
        entities { guid name entityType accountId permalink }
      }
    }
  }
}`;
const Q_GET_ENTITY = `query($guid: EntityGuid!) {
  actor {
    entity(guid: $guid) {
      guid name entityType accountId permalink
      tags { key values }
    }
  }
}`;
const Q_RUN_NRQL = `query($accountId: Int!, $nrql: Nrql!) {
  actor {
    account(id: $accountId) {
      nrql(query: $nrql) { results }
    }
  }
}`;
const Q_LIST_ALERT_POLICIES = `query($accountId: Int!, $cursor: String) {
  actor {
    account(id: $accountId) {
      alerts {
        policiesSearch(cursor: $cursor) {
          nextCursor
          policies { id name incidentPreference }
        }
      }
    }
  }
}`;
const M_CREATE_ALERT_POLICY = `mutation($accountId: Int!, $policy: AlertsPolicyInput!) {
  alertsPolicyCreate(accountId: $accountId, policy: $policy) {
    id name incidentPreference
  }
}`;
const M_ADD_ENTITY_TAGS = `mutation($guid: EntityGuid!, $tags: [TaggingTagInput!]!) {
  taggingAddTagsToEntity(guid: $guid, tags: $tags) {
    errors { message type }
  }
}`;
const M_CREATE_DASHBOARD = `mutation($accountId: Int!, $dashboard: DashboardInput!) {
  dashboardCreate(accountId: $accountId, dashboard: $dashboard) {
    entityResult { guid name }
    errors { description type }
  }
}`;

export function newRelicClient(
  headers: Record<string, string>,
  request: NewRelicRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "new_relic_credential_missing",
    message: "Reconnect New Relic to restore its User API Key.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);

  const newRelicRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoingHeaders[k] = v;
      }
    }
    outgoingHeaders["API-Key"] = token;
    return request(url, { ...init, method: "POST", headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: newRelicRequest,
    baseUrl: NEW_RELIC_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "new_relic_invalid_endpoint", message: "Unexpected New Relic endpoint." },
      deadlineExceeded: { code: "new_relic_deadline_exceeded", message: "The New Relic request timed out." },
      inputLimit: { code: "new_relic_input_limit", message: "The New Relic request exceeds 4 MiB." },
      outputLimit: { code: "new_relic_output_limit", message: "New Relic's response exceeded 4 MiB. Narrow your NRQL or entity search query." },
      outcomeUnknown: {
        code: "new_relic_outcome_unknown",
        transportMessage: (isWrite) => isWrite
          ? "New Relic did not return a result. Inspect its state before retrying."
          : "The New Relic request timed out or failed before returning a result.",
        serverErrorMessage: "New Relic reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "New Relic's response was interrupted.",
        unparseableWriteMessage: "New Relic returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "new_relic_invalid_response", message: "New Relic returned an invalid GraphQL response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "new_relic_request_failed",
          status === 401 || status === 403
            ? "New Relic denied access. Check your User API Key (NRAK-...) and permissions, then reconnect."
            : status === 429
              ? "New Relic rate limited this request. Wait before retrying."
              : "New Relic could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function graphql(query: string, variables: Record<string, unknown> = {}, readOnly = true): Promise<Record<string, unknown>> {
    const response = await transport.send({
      path: "",
      method: readOnly ? "GET" : "POST",
      jsonBody: { query, variables },
    });
    const body = record(response.body);
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      throw failure(422, "new_relic_graphql_error", "New Relic NerdGraph rejected this query or mutation.");
    }
    const data = body.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw failure(502, "new_relic_invalid_response", "New Relic did not return a valid GraphQL data object.");
    }
    return data as Record<string, unknown>;
  }

  async function probe() {
    const data = await graphql(Q_LIST_ACCOUNTS, {}, true);
    const actor = record(data.actor);
    const user = record(actor.user);
    if (!user.id && !Array.isArray(actor.accounts)) {
      throw failure(502, "new_relic_invalid_response", "New Relic did not return a valid actor profile.");
    }
    return sanitize({ user, accounts: Array.isArray(actor.accounts) ? actor.accounts : [] });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = newRelicOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "new_relic_tool_not_found", "New Relic action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "new_relic_arguments_invalid", "Invalid New Relic action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "new_relic_list_accounts": {
        const data = await graphql(Q_LIST_ACCOUNTS, {}, true);
        const actor = record(data.actor);
        result = { user: record(actor.user), accounts: Array.isArray(actor.accounts) ? actor.accounts : [] };
        break;
      }
      case "new_relic_search_entities": {
        const data = await graphql(Q_SEARCH_ENTITIES, {
          query: args.query,
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        }, true);
        const search = record(record(data.actor).entitySearch);
        const results = record(search.results);
        result = {
          count: typeof search.count === "number" ? search.count : 0,
          nextCursor: results.nextCursor ?? null,
          entities: Array.isArray(results.entities) ? results.entities : [],
        };
        break;
      }
      case "new_relic_get_entity": {
        const data = await graphql(Q_GET_ENTITY, { guid: args.guid }, true);
        result = { entity: record(data.actor).entity ?? null };
        break;
      }
      case "new_relic_run_nrql": {
        const data = await graphql(Q_RUN_NRQL, { accountId: args.accountId, nrql: args.nrql }, true);
        const nrql = record(record(record(data.actor).account).nrql);
        result = { results: Array.isArray(nrql.results) ? nrql.results : [] };
        break;
      }
      case "new_relic_list_alert_policies": {
        const data = await graphql(Q_LIST_ALERT_POLICIES, {
          accountId: args.accountId,
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        }, true);
        const policiesSearch = record(record(record(record(data.actor).account).alerts).policiesSearch);
        result = {
          nextCursor: policiesSearch.nextCursor ?? null,
          policies: Array.isArray(policiesSearch.policies) ? policiesSearch.policies : [],
        };
        break;
      }
      case "new_relic_create_alert_policy": {
        const data = await graphql(M_CREATE_ALERT_POLICY, {
          accountId: args.accountId,
          policy: {
            name: args.name,
            incidentPreference: args.incidentPreference ?? "PER_POLICY",
          },
        }, false);
        result = record(data.alertsPolicyCreate);
        break;
      }
      case "new_relic_add_entity_tags": {
        const data = await graphql(M_ADD_ENTITY_TAGS, {
          guid: args.guid,
          tags: args.tags,
        }, false);
        const mutationResult = record(data.taggingAddTagsToEntity);
        if (Array.isArray(mutationResult.errors) && mutationResult.errors.length > 0) {
          throw failure(422, "new_relic_mutation_error", "New Relic rejected adding entity tags. Check the entity GUID and tag values.");
        }
        result = mutationResult;
        break;
      }
      case "new_relic_create_dashboard": {
        const pages = Array.isArray(args.pages)
          ? (args.pages as Array<Record<string, unknown>>).map(p => ({ ...p, widgets: [] }))
          : [{ name: "Overview", widgets: [] }];
        const data = await graphql(M_CREATE_DASHBOARD, {
          accountId: args.accountId,
          dashboard: {
            name: args.name,
            ...(args.description !== undefined ? { description: args.description } : {}),
            permissions: args.permissions ?? "PUBLIC_READ_WRITE",
            pages,
          },
        }, false);
        const mutationResult = record(data.dashboardCreate);
        if (Array.isArray(mutationResult.errors) && mutationResult.errors.length > 0) {
          throw failure(422, "new_relic_mutation_error", "New Relic rejected creating the dashboard. Check the account ID and dashboard fields.");
        }
        result = mutationResult;
        break;
      }
      default:
        throw failure(404, "new_relic_tool_not_found", "New Relic action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
