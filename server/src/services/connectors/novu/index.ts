import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { NOVU_DEFAULT_URL, novuOperations } from "./catalog.js";
export {
  NOVU_DEFAULT_URL,
  NOVU_METHOD,
  NOVU_TOOLS,
  isCurrentNovuCatalogEntry,
  isNovuConnection,
  novuRisk,
} from "./catalog.js";

export type NovuRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WRITE_TRACK_HEADER = "x-paperclip-write-track-id";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const cleaned = v.trim().replace(/^(?:bearer|apikey)\s+/i, "").trim();
      if (cleaned) return cleaned;
    }
  }
  throw failure(401, "novu_auth_missing", "Configure a valid Novu API key before using Novu tools.");
}

function redactKeyInText(text: string, key: string): string {
  if (!key) return text;
  const encoded = encodeURIComponent(key);
  let out = text.split(key).join("[REDACTED]");
  if (encoded !== key) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function redactKeyInValue(value: unknown, key: string): unknown {
  if (typeof value === "string") return redactKeyInText(value, key);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactKeyInValue(v, key)]),
    );
  }
  return value;
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(502, "novu_invalid_response", `Novu returned a malformed ${label} payload.`);
  }
  return value as Record<string, unknown>;
}

function expectObjectList(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "novu_invalid_response", `Novu returned a non-array ${label} list.`);
  }
  return value.map((item) => expectObject(item, `${label} item`));
}

function projectSubscriber(raw: Record<string, unknown>) {
  if (typeof raw.subscriberId !== "string" || !raw.subscriberId.trim()) {
    throw failure(502, "novu_invalid_response", "Novu subscriber payload is missing subscriberId.");
  }
  return {
    subscriberId: raw.subscriberId,
    firstName: typeof raw.firstName === "string" ? raw.firstName : null,
    lastName: typeof raw.lastName === "string" ? raw.lastName : null,
    email: typeof raw.email === "string" ? raw.email : null,
    locale: typeof raw.locale === "string" ? raw.locale : null,
    timezone: typeof raw.timezone === "string" ? raw.timezone : null,
    isOnline: typeof raw.isOnline === "boolean" ? raw.isOnline : null,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

export function novuClient(
  headers: Record<string, string>,
  request: NovuRequest,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  const dispatchedWrites = new Set<string>();

  const wireRequest: NovuRequest = async (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.set("authorization", `ApiKey ${apiKey}`);
    const writeTrackId = outHeaders.get(WRITE_TRACK_HEADER);
    if (writeTrackId) {
      outHeaders.delete(WRITE_TRACK_HEADER);
      dispatchedWrites.add(writeTrackId);
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: NOVU_DEFAULT_URL,
    headers: { ...headers, Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_BYTES,
    errors: {
      credentialMissing: {
        code: "novu_auth_missing",
        message: "Configure a valid Novu API key before using Novu tools.",
      },
      invalidEndpoint: {
        code: "novu_invalid_endpoint",
        message: "Unexpected Novu endpoint.",
      },
      deadlineExceeded: {
        code: "novu_deadline_exceeded",
        message: "The Novu request timed out.",
      },
      inputLimit: {
        code: "novu_input_limit",
        message: "The Novu request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "novu_output_limit",
        message: "Novu response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "novu_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Novu did not return a result. Inspect recent notifications or subscribers before retrying to avoid duplicate writes."
            : "Novu could not be reached. Retry the read request once connectivity recovers.",
        serverErrorMessage: "Novu reported an upstream error after this write. Inspect recent notifications or subscribers before retrying.",
        interruptedMessage: "Novu response was interrupted after dispatch. Inspect recent notifications or subscribers before retrying.",
        unparseableWriteMessage: "Novu returned an unreadable response after the write was submitted. Inspect recent notifications or subscribers before retrying.",
      },
      invalidResponse: {
        code: "novu_invalid_response",
        message: "Novu returned an invalid response.",
      },
      httpError: (responseStatus) => {
        if (responseStatus === 401 || responseStatus === 403) {
          return failure(responseStatus, "novu_auth_failed", "Novu rejected the API key. Check your environment API key in Novu Dashboard.");
        }
        if (responseStatus === 404) {
          return failure(404, "novu_not_found", "Requested Novu resource was not found.");
        }
        if (responseStatus === 409) {
          return failure(409, "novu_conflict", "Novu resource already exists or conflicted with current state.");
        }
        if (responseStatus === 429) {
          return failure(429, "novu_rate_limited", "Novu rate limit exceeded. Retry later.");
        }
        const status = [400, 422].includes(responseStatus) ? 422 : 502;
        return failure(status, "novu_request_failed", `Novu request failed with HTTP ${responseStatus}.`);
      },
    },
  });

  const clean = (value: unknown) => transport.sanitize(redactKeyInValue(value, apiKey));

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<Record<string, unknown>> {
    const trackId = randomUUID();
    try {
      const res = await transport.send({
        method: "POST",
        path,
        jsonBody,
        headers: { [WRITE_TRACK_HEADER]: trackId },
      });
      return record(clean(res.body));
    } catch (err) {
      if (err instanceof HttpError) {
        const code = (err.details as { code?: string } | undefined)?.code;
        if (code === "novu_deadline_exceeded" && dispatchedWrites.has(trackId)) {
          throw failure(
            504,
            "novu_outcome_unknown",
            "Novu write timed out after dispatch. Inspect recent notifications or subscribers before retrying.",
          );
        }
      }
      throw err;
    } finally {
      dispatchedWrites.delete(trackId);
    }
  }

  const schemas = new Map(novuOperations.map((op) => [op.name, op.schema]));

  function validate<T>(name: string, parameters: unknown): T {
    const schema = schemas.get(name);
    if (!schema) throw failure(404, "novu_unknown_tool", `Unknown Novu tool: ${name}`);
    const parsed = schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "novu_invalid_arguments",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "),
      );
    }
    return parsed.data as T;
  }

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/subscribers", query: { page: 0, limit: 1 } });
      const obj = expectObject(clean(res.body), "subscribers");
      const items = expectObjectList(obj.data, "subscribers");
      return { ok: true, subscriberSampleCount: items.length };
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "novu_list_subscribers": {
          const input = validate<{ page?: number; limit?: number }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: "/subscribers",
            query: { page: input.page ?? 0, limit: input.limit ?? 20 },
          });
          const obj = expectObject(clean(res.body), "subscribers");
          const subscribers = expectObjectList(obj.data, "subscribers").map(projectSubscriber);
          return {
            page: typeof obj.page === "number" ? obj.page : (input.page ?? 0),
            hasMore: typeof obj.hasMore === "boolean" ? obj.hasMore : false,
            count: subscribers.length,
            subscribers,
          };
        }

        case "novu_get_subscriber": {
          const input = validate<{ subscriberId: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: `/subscribers/${encodeURIComponent(input.subscriberId)}`,
          });
          const obj = expectObject(clean(res.body), "subscriber");
          return projectSubscriber(expectObject(obj.data, "subscriber data"));
        }

        case "novu_list_workflows": {
          const input = validate<{ page?: number; limit?: number }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: "/workflows",
            query: { page: input.page ?? 0, limit: input.limit ?? 20 },
          });
          const obj = expectObject(clean(res.body), "workflows");
          const workflows = expectObjectList(obj.data, "workflows").map((w) => {
            const id = typeof w._id === "string" && w._id.trim()
              ? w._id
              : (typeof w.id === "string" && w.id.trim() ? w.id : null);
            if (!id) {
              throw failure(502, "novu_invalid_response", "Novu workflow item is missing id.");
            }
            return {
              id,
              name: typeof w.name === "string" ? w.name : null,
              active: typeof w.active === "boolean" ? w.active : null,
              draft: typeof w.draft === "boolean" ? w.draft : null,
              triggers: Array.isArray(w.triggers) ? w.triggers : [],
            };
          });
          return {
            page: typeof obj.page === "number" ? obj.page : (input.page ?? 0),
            totalCount: typeof obj.totalCount === "number" ? obj.totalCount : workflows.length,
            workflows,
          };
        }

        case "novu_list_topics": {
          const input = validate<{ page?: number; pageSize?: number }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: "/topics",
            query: { page: input.page ?? 0, pageSize: input.pageSize ?? 20 },
          });
          const obj = expectObject(clean(res.body), "topics");
          const topics = expectObjectList(obj.data, "topics").map((t) => {
            if (typeof t.key !== "string" || !t.key.trim()) {
              throw failure(502, "novu_invalid_response", "Novu topic item is missing key.");
            }
            return {
              key: t.key,
              name: typeof t.name === "string" ? t.name : null,
              subscribersCount: Array.isArray(t.subscribers) ? t.subscribers.length : 0,
            };
          });
          return {
            page: typeof obj.page === "number" ? obj.page : (input.page ?? 0),
            totalCount: typeof obj.totalCount === "number" ? obj.totalCount : topics.length,
            topics,
          };
        }

        case "novu_list_notifications": {
          const input = validate<{
            page?: number;
            channels?: string[];
            search?: string;
            transactionId?: string;
          }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: "/notifications",
            query: compact({
              page: input.page ?? 0,
              channels: input.channels?.length ? input.channels.join(",") : undefined,
              search: input.search,
              transactionId: input.transactionId,
            }),
          });
          const obj = expectObject(clean(res.body), "notifications");
          const notifications = expectObjectList(obj.data, "notifications").map((n) => {
            const id = typeof n._id === "string" && n._id.trim()
              ? n._id
              : (typeof n.id === "string" && n.id.trim() ? n.id : null);
            if (!id) {
              throw failure(502, "novu_invalid_response", "Novu notification item is missing _id.");
            }
            return {
              id,
              transactionId: typeof n.transactionId === "string" ? n.transactionId : null,
              channels: Array.isArray(n.channels) ? n.channels : [],
              createdAt: typeof n.createdAt === "string" ? n.createdAt : null,
            };
          });
          return {
            page: typeof obj.page === "number" ? obj.page : (input.page ?? 0),
            hasMore: typeof obj.hasMore === "boolean" ? obj.hasMore : false,
            count: notifications.length,
            notifications,
          };
        }

        case "novu_create_subscriber": {
          const input = validate<{
            subscriberId: string;
            email?: string;
            firstName?: string;
            lastName?: string;
            locale?: string;
          }>(name, parameters);
          const body = await sendWrite("/subscribers", compact({
            subscriberId: input.subscriberId,
            email: input.email,
            firstName: input.firstName,
            lastName: input.lastName,
            locale: input.locale,
          }));
          const data = record(body.data);
          if (typeof data.subscriberId !== "string" || !data.subscriberId.trim()) {
            throw failure(
              504,
              "novu_outcome_unknown",
              "Novu accepted the subscriber write but returned an unexpected payload without subscriberId. Inspect subscribers before retrying.",
            );
          }
          return projectSubscriber(data);
        }

        case "novu_trigger_event": {
          const input = validate<{
            name: string;
            to: { subscriberId: string; email?: string; firstName?: string; lastName?: string };
            payload?: Record<string, unknown>;
            transactionId?: string;
          }>(name, parameters);
          const body = await sendWrite("/events/trigger", compact({
            name: input.name,
            to: compact(input.to),
            payload: input.payload ?? {},
            transactionId: input.transactionId,
          }));
          const data = record(body.data);
          if (typeof data.acknowledged !== "boolean" || typeof data.transactionId !== "string" || !data.transactionId.trim()) {
            throw failure(
              504,
              "novu_outcome_unknown",
              "Novu accepted the trigger request but returned an unexpected payload without transactionId. Inspect notifications before retrying.",
            );
          }
          return {
            acknowledged: data.acknowledged,
            status: typeof data.status === "string" ? data.status : null,
            transactionId: data.transactionId,
          };
        }

        default:
          throw failure(404, "novu_unknown_tool", `Unknown Novu tool: ${name}`);
      }
    },
  };
}
