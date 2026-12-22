import { createGovernedRestTransport } from "../rest-transport.js";
import { HttpError } from "../../../errors.js";
import {
  SALESFLARE_DEFAULT_URL,
  SALESFLARE_METHOD,
  SALESFLARE_TOOLS,
  isCurrentSalesflareCatalogEntry,
  salesflareOperationByName,
  salesflareRisk,
} from "./catalog.js";

export {
  SALESFLARE_DEFAULT_URL,
  SALESFLARE_METHOD,
  SALESFLARE_TOOLS,
  isCurrentSalesflareCatalogEntry,
  salesflareRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const WRITE_DISPATCH_TOKEN_HEADER = "x-paperclip-salesflare-write-token";

function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, details);
}

export function isSalesflareConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config ?? {};
  if (config.sourceTemplateKey !== "salesflare") return false;
  if (config.connectionMethodKey !== SALESFLARE_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.trim() : "";
  return url === SALESFLARE_DEFAULT_URL || url === `${SALESFLARE_DEFAULT_URL}/`;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requirePositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function optStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function optBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function summarizeAccount(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = requirePositiveInt(obj?.id);
  if (!obj || id === null) {
    throw httpError(502, "Salesflare returned an account entry without a valid numeric ID.", {
      code: "salesflare_invalid_response",
    });
  }
  const owner = asPlainObject(obj.owner);
  return {
    id,
    name: optStr(obj.name),
    domain: optStr(obj.domain),
    website: optStr(obj.website),
    description: optStr(obj.description),
    size: optNum(obj.size),
    hotness: optNum(obj.hotness),
    ownerId: requirePositiveInt(owner?.id),
    ownerName: optStr(owner?.name),
    createdAt: optStr(obj.creation_date),
    updatedAt: optStr(obj.modification_date),
  };
}

function summarizeContact(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = requirePositiveInt(obj?.id);
  if (!obj || id === null) {
    throw httpError(502, "Salesflare returned a contact entry without a valid numeric ID.", {
      code: "salesflare_invalid_response",
    });
  }
  const account = asPlainObject(obj.account);
  return {
    id,
    name: optStr(obj.name),
    firstName: optStr(obj.firstname),
    lastName: optStr(obj.lastname),
    email: optStr(obj.email),
    domain: optStr(obj.domain),
    accountId: requirePositiveInt(account?.id),
    accountName: optStr(account?.name),
    archived: optBool(obj.archived),
    createdAt: optStr(obj.creation_date),
    updatedAt: optStr(obj.modification_date),
  };
}

function summarizeOpportunity(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = requirePositiveInt(obj?.id);
  if (!obj || id === null) {
    throw httpError(502, "Salesflare returned an opportunity entry without a valid numeric ID.", {
      code: "salesflare_invalid_response",
    });
  }
  const account = asPlainObject(obj.account);
  const stage = asPlainObject(obj.stage);
  const currency = asPlainObject(obj.currency);
  return {
    id,
    name: optStr(obj.name),
    value: optNum(obj.value),
    currency: optStr(currency?.iso),
    accountId: requirePositiveInt(account?.id),
    accountName: optStr(account?.name),
    stageId: requirePositiveInt(stage?.id),
    stageName: optStr(stage?.name),
    probability: optNum(stage?.probability),
    closeDate: optStr(obj.close_date),
    closed: optBool(obj.closed),
    createdAt: optStr(obj.creation_date),
    updatedAt: optStr(obj.modification_date),
  };
}

function summarizeTask(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = requirePositiveInt(obj?.id);
  if (!obj || id === null) {
    throw httpError(502, "Salesflare returned a task entry without a valid numeric ID.", {
      code: "salesflare_invalid_response",
    });
  }
  const account = asPlainObject(obj.account);
  return {
    id,
    type: optStr(obj.type),
    description: optStr(obj.description),
    accountId: requirePositiveInt(account?.id),
    accountName: optStr(account?.name),
    reminderDate: optStr(obj.reminder_date),
    completed: optBool(obj.completed),
    completedDate: optStr(obj.completed_date),
    createdAt: optStr(obj.creation_date),
  };
}

function summarizePipeline(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = requirePositiveInt(obj?.id);
  if (!obj || id === null) {
    throw httpError(502, "Salesflare returned a pipeline entry without a valid numeric ID.", {
      code: "salesflare_invalid_response",
    });
  }
  const currency = asPlainObject(obj.currency);
  const stagesRaw = Array.isArray(obj.stages) ? obj.stages : [];
  const stages = stagesRaw
    .map((s) => asPlainObject(s))
    .filter((s): s is Record<string, unknown> => Boolean(s && requirePositiveInt(s.id) !== null))
    .map((s) => ({
      id: Number(s.id),
      name: optStr(s.name),
      order: optNum(s.order),
      probability: optNum(s.probability),
    }));
  return {
    id,
    name: optStr(obj.name),
    currency: optStr(currency?.iso),
    archived: optBool(obj.archived),
    stages,
  };
}

export function salesflareClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  let tokenCounter = 0;
  const dispatchedWrites = new Set<string>();

  const wireRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const cleanedHeaders = new Headers(init.headers);
    const writeToken = cleanedHeaders.get(WRITE_DISPATCH_TOKEN_HEADER);
    if (writeToken) {
      cleanedHeaders.delete(WRITE_DISPATCH_TOKEN_HEADER);
      dispatchedWrites.add(writeToken);
    }
    return request(url, { ...init, headers: cleanedHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: SALESFLARE_DEFAULT_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "salesflare_missing_credentials",
        message: "Missing Salesflare API key.",
      },
      invalidEndpoint: {
        code: "salesflare_invalid_endpoint",
        message: "Salesflare request URL escapes the configured API base URL.",
      },
      deadlineExceeded: {
        code: "salesflare_deadline_exceeded",
        message: "Salesflare request exceeded the configured deadline.",
      },
      inputLimit: {
        code: "salesflare_input_too_large",
        message: "Salesflare request payload exceeds the size limit.",
      },
      outputLimit: {
        code: "salesflare_response_too_large",
        message: "Salesflare response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "salesflare_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Salesflare write request failed before a response was received; outcome is unknown."
            : "Salesflare read request failed before a response was received.",
        serverErrorMessage: "Salesflare returned a server error.",
        interruptedMessage: "Salesflare response stream was interrupted.",
        unparseableWriteMessage: "Salesflare write response could not be parsed.",
      },
      invalidResponse: {
        code: "salesflare_invalid_response",
        message: "Salesflare returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "Salesflare authentication or authorization failed.", {
            code: "salesflare_auth_failed",
          });
        }
        if (status === 404) {
          return new HttpError(404, "Salesflare resource not found.", { code: "salesflare_not_found" });
        }
        if (status === 429) {
          return new HttpError(429, "Salesflare rate limit exceeded.", { code: "salesflare_rate_limited" });
        }
        return new HttpError(status >= 500 ? 502 : status, `Salesflare request failed with HTTP ${status}.`, {
          code: "salesflare_upstream_error",
          upstreamStatus: status,
        });
      },
    },
  });

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<unknown> {
    const token = `sf_w_${++tokenCounter}`;
    try {
      const response = await transport.send({
        path,
        method: "POST",
        jsonBody,
        headers: { [WRITE_DISPATCH_TOKEN_HEADER]: token },
      });
      return response.body;
    } catch (err) {
      if (
        dispatchedWrites.has(token) &&
        err instanceof HttpError &&
        err.status === 504 &&
        (err.details as { code?: string } | undefined)?.code === "salesflare_deadline_exceeded"
      ) {
        throw httpError(
          504,
          "Salesflare write request timed out after dispatch; outcome is unknown.",
          { code: "salesflare_outcome_unknown" },
        );
      }
      throw err;
    } finally {
      dispatchedWrites.delete(token);
    }
  }

  return {
    async probe() {
      const res = await transport.send({ path: "/me", method: "GET" });
      const obj = asPlainObject(res.body);
      const userId = requirePositiveInt(obj?.id);
      const team = asPlainObject(obj?.team);
      const teamId = requirePositiveInt(team?.id);
      if (!obj || userId === null || teamId === null) {
        throw httpError(502, "Salesflare /me probe returned an incomplete user response.", {
          code: "salesflare_invalid_response",
        });
      }
      return transport.sanitize({
        ok: true,
        userId,
        teamId,
        teamName: optStr(team?.name),
      });
    },

    async invoke(name: string, parameters: unknown) {
      const operation = salesflareOperationByName.get(name);
      if (!operation) {
        throw httpError(404, `Unknown Salesflare tool: ${name}`, { code: "tool_not_found" });
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw httpError(422, parsed.error.issues.map((issue) => issue.message).join("; "), {
          code: "salesflare_invalid_arguments",
        });
      }

      if (name === "salesflare_list_accounts") {
        const input = parsed.data as { search?: string; offset?: number; limit?: number };
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 20;
        const res = await transport.send({
          path: "/accounts",
          method: "GET",
          query: {
            search: input.search,
            offset,
            limit,
          },
        });
        if (!Array.isArray(res.body)) {
          throw httpError(502, "Salesflare /accounts returned a non-array response.", {
            code: "salesflare_invalid_response",
          });
        }
        const accounts = res.body.map(summarizeAccount);
        const hasMore = accounts.length >= limit;
        return transport.sanitize({
          offset,
          limit,
          count: accounts.length,
          hasMore,
          nextOffset: hasMore ? offset + accounts.length : null,
          accounts,
        });
      }

      if (name === "salesflare_get_account") {
        const input = parsed.data as { accountId: number };
        const res = await transport.send({ path: `/accounts/${input.accountId}`, method: "GET" });
        return transport.sanitize(summarizeAccount(res.body));
      }

      if (name === "salesflare_list_contacts") {
        const input = parsed.data as { search?: string; accountId?: number; offset?: number; limit?: number };
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 20;
        const res = await transport.send({
          path: "/contacts",
          method: "GET",
          query: {
            search: input.search,
            account: input.accountId,
            offset,
            limit,
          },
        });
        if (!Array.isArray(res.body)) {
          throw httpError(502, "Salesflare /contacts returned a non-array response.", {
            code: "salesflare_invalid_response",
          });
        }
        const contacts = res.body.map(summarizeContact);
        const hasMore = contacts.length >= limit;
        return transport.sanitize({
          offset,
          limit,
          count: contacts.length,
          hasMore,
          nextOffset: hasMore ? offset + contacts.length : null,
          contacts,
        });
      }

      if (name === "salesflare_list_opportunities") {
        const input = parsed.data as { search?: string; accountId?: number; pipelineId?: number; offset?: number; limit?: number };
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 20;
        const res = await transport.send({
          path: "/opportunities",
          method: "GET",
          query: {
            search: input.search,
            account: input.accountId,
            pipeline: input.pipelineId,
            offset,
            limit,
          },
        });
        if (!Array.isArray(res.body)) {
          throw httpError(502, "Salesflare /opportunities returned a non-array response.", {
            code: "salesflare_invalid_response",
          });
        }
        const opportunities = res.body.map(summarizeOpportunity);
        const hasMore = opportunities.length >= limit;
        return transport.sanitize({
          offset,
          limit,
          count: opportunities.length,
          hasMore,
          nextOffset: hasMore ? offset + opportunities.length : null,
          opportunities,
        });
      }

      if (name === "salesflare_list_tasks") {
        const input = parsed.data as { accountId?: number; completed?: boolean; offset?: number; limit?: number };
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 20;
        const res = await transport.send({
          path: "/tasks",
          method: "GET",
          query: {
            account: input.accountId,
            completed: input.completed,
            offset,
            limit,
          },
        });
        if (!Array.isArray(res.body)) {
          throw httpError(502, "Salesflare /tasks returned a non-array response.", {
            code: "salesflare_invalid_response",
          });
        }
        const tasks = res.body.map(summarizeTask);
        const hasMore = tasks.length >= limit;
        return transport.sanitize({
          offset,
          limit,
          count: tasks.length,
          hasMore,
          nextOffset: hasMore ? offset + tasks.length : null,
          tasks,
        });
      }

      if (name === "salesflare_list_pipelines") {
        const res = await transport.send({ path: "/pipelines", method: "GET" });
        if (!Array.isArray(res.body)) {
          throw httpError(502, "Salesflare /pipelines returned a non-array response.", {
            code: "salesflare_invalid_response",
          });
        }
        return transport.sanitize({
          count: res.body.length,
          pipelines: res.body.map(summarizePipeline),
        });
      }

      if (name === "salesflare_create_account") {
        const input = parsed.data as {
          name: string;
          domain?: string;
          website?: string;
          description?: string;
          size?: number;
        };
        const raw = await sendWrite("/accounts", {
          name: input.name,
          ...(input.domain ? { domain: input.domain } : {}),
          ...(input.website ? { website: input.website } : {}),
          ...(input.description ? { description: input.description } : {}),
          ...(input.size !== undefined ? { size: input.size } : {}),
        });
        const obj = asPlainObject(raw);
        const id = requirePositiveInt(obj?.id);
        if (!obj || id === null) {
          throw httpError(502, "Salesflare create_account returned an unexpected response shape; outcome is unknown.", {
            code: "salesflare_outcome_unknown",
          });
        }
        return transport.sanitize({
          id,
          name: optStr(obj.name) ?? input.name,
          domain: optStr(obj.domain) ?? input.domain ?? null,
          website: optStr(obj.website) ?? input.website ?? null,
        });
      }

      if (name === "salesflare_create_task") {
        const input = parsed.data as { description: string; accountId?: number; reminderDate?: string };
        const raw = await sendWrite("/tasks", {
          description: input.description,
          ...(input.accountId !== undefined ? { account: input.accountId } : {}),
          ...(input.reminderDate ? { reminder_date: input.reminderDate } : {}),
        });
        const obj = asPlainObject(raw);
        const id = requirePositiveInt(obj?.id);
        if (!obj || id === null) {
          throw httpError(502, "Salesflare create_task returned an unexpected response shape; outcome is unknown.", {
            code: "salesflare_outcome_unknown",
          });
        }
        return transport.sanitize({
          id,
          description: optStr(obj.description) ?? input.description,
          accountId: requirePositiveInt(asPlainObject(obj.account)?.id) ?? input.accountId ?? null,
          reminderDate: optStr(obj.reminder_date) ?? input.reminderDate ?? null,
        });
      }

      throw httpError(404, `Unknown Salesflare tool: ${name}`, { code: "tool_not_found" });
    },
  };
}
