import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TURSO_API_URL } from "./catalog.js";

export {
  TURSO_API_URL,
  TURSO_METHOD,
  TURSO_TOOLS,
  TURSO_CATALOG_TOOLS,
  tursoRisk,
  isTursoConnection,
  isCurrentTursoCatalogEntry,
} from "./catalog.js";

export type TursoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SIZE_LIMIT_RE = /^[0-9]+(?:mb|gb|kb)$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "turso_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "turso_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requireSlug(value: unknown, field: string): string {
  if (typeof value !== "string" || !SLUG_RE.test(value.trim())) {
    throw failure(422, "turso_invalid_input", `${field} must be a lowercase alphanumeric slug with hyphens.`);
  }
  return value.trim();
}

function optionalSlug(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireSlug(value, field);
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "turso_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function summarizeOrg(raw: unknown) {
  const o = record(raw);
  return {
    id: typeof o.id === "string" ? o.id : null,
    name: typeof o.name === "string" ? o.name : null,
    slug: typeof o.slug === "string" ? o.slug : null,
    type: typeof o.type === "string" ? o.type : null,
    planId: typeof o.plan_id === "string" ? o.plan_id : null,
    overages: typeof o.overages === "boolean" ? o.overages : null,
    blockedReads: typeof o.blocked_reads === "boolean" ? o.blocked_reads : null,
    blockedWrites: typeof o.blocked_writes === "boolean" ? o.blocked_writes : null,
  };
}

function summarizeGroup(raw: unknown) {
  const g = record(raw);
  return {
    uuid: typeof g.uuid === "string" ? g.uuid : null,
    name: typeof g.name === "string" ? g.name : null,
    primary: typeof g.primary === "string" ? g.primary : null,
    locations: Array.isArray(g.locations) ? g.locations.filter((x): x is string => typeof x === "string") : [],
    archived: typeof g.archived === "boolean" ? g.archived : null,
    deleteProtection: typeof g.delete_protection === "boolean" ? g.delete_protection : null,
  };
}

function summarizeDatabase(raw: unknown) {
  const d = record(raw);
  return {
    name: typeof d.Name === "string" ? d.Name : typeof d.name === "string" ? d.name : null,
    dbId: typeof d.DbId === "string" ? d.DbId : typeof d.dbId === "string" ? d.dbId : null,
    hostname: typeof d.Hostname === "string" ? d.Hostname : typeof d.hostname === "string" ? d.hostname : null,
    group: typeof d.group === "string" ? d.group : null,
    primaryRegion: typeof d.primaryRegion === "string" ? d.primaryRegion : null,
    regions: Array.isArray(d.regions) ? d.regions.filter((x): x is string => typeof x === "string") : [],
    databaseType: typeof d.database_type === "string" ? d.database_type : null,
    sleeping: typeof d.sleeping === "boolean" ? d.sleeping : null,
    archived: typeof d.archived === "boolean" ? d.archived : null,
    isSchema: typeof d.is_schema === "boolean" ? d.is_schema : null,
    deleteProtection: typeof d.delete_protection === "boolean" ? d.delete_protection : null,
  };
}

export function tursoClient(
  headers: Record<string, string>,
  request: TursoRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TURSO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "turso_credential_missing",
        message: "Turso Platform API token is missing. Reconnect Turso with a valid API token.",
      },
      invalidEndpoint: {
        code: "turso_invalid_endpoint",
        message: "Unexpected Turso Platform API endpoint.",
      },
      deadlineExceeded: {
        code: "turso_deadline_exceeded",
        message: "The Turso request timed out.",
      },
      inputLimit: {
        code: "turso_input_limit",
        message: "The Turso request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "turso_output_limit",
        message: "Turso response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "turso_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Turso did not confirm the database write. Call turso_list_databases before retrying."
            : "Turso did not return a result.",
        serverErrorMessage: "Turso reported a server error during a write. Call turso_list_databases before retrying.",
        interruptedMessage: "Turso response was interrupted. Call turso_list_databases before retrying writes.",
        unparseableWriteMessage: "Turso returned an unreadable write response. Call turso_list_databases before retrying.",
      },
      invalidResponse: {
        code: "turso_invalid_response",
        message: "Turso returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "turso_unauthorized", "Turso rejected the Platform API token.");
        }
        if (status === 404) return failure(404, "turso_not_found", "Turso organization, group, or database was not found.");
        if (status === 429) return failure(429, "turso_rate_limited", "Turso rate limit exceeded.");
        if (status === 400 || status === 409 || status === 422) {
          return failure(status, "turso_bad_request", "Turso rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "turso_http_error", `Turso returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/organizations", method: "GET" });
    if (!Array.isArray(res.body)) {
      throw failure(502, "turso_invalid_response", "Invalid Turso organizations probe response.");
    }
    return transport.sanitize({
      connected: true,
      organizationCount: res.body.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "turso_list_organizations": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/organizations", method: "GET" });
        if (!Array.isArray(res.body)) {
          throw failure(502, "turso_invalid_response", "Invalid Turso organizations list.");
        }
        result = {
          count: res.body.length,
          organizations: res.body.map(summarizeOrg),
        };
        break;
      }

      case "turso_list_groups": {
        const args = assertPlainObject(parameters, ["orgSlug"]);
        const orgSlug = requireSlug(args.orgSlug, "orgSlug");
        const res = await transport.send({ path: `/organizations/${orgSlug}/groups`, method: "GET" });
        const groups = record(res.body).groups;
        if (!Array.isArray(groups)) {
          throw failure(502, "turso_invalid_response", "Invalid Turso groups list.");
        }
        result = {
          count: groups.length,
          groups: groups.map(summarizeGroup),
        };
        break;
      }

      case "turso_list_databases": {
        const args = assertPlainObject(parameters, ["orgSlug", "group"]);
        const orgSlug = requireSlug(args.orgSlug, "orgSlug");
        const group = optionalSlug(args.group, "group");
        const res = await transport.send({
          path: `/organizations/${orgSlug}/databases`,
          method: "GET",
          query: { group },
        });
        const databases = record(res.body).databases;
        if (!Array.isArray(databases)) {
          throw failure(502, "turso_invalid_response", "Invalid Turso databases list.");
        }
        result = {
          count: databases.length,
          databases: databases.map(summarizeDatabase),
        };
        break;
      }

      case "turso_get_database": {
        const args = assertPlainObject(parameters, ["orgSlug", "databaseName"]);
        const orgSlug = requireSlug(args.orgSlug, "orgSlug");
        const databaseName = requireSlug(args.databaseName, "databaseName");
        const res = await transport.send({
          path: `/organizations/${orgSlug}/databases/${databaseName}`,
          method: "GET",
        });
        const db = record(record(res.body).database);
        if (typeof db.Name !== "string" && typeof db.DbId !== "string") {
          throw failure(502, "turso_invalid_response", "Invalid Turso database payload.");
        }
        result = summarizeDatabase(db);
        break;
      }

      case "turso_get_database_usage": {
        const args = assertPlainObject(parameters, ["orgSlug", "databaseName"]);
        const orgSlug = requireSlug(args.orgSlug, "orgSlug");
        const databaseName = requireSlug(args.databaseName, "databaseName");
        const res = await transport.send({
          path: `/organizations/${orgSlug}/databases/${databaseName}/usage`,
          method: "GET",
        });
        const body = record(res.body);
        const total = record(body.total);
        const db = record(body.database);
        if (typeof db.uuid !== "string" && typeof total.rows_read !== "number") {
          throw failure(502, "turso_invalid_response", "Invalid Turso database usage payload.");
        }
        result = {
          databaseUuid: typeof db.uuid === "string" ? db.uuid : null,
          total: {
            rowsRead: typeof total.rows_read === "number" ? total.rows_read : 0,
            rowsWritten: typeof total.rows_written === "number" ? total.rows_written : 0,
            storageBytes: typeof total.storage_bytes === "number" ? total.storage_bytes : 0,
            bytesSynced: typeof total.bytes_synced === "number" ? total.bytes_synced : 0,
          },
        };
        break;
      }

      case "turso_list_locations": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/locations", method: "GET" });
        const locs = record(res.body).locations;
        if (!locs || typeof locs !== "object" || Array.isArray(locs)) {
          throw failure(502, "turso_invalid_response", "Invalid Turso locations payload.");
        }
        const entries = Object.entries(locs as Record<string, unknown>).map(([code, label]) => ({
          code,
          label: typeof label === "string" ? label : code,
        }));
        result = {
          count: entries.length,
          locations: entries,
        };
        break;
      }

      case "turso_create_database": {
        const args = assertPlainObject(parameters, ["orgSlug", "name", "group", "sizeLimit", "isSchema"]);
        const orgSlug = requireSlug(args.orgSlug, "orgSlug");
        const dbName = requireSlug(args.name, "name");
        const group = requireSlug(args.group, "group");
        let sizeLimit: string | undefined;
        if (args.sizeLimit !== undefined) {
          if (typeof args.sizeLimit !== "string" || !SIZE_LIMIT_RE.test(args.sizeLimit.trim())) {
            throw failure(422, "turso_invalid_input", "sizeLimit must match <number>(kb|mb|gb), e.g. 500mb.");
          }
          sizeLimit = args.sizeLimit.trim();
        }
        const isSchema = optionalBoolean(args.isSchema, "isSchema");

        const body: Record<string, unknown> = { name: dbName, group };
        if (sizeLimit !== undefined) body.size_limit = sizeLimit;
        if (isSchema !== undefined) body.is_schema = isSchema;

        const res = await transport.send({
          path: `/organizations/${orgSlug}/databases`,
          method: "POST",
          jsonBody: body,
        });
        const created = record(record(res.body).database);
        if (typeof created.Name !== "string" && typeof created.DbId !== "string") {
          throw failure(
            502,
            "turso_outcome_unknown",
            "Turso returned an incomplete create_database response without database.Name or DbId. Call turso_list_databases before retrying.",
          );
        }
        result = summarizeDatabase(created);
        break;
      }

      case "turso_delete_database": {
        const args = assertPlainObject(parameters, ["orgSlug", "databaseName"]);
        const orgSlug = requireSlug(args.orgSlug, "orgSlug");
        const databaseName = requireSlug(args.databaseName, "databaseName");
        await transport.send({
          path: `/organizations/${orgSlug}/databases/${databaseName}`,
          method: "DELETE",
        });
        result = { deleted: true, orgSlug, databaseName };
        break;
      }

      default:
        throw failure(404, "turso_unknown_tool", `Unknown Turso tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
