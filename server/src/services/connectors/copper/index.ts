import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  COPPER_BASE_URL,
  type CopperToolName,
} from "./catalog.js";

export {
  COPPER_BASE_URL,
  COPPER_METHOD,
  COPPER_TOOLS,
  copperRisk,
  isCopperConnection,
  isCurrentCopperCatalogEntry,
  type CopperToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const EMAIL_PATTERN = /^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/;
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SEARCH_BODY_HEADER = "x-paperclip-copper-search-id";

function parseCopperCredentials(rawToken: string): { email: string; apiKey: string } {
  const sep = rawToken.indexOf(":");
  if (sep <= 0 || sep === rawToken.length - 1) {
    throw new HttpError(401, "Copper credentials must be formatted as user_email:api_key.", {
      code: "copper_credential_missing",
    });
  }
  const email = rawToken.slice(0, sep).trim();
  const apiKey = rawToken.slice(sep + 1).trim();
  if (
    !email ||
    email.length > 254 ||
    !EMAIL_PATTERN.test(email) ||
    !apiKey ||
    apiKey.length > 256 ||
    /[\s\r\n]/.test(apiKey)
  ) {
    throw new HttpError(401, "Copper credentials must be formatted as user_email:api_key.", {
      code: "copper_credential_missing",
    });
  }
  return { email, apiKey };
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "copper_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "copper_invalid_arguments",
      });
    }
  }
}

function requiredPositiveInt(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HttpError(422, `${key} must be a positive integer.`, {
      code: "copper_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "copper_invalid_arguments",
    });
  }
  return value;
}

function requiredString(obj: Record<string, unknown>, key: string, maxLen: number): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new HttpError(422, `${key} must be a non-empty string.`, {
      code: "copper_invalid_arguments",
    });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new HttpError(422, `${key} must be between 1 and ${maxLen} characters.`, {
      code: "copper_invalid_arguments",
    });
  }
  return trimmed;
}

function optionalString(obj: Record<string, unknown>, key: string, minLen: number, maxLen: number): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(422, `${key} must be a string.`, {
      code: "copper_invalid_arguments",
    });
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new HttpError(422, `${key} must be between ${minLen} and ${maxLen} characters.`, {
      code: "copper_invalid_arguments",
    });
  }
  return trimmed;
}

function optionalEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: ReadonlyArray<T>,
): T | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new HttpError(422, `${key} must be one of: ${allowed.join(", ")}.`, {
      code: "copper_invalid_arguments",
    });
  }
  return value as T;
}

function optionalEmailDomain(obj: Record<string, unknown>): string | undefined {
  const raw = optionalString(obj, "email_domain", 3, 253);
  if (raw === undefined) return undefined;
  const normalized = raw.toLowerCase();
  if (!DOMAIN_PATTERN.test(normalized)) {
    throw new HttpError(422, "email_domain must be a valid domain name.", {
      code: "copper_invalid_arguments",
    });
  }
  return normalized;
}

function optionalStringArray(
  obj: Record<string, unknown>,
  key: string,
  maxItems: number,
  maxLen: number,
): string[] | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new HttpError(422, `${key} must be an array of at most ${maxItems} strings.`, {
      code: "copper_invalid_arguments",
    });
  }
  return value.map((item, idx) => {
    if (typeof item !== "string" || !item.trim() || item.trim().length > maxLen) {
      throw new HttpError(422, `${key}[${idx}] must be a non-empty string up to ${maxLen} characters.`, {
        code: "copper_invalid_arguments",
      });
    }
    return item.trim();
  });
}

function optionalTaskStatuses(obj: Record<string, unknown>): Array<"Open" | "Completed"> | undefined {
  const value = obj.statuses;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) {
    throw new HttpError(422, "statuses must be an array of 1 or 2 values (Open, Completed).", {
      code: "copper_invalid_arguments",
    });
  }
  const result: Array<"Open" | "Completed"> = [];
  for (const item of value) {
    if (item !== "Open" && item !== "Completed") {
      throw new HttpError(422, "statuses entries must be Open or Completed.", {
        code: "copper_invalid_arguments",
      });
    }
    result.push(item);
  }
  return result;
}

function optionalRelatedResource(
  obj: Record<string, unknown>,
): { id: number; type: "person" | "company" | "opportunity" | "lead" | "project" } | undefined {
  const raw = obj.related_resource;
  if (raw === undefined) return undefined;
  const rel = asObject(raw);
  assertAllowedKeys(rel, ["id", "type"]);
  const id = requiredPositiveInt(rel, "id");
  const type = optionalEnum(rel, "type", ["person", "company", "opportunity", "lead", "project"]);
  if (!type) {
    throw new HttpError(422, "related_resource.type is required.", {
      code: "copper_invalid_arguments",
    });
  }
  return { id, type };
}

function copperHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Copper rejected the user email or API key.", {
      code: "copper_auth_failed",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Copper denied access to this resource.", {
      code: "copper_forbidden",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Copper resource was not found.", {
      code: "copper_not_found",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Copper rejected the request parameters.", {
      code: "copper_invalid_request",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Copper API rate limit was exceeded.", {
      code: "copper_rate_limited",
    });
  }
  return new HttpError(502, `Copper returned HTTP ${status}.`, {
    code: "copper_upstream_error",
  });
}

function redactSecrets(value: unknown, secrets: ReadonlyArray<string>): unknown {
  const tokens: string[] = [];
  for (const secret of secrets) {
    if (!secret) continue;
    tokens.push(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) tokens.push(encoded);
  }
  if (tokens.length === 0) return value;

  const scrub = (text: string): string => {
    let out = text;
    for (const token of tokens) {
      if (out.includes(token)) {
        out = out.split(token).join("[REDACTED]");
      }
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return scrub(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        Object.defineProperty(out, scrub(k), {
          value: walk(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return node;
  };

  return walk(value);
}

function parseEntityRecord(body: unknown, label: string, writeOutcomeUnknown = false): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      502,
      writeOutcomeUnknown
        ? `Copper returned an unexpected ${label} response; verify whether the write succeeded before retrying.`
        : `Copper returned an invalid ${label} response.`,
      { code: writeOutcomeUnknown ? "copper_outcome_unknown" : "copper_invalid_response" },
    );
  }
  const record = body as Record<string, unknown>;
  if (typeof record.id !== "number" || !Number.isInteger(record.id) || record.id < 1 || typeof record.name !== "string") {
    throw new HttpError(
      502,
      writeOutcomeUnknown
        ? `Copper returned a malformed ${label} response; verify whether the write succeeded before retrying.`
        : `Copper returned a malformed ${label} payload.`,
      { code: writeOutcomeUnknown ? "copper_outcome_unknown" : "copper_invalid_response" },
    );
  }
  return record;
}

function parseSearchArray(body: unknown, label: string): Record<string, unknown>[] {
  if (
    !Array.isArray(body) ||
    body.some(item => !item || typeof item !== "object" || Array.isArray(item))
  ) {
    throw new HttpError(502, `Copper returned an invalid ${label} search response.`, {
      code: "copper_invalid_response",
    });
  }
  return body as Record<string, unknown>[];
}

function parseTotalHeader(headers: Headers): number | null {
  const raw = headers.get("x-pw-total");
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function copperClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: rawToken } = extractBearerAuthorization(headers, {
    code: "copper_credential_missing",
    message: "Copper credentials must be formatted as user_email:api_key.",
  });
  const { email, apiKey } = parseCopperCredentials(rawToken);
  const secrets = [rawToken, apiKey];
  const pendingSearchBodies = new Map<string, string>();

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    reqHeaders.set("X-PW-AccessToken", apiKey);
    reqHeaders.set("X-PW-Application", "developer_api");
    reqHeaders.set("X-PW-UserEmail", email);

    const searchId = reqHeaders.get(SEARCH_BODY_HEADER);
    if (searchId) {
      reqHeaders.delete(SEARCH_BODY_HEADER);
      const searchBody = pendingSearchBodies.get(searchId);
      pendingSearchBodies.delete(searchId);
      reqHeaders.set("Content-Type", "application/json");
      return request(url, { ...init, method: "POST", headers: reqHeaders, body: searchBody ?? "{}" });
    }

    return request(url, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: COPPER_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "copper_credential_missing",
        message: "Copper credentials must be formatted as user_email:api_key.",
      },
      invalidEndpoint: {
        code: "copper_invalid_endpoint",
        message: "Copper request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "copper_deadline_exceeded",
        message: "Copper request exceeded its deadline.",
      },
      inputLimit: {
        code: "copper_input_limit",
        message: "Copper request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "copper_output_limit",
        message: "Copper response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "copper_outcome_unknown",
        transportMessage: isWrite =>
          isWrite
            ? "Copper write failed with an unknown transport outcome; verify before retrying."
            : "Copper read request failed due to a network or transport error.",
        serverErrorMessage: "Copper returned a server error during write; verify before retrying.",
        interruptedMessage: "Copper response stream was interrupted.",
        unparseableWriteMessage: "Copper returned an unparseable write response; verify before retrying.",
      },
      invalidResponse: {
        code: "copper_invalid_response",
        message: "Copper returned invalid JSON.",
      },
      httpError: copperHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactSecrets(value, secrets)) as T;
  }

  async function sendReadSearch(
    path: string,
    payload: Record<string, unknown>,
    label: string,
    pageNumber: number,
    pageSize: number,
  ) {
    const searchId = randomUUID();
    pendingSearchBodies.set(searchId, JSON.stringify(payload));
    try {
      const { body, headers: responseHeaders } = await transport.send({
        path,
        method: "GET",
        headers: { [SEARCH_BODY_HEADER]: searchId },
      });
      const items = parseSearchArray(body, label);
      const totalCount = parseTotalHeader(responseHeaders);
      const hasMore =
        totalCount === null ? null : (pageNumber - 1) * pageSize + items.length < totalCount;
      return {
        count: items.length,
        totalCount,
        pageNumber,
        pageSize,
        hasMore,
        items,
      };
    } finally {
      pendingSearchBodies.delete(searchId);
    }
  }

  async function probe() {
    const { body } = await transport.send({ path: "/account", method: "GET" });
    const account = parseEntityRecord(body, "account");
    return sanitize({
      connected: true,
      accountId: account.id,
      accountName: account.name,
      primaryTimezone: typeof account.primary_timezone === "string" ? account.primary_timezone : null,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as CopperToolName) {
      case "copper_get_account": {
        assertAllowedKeys(args, []);
        const { body } = await transport.send({ path: "/account", method: "GET" });
        return sanitize(parseEntityRecord(body, "account"));
      }

      case "copper_search_companies": {
        assertAllowedKeys(args, ["name", "page_number", "page_size", "sort_by", "sort_direction"]);
        const pageNumber = optionalInt(args, "page_number", 1, 1000) ?? 1;
        const pageSize = optionalInt(args, "page_size", 1, 200) ?? 20;
        const payload: Record<string, unknown> = { page_number: pageNumber, page_size: pageSize };
        const nameFilter = optionalString(args, "name", 1, 255);
        if (nameFilter !== undefined) payload.name = nameFilter;
        const sortBy = optionalEnum(args, "sort_by", ["name", "date_modified", "date_created"]);
        if (sortBy !== undefined) payload.sort_by = sortBy;
        const sortDirection = optionalEnum(args, "sort_direction", ["asc", "desc"]);
        if (sortDirection !== undefined) payload.sort_direction = sortDirection;
        const page = await sendReadSearch("/companies/search", payload, "companies", pageNumber, pageSize);
        return sanitize({
          count: page.count,
          totalCount: page.totalCount,
          pageNumber: page.pageNumber,
          pageSize: page.pageSize,
          hasMore: page.hasMore,
          companies: page.items,
        });
      }

      case "copper_get_company": {
        assertAllowedKeys(args, ["company_id"]);
        const id = requiredPositiveInt(args, "company_id");
        const { body } = await transport.send({ path: `/companies/${id}`, method: "GET" });
        return sanitize(parseEntityRecord(body, "company"));
      }

      case "copper_search_people": {
        assertAllowedKeys(args, ["name", "emails", "company_id", "page_number", "page_size", "sort_by", "sort_direction"]);
        const pageNumber = optionalInt(args, "page_number", 1, 1000) ?? 1;
        const pageSize = optionalInt(args, "page_size", 1, 200) ?? 20;
        const payload: Record<string, unknown> = { page_number: pageNumber, page_size: pageSize };
        const nameFilter = optionalString(args, "name", 1, 255);
        if (nameFilter !== undefined) payload.name = nameFilter;
        const emails = optionalString(args, "emails", 3, 254);
        if (emails !== undefined) payload.emails = emails;
        const companyId = optionalInt(args, "company_id", 1, Number.MAX_SAFE_INTEGER);
        if (companyId !== undefined) payload.company_id = companyId;
        const sortBy = optionalEnum(args, "sort_by", ["name", "date_modified", "date_created"]);
        if (sortBy !== undefined) payload.sort_by = sortBy;
        const sortDirection = optionalEnum(args, "sort_direction", ["asc", "desc"]);
        if (sortDirection !== undefined) payload.sort_direction = sortDirection;
        const page = await sendReadSearch("/people/search", payload, "people", pageNumber, pageSize);
        return sanitize({
          count: page.count,
          totalCount: page.totalCount,
          pageNumber: page.pageNumber,
          pageSize: page.pageSize,
          hasMore: page.hasMore,
          people: page.items,
        });
      }

      case "copper_get_person": {
        assertAllowedKeys(args, ["person_id"]);
        const id = requiredPositiveInt(args, "person_id");
        const { body } = await transport.send({ path: `/people/${id}`, method: "GET" });
        return sanitize(parseEntityRecord(body, "person"));
      }

      case "copper_search_opportunities": {
        assertAllowedKeys(args, ["name", "status", "company_id", "page_number", "page_size", "sort_by", "sort_direction"]);
        const pageNumber = optionalInt(args, "page_number", 1, 1000) ?? 1;
        const pageSize = optionalInt(args, "page_size", 1, 200) ?? 20;
        const payload: Record<string, unknown> = { page_number: pageNumber, page_size: pageSize };
        const nameFilter = optionalString(args, "name", 1, 255);
        if (nameFilter !== undefined) payload.name = nameFilter;
        const status = optionalEnum(args, "status", ["Open", "Won", "Lost", "Abandoned"]);
        if (status !== undefined) payload.status = status;
        const companyId = optionalInt(args, "company_id", 1, Number.MAX_SAFE_INTEGER);
        if (companyId !== undefined) payload.company_id = companyId;
        const sortBy = optionalEnum(args, "sort_by", ["name", "monetary_value", "date_modified", "date_created"]);
        if (sortBy !== undefined) payload.sort_by = sortBy;
        const sortDirection = optionalEnum(args, "sort_direction", ["asc", "desc"]);
        if (sortDirection !== undefined) payload.sort_direction = sortDirection;
        const page = await sendReadSearch("/opportunities/search", payload, "opportunities", pageNumber, pageSize);
        return sanitize({
          count: page.count,
          totalCount: page.totalCount,
          pageNumber: page.pageNumber,
          pageSize: page.pageSize,
          hasMore: page.hasMore,
          opportunities: page.items,
        });
      }

      case "copper_search_tasks": {
        assertAllowedKeys(args, ["name", "statuses", "page_number", "page_size", "sort_by", "sort_direction"]);
        const pageNumber = optionalInt(args, "page_number", 1, 1000) ?? 1;
        const pageSize = optionalInt(args, "page_size", 1, 200) ?? 20;
        const payload: Record<string, unknown> = { page_number: pageNumber, page_size: pageSize };
        const nameFilter = optionalString(args, "name", 1, 255);
        if (nameFilter !== undefined) payload.name = nameFilter;
        const statuses = optionalTaskStatuses(args);
        if (statuses !== undefined) payload.statuses = statuses;
        const sortBy = optionalEnum(args, "sort_by", ["name", "due_date", "date_modified", "date_created"]);
        if (sortBy !== undefined) payload.sort_by = sortBy;
        const sortDirection = optionalEnum(args, "sort_direction", ["asc", "desc"]);
        if (sortDirection !== undefined) payload.sort_direction = sortDirection;
        const page = await sendReadSearch("/tasks/search", payload, "tasks", pageNumber, pageSize);
        return sanitize({
          count: page.count,
          totalCount: page.totalCount,
          pageNumber: page.pageNumber,
          pageSize: page.pageSize,
          hasMore: page.hasMore,
          tasks: page.items,
        });
      }

      case "copper_create_task": {
        assertAllowedKeys(args, ["name", "details", "due_date", "priority", "status", "related_resource"]);
        const payload: Record<string, unknown> = {
          name: requiredString(args, "name", 255),
        };
        const details = optionalString(args, "details", 0, 4000);
        if (details !== undefined) payload.details = details;
        const dueDate = optionalInt(args, "due_date", 1, Number.MAX_SAFE_INTEGER);
        if (dueDate !== undefined) payload.due_date = dueDate;
        const priority = optionalEnum(args, "priority", ["None", "Low", "Medium", "High"]);
        if (priority !== undefined) payload.priority = priority;
        const status = optionalEnum(args, "status", ["Open", "Completed"]);
        if (status !== undefined) payload.status = status;
        const relatedResource = optionalRelatedResource(args);
        if (relatedResource !== undefined) payload.related_resource = relatedResource;

        const { body } = await transport.send({
          path: "/tasks",
          method: "POST",
          jsonBody: payload,
        });
        return sanitize(parseEntityRecord(body, "task", true));
      }

      case "copper_create_company": {
        assertAllowedKeys(args, ["name", "email_domain", "details", "tags"]);
        const payload: Record<string, unknown> = {
          name: requiredString(args, "name", 255),
        };
        const emailDomain = optionalEmailDomain(args);
        if (emailDomain !== undefined) payload.email_domain = emailDomain;
        const details = optionalString(args, "details", 0, 4000);
        if (details !== undefined) payload.details = details;
        const tags = optionalStringArray(args, "tags", 20, 64);
        if (tags !== undefined) payload.tags = tags;

        const { body } = await transport.send({
          path: "/companies",
          method: "POST",
          jsonBody: payload,
        });
        return sanitize(parseEntityRecord(body, "company", true));
      }

      default:
        throw new HttpError(404, `Unknown Copper tool: ${name}`, {
          code: "copper_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
