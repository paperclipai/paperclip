import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { KIT_API_URL, kitOperations } from "./catalog.js";

export {
  KIT_API_URL,
  KIT_METHOD,
  KIT_TOOLS,
  isCurrentKitCatalogEntry,
  isKitConnection,
  kitRisk,
} from "./catalog.js";

export type KitRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractKitApiKey(headers: Record<string, string>): string {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-kit-api-key")?.[1]?.trim();
  if (!raw || /[\r\n]/.test(raw)) {
    throw failure(401, "kit_credential_missing", "Reconnect Kit to restore its API v4 key.");
  }
  return raw;
}

export function kitClient(
  headers: Record<string, string>,
  request: KitRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractKitApiKey(headers);

  // Swap the transport's Authorization header to Kit's native X-Kit-Api-Key header on the wire.
  const kitRequest: KitRequest = (url, init) => {
    const wireHeaders = new Headers(init.headers);
    wireHeaders.delete("authorization");
    wireHeaders.set("X-Kit-Api-Key", apiKey);
    return request(url, { ...init, headers: wireHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: kitRequest,
    baseUrl: KIT_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "kit_credential_missing",
        message: "Reconnect Kit to restore its API v4 key.",
      },
      invalidEndpoint: { code: "kit_invalid_endpoint", message: "Unexpected Kit endpoint." },
      deadlineExceeded: { code: "kit_deadline_exceeded", message: "The Kit request timed out." },
      inputLimit: { code: "kit_input_limit", message: "The Kit request exceeds 4 MiB." },
      outputLimit: { code: "kit_output_limit", message: "Kit's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "kit_outcome_unknown",
        transportMessage: () => "Kit did not return a result. Inspect subscribers or tags before retrying.",
        serverErrorMessage: "Kit reported an error after this write. Inspect subscribers or tags before retrying.",
        interruptedMessage: "Kit's response was interrupted.",
        unparseableWriteMessage: "Kit returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "kit_invalid_response", message: "Kit returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "kit_request_failed",
          status === 401 || status === 403
            ? "Kit denied access. Check your V4 API key under Settings -> Developer and reconnect."
            : status === 404
              ? "Kit could not find the requested subscriber, tag, form, or sequence."
              : status === 429
                ? "Kit rate limited this request. Wait before retrying."
                : "Kit could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectObjectField(
    body: unknown,
    field: string,
    label: string,
    isWrite = false,
  ): Record<string, unknown> {
    const envelope = record(body);
    const val = envelope[field];
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      throw failure(
        502,
        isWrite ? "kit_outcome_unknown" : "kit_invalid_response",
        isWrite
          ? `Kit returned an incomplete ${label} write response. Inspect existing records before retrying.`
          : `Kit did not return a valid ${label} object.`,
      );
    }
    const obj = val as Record<string, unknown>;
    if (isWrite && typeof obj.id !== "number" && (typeof obj.id !== "string" || obj.id.length === 0)) {
      throw failure(
        502,
        "kit_outcome_unknown",
        `Kit returned an incomplete ${label} write response without an ID. Inspect existing records before retrying.`,
      );
    }
    return obj;
  }

  function expectArrayField(body: unknown, field: string, label: string): { items: unknown[]; pagination: unknown } {
    const envelope = record(body);
    if (!Array.isArray(envelope[field])) {
      throw failure(502, "kit_invalid_response", `Kit did not return a valid ${label} list.`);
    }
    return { items: envelope[field] as unknown[], pagination: envelope.pagination };
  }

  async function probe() {
    const res = await transport.send({ path: "/account", method: "GET" });
    const account = expectObjectField(res.body, "account", "account");
    return sanitize({
      status: "ok",
      accountId: account.id,
      name: typeof account.name === "string" ? account.name : undefined,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = kitOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "kit_tool_not_found", "Kit action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "kit_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "kit_get_account": {
        const res = await transport.send({ path: "/account", method: "GET" });
        const account = expectObjectField(res.body, "account", "account");
        return sanitize({ user: record(res.body).user, account });
      }
      case "kit_list_subscribers": {
        const res = await transport.send({
          path: "/subscribers",
          method: "GET",
          query: {
            status: args.status,
            email_address: args.emailAddress,
            per_page: args.perPage ?? 50,
            after: args.after,
            before: args.before,
          },
        });
        const { items, pagination } = expectArrayField(res.body, "subscribers", "subscribers");
        return sanitize({ subscribers: items, count: items.length, pagination });
      }
      case "kit_get_subscriber": {
        const subscriberId = args.subscriberId as string;
        const res = await transport.send({ path: `/subscribers/${subscriberId}`, method: "GET" });
        return sanitize(expectObjectField(res.body, "subscriber", "subscriber"));
      }
      case "kit_list_tags": {
        const res = await transport.send({
          path: "/tags",
          method: "GET",
          query: { per_page: args.perPage ?? 50, after: args.after, before: args.before },
        });
        const { items, pagination } = expectArrayField(res.body, "tags", "tags");
        return sanitize({ tags: items, count: items.length, pagination });
      }
      case "kit_list_forms": {
        const res = await transport.send({
          path: "/forms",
          method: "GET",
          query: {
            status: args.status,
            type: args.type,
            per_page: args.perPage ?? 50,
            after: args.after,
            before: args.before,
          },
        });
        const { items, pagination } = expectArrayField(res.body, "forms", "forms");
        return sanitize({ forms: items, count: items.length, pagination });
      }
      case "kit_list_sequences": {
        const res = await transport.send({
          path: "/sequences",
          method: "GET",
          query: { per_page: args.perPage ?? 50, after: args.after, before: args.before },
        });
        const { items, pagination } = expectArrayField(res.body, "sequences", "sequences");
        return sanitize({ sequences: items, count: items.length, pagination });
      }
      case "kit_list_broadcasts": {
        const res = await transport.send({
          path: "/broadcasts",
          method: "GET",
          query: { per_page: args.perPage ?? 50, after: args.after, before: args.before },
        });
        const { items, pagination } = expectArrayField(res.body, "broadcasts", "broadcasts");
        return sanitize({ broadcasts: items, count: items.length, pagination });
      }
      case "kit_upsert_subscriber": {
        const jsonBody: Record<string, unknown> = { email_address: args.emailAddress };
        if (args.firstName !== undefined) jsonBody.first_name = args.firstName;
        if (args.state !== undefined) jsonBody.state = args.state;
        if (args.fields !== undefined) jsonBody.fields = args.fields;
        const res = await transport.send({ path: "/subscribers", method: "POST", jsonBody });
        return sanitize(expectObjectField(res.body, "subscriber", "subscriber", true));
      }
      case "kit_create_tag": {
        const res = await transport.send({ path: "/tags", method: "POST", jsonBody: { name: args.name } });
        return sanitize(expectObjectField(res.body, "tag", "tag", true));
      }
      case "kit_tag_subscriber": {
        const tagId = args.tagId as string;
        const subscriberId = args.subscriberId as string;
        const res = await transport.send({
          path: `/tags/${tagId}/subscribers/${subscriberId}`,
          method: "POST",
          jsonBody: {},
        });
        return sanitize(expectObjectField(res.body, "subscriber", "subscriber", true));
      }
      default:
        throw failure(404, "kit_tool_not_found", "Kit action not found.");
    }
  }

  return { probe, invoke };
}
