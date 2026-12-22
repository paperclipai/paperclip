import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  EMAILOCTOPUS_API_URL,
  EMAILOCTOPUS_METHOD,
  EMAILOCTOPUS_TOOLS,
  emailoctopusOperations,
  emailoctopusRisk,
  isCurrentEmailoctopusCatalogEntry,
} from "./catalog.js";

export {
  EMAILOCTOPUS_API_URL,
  EMAILOCTOPUS_METHOD,
  EMAILOCTOPUS_TOOLS,
  emailoctopusRisk,
  isCurrentEmailoctopusCatalogEntry,
};

export type EmailoctopusRequest = GovernedRestRequest;

const EMAILOCTOPUS_BY_NAME = new Map(emailoctopusOperations.map((op) => [op.name, op]));

export function isEmailoctopusConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  const cfg = connection.config ?? {};
  return (
    connection.transport === "rest_api" &&
    cfg.sourceTemplateKey === "emailoctopus" &&
    cfg.connectionMethodKey === EMAILOCTOPUS_METHOD &&
    (cfg.url === undefined || cfg.url === EMAILOCTOPUS_API_URL || cfg.url === `${EMAILOCTOPUS_API_URL}/`)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function emailoctopusHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "EmailOctopus rejected the API key. Reconnect EmailOctopus with a valid key.", {
      code: "emailoctopus_unauthorized",
    });
  }
  if (status === 403) {
    return new HttpError(403, "EmailOctopus denied access to this resource.", { code: "emailoctopus_forbidden" });
  }
  if (status === 404) {
    return new HttpError(404, "EmailOctopus resource not found.", { code: "emailoctopus_not_found" });
  }
  if (status === 429) {
    return new HttpError(429, "EmailOctopus rate limit exceeded; retry shortly.", {
      code: "emailoctopus_rate_limited",
    });
  }
  return new HttpError(502, `EmailOctopus API request failed with HTTP ${status}.`, {
    code: "emailoctopus_upstream_error",
  });
}

export function emailoctopusClient(
  headers: Record<string, string>,
  request: EmailoctopusRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1] ?? "";
  const token = rawAuth.replace(/^Bearer\s+/i, "").trim();
  const normalizedHeaders: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const transport = createGovernedRestTransport({
    headers: normalizedHeaders,
    request,
    baseUrl: EMAILOCTOPUS_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "emailoctopus_unauthorized",
        message: "Missing EmailOctopus API key. Reconnect EmailOctopus with a valid key.",
      },
      invalidEndpoint: {
        code: "emailoctopus_invalid_endpoint",
        message: "EmailOctopus request URL must stay on https://api.emailoctopus.com.",
      },
      deadlineExceeded: {
        code: "emailoctopus_deadline_exceeded",
        message: "EmailOctopus request exceeded deadline.",
      },
      inputLimit: {
        code: "emailoctopus_input_limit",
        message: "EmailOctopus request body exceeded size limit.",
      },
      outputLimit: {
        code: "emailoctopus_output_limit",
        message: "EmailOctopus response exceeded the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "emailoctopus_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "EmailOctopus write request failed in transit; inspect the list before retrying to avoid duplicates."
            : "EmailOctopus request failed in transit.",
        serverErrorMessage:
          "EmailOctopus returned a server error during a write; inspect the list before retrying to avoid duplicates.",
        interruptedMessage:
          "EmailOctopus write response was interrupted; inspect the list before retrying to avoid duplicates.",
        unparseableWriteMessage:
          "EmailOctopus returned an unparseable write response; inspect the list before retrying.",
      },
      invalidResponse: {
        code: "emailoctopus_bad_response",
        message: "EmailOctopus returned an invalid JSON response.",
      },
      httpError: emailoctopusHttpError,
    },
  });

  async function sendRead(path: string, query?: Record<string, unknown>) {
    const res = await transport.send({
      method: "GET",
      path,
      ...(query !== undefined ? { query } : {}),
    });
    return transport.sanitize(res.body);
  }

  async function sendWrite(method: "POST" | "PUT", path: string, jsonBody: Record<string, unknown>, action: string) {
    let body: unknown;
    try {
      const res = await transport.send({ method, path, jsonBody });
      body = transport.sanitize(res.body);
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw new HttpError(
          504,
          `EmailOctopus ${action} timed out; the contact may already have been created or updated. Inspect the list before retrying.`,
          { code: "emailoctopus_outcome_unknown" },
        );
      }
      throw err;
    }
    const rec = asRecord(body);
    if (!rec || typeof rec.id !== "string" || rec.id.trim().length === 0) {
      throw new HttpError(
        502,
        `EmailOctopus returned an incomplete ${action} response; inspect the list before retrying.`,
        { code: "emailoctopus_outcome_unknown" },
      );
    }
    return rec;
  }

  function expectPaged(body: unknown, label: string) {
    const rec = asRecord(body);
    if (!rec || !Array.isArray(rec.data)) {
      throw new HttpError(502, `EmailOctopus returned an unexpected ${label} payload.`, {
        code: "emailoctopus_bad_response",
      });
    }
    const paging = asRecord(rec.paging);
    const next = asRecord(paging?.next);
    const nextStartingAfter =
      typeof next?.starting_after === "string" && next.starting_after.trim().length > 0
        ? next.starting_after.trim()
        : undefined;
    return {
      items: rec.data,
      hasMore: Boolean(nextStartingAfter),
      ...(nextStartingAfter ? { nextStartingAfter } : {}),
    };
  }

  return {
    async probe() {
      const body = await sendRead("/lists", { limit: 1 });
      const paged = expectPaged(body, "lists");
      const first = asRecord(paged.items[0]);
      return {
        ok: true,
        listSampleCount: paged.items.length,
        ...(first ? { firstList: { id: first.id, name: first.name } } : {}),
      };
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = EMAILOCTOPUS_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown EmailOctopus tool: ${toolName}`, { code: "emailoctopus_unknown_tool" });
      }
      const parsed = (op.schema as z.ZodType).safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
        throw new HttpError(422, `Invalid EmailOctopus arguments (${path}${issue?.message ?? "validation failed"}).`, {
          code: "emailoctopus_invalid_arguments",
        });
      }
      const args = parsed.data;

      switch (toolName) {
        case "emailoctopus_list_lists": {
          const a = args as { limit?: number; startingAfter?: string };
          const body = await sendRead("/lists", { limit: a.limit, starting_after: a.startingAfter });
          const paged = expectPaged(body, "lists");
          return {
            count: paged.items.length,
            lists: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextStartingAfter ? { nextStartingAfter: paged.nextStartingAfter } : {}),
          };
        }
        case "emailoctopus_get_list": {
          const a = args as { listId: string };
          const body = await sendRead(`/lists/${encodeURIComponent(a.listId)}`);
          const list = asRecord(body);
          if (!list) {
            throw new HttpError(502, "EmailOctopus returned an unexpected list payload.", {
              code: "emailoctopus_bad_response",
            });
          }
          return { list };
        }
        case "emailoctopus_list_contacts": {
          const a = args as { listId: string; limit?: number; startingAfter?: string; status?: string; tag?: string };
          const body = await sendRead(`/lists/${encodeURIComponent(a.listId)}/contacts`, {
            limit: a.limit,
            starting_after: a.startingAfter,
            status: a.status,
            tag: a.tag,
          });
          const paged = expectPaged(body, "contacts");
          return {
            count: paged.items.length,
            contacts: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextStartingAfter ? { nextStartingAfter: paged.nextStartingAfter } : {}),
          };
        }
        case "emailoctopus_get_contact": {
          const a = args as { listId: string; contactId: string };
          const body = await sendRead(
            `/lists/${encodeURIComponent(a.listId)}/contacts/${encodeURIComponent(a.contactId)}`,
          );
          const contact = asRecord(body);
          if (!contact) {
            throw new HttpError(502, "EmailOctopus returned an unexpected contact payload.", {
              code: "emailoctopus_bad_response",
            });
          }
          return { contact };
        }
        case "emailoctopus_list_tags": {
          const a = args as { listId: string; limit?: number; startingAfter?: string };
          const body = await sendRead(`/lists/${encodeURIComponent(a.listId)}/tags`, {
            limit: a.limit,
            starting_after: a.startingAfter,
          });
          const paged = expectPaged(body, "tags");
          return {
            count: paged.items.length,
            tags: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextStartingAfter ? { nextStartingAfter: paged.nextStartingAfter } : {}),
          };
        }
        case "emailoctopus_list_campaigns": {
          const a = args as { limit?: number; startingAfter?: string };
          const body = await sendRead("/campaigns", { limit: a.limit, starting_after: a.startingAfter });
          const paged = expectPaged(body, "campaigns");
          return {
            count: paged.items.length,
            campaigns: paged.items,
            hasMore: paged.hasMore,
            ...(paged.nextStartingAfter ? { nextStartingAfter: paged.nextStartingAfter } : {}),
          };
        }
        case "emailoctopus_create_contact": {
          const a = args as {
            listId: string;
            emailAddress: string;
            fields?: Record<string, unknown>;
            tags?: string[];
            status?: string;
          };
          const payload: Record<string, unknown> = { email_address: a.emailAddress };
          if (a.fields !== undefined) payload.fields = a.fields;
          if (a.tags !== undefined) payload.tags = a.tags;
          if (a.status !== undefined) payload.status = a.status;
          const contact = await sendWrite(
            "POST",
            `/lists/${encodeURIComponent(a.listId)}/contacts`,
            payload,
            "create_contact",
          );
          return { contact };
        }
        case "emailoctopus_update_contact": {
          const a = args as {
            listId: string;
            contactId: string;
            emailAddress?: string;
            fields?: Record<string, unknown>;
            tags?: Record<string, boolean>;
            status?: string;
          };
          const payload: Record<string, unknown> = {};
          if (a.emailAddress !== undefined) payload.email_address = a.emailAddress;
          if (a.fields !== undefined) payload.fields = a.fields;
          if (a.tags !== undefined) payload.tags = a.tags;
          if (a.status !== undefined) payload.status = a.status;
          const contact = await sendWrite(
            "PUT",
            `/lists/${encodeURIComponent(a.listId)}/contacts/${encodeURIComponent(a.contactId)}`,
            payload,
            "update_contact",
          );
          return { contact };
        }
        default:
          throw new HttpError(404, `Unknown EmailOctopus tool: ${toolName}`, { code: "emailoctopus_unknown_tool" });
      }
    },
  };
}
