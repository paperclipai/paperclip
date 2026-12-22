import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, redactorFor, type GovernedRestRequest } from "../rest-transport.js";
import { ONESIGNAL_API_URL, onesignalAppIdSchema, onesignalOperations } from "./catalog.js";
export {
  ONESIGNAL_API_URL,
  ONESIGNAL_METHOD,
  ONESIGNAL_TOOLS,
  onesignalRisk,
  isCurrentOneSignalCatalogEntry,
  isOneSignalConnection,
} from "./catalog.js";

export type OneSignalRequest = GovernedRestRequest;
const MAX_BYTES = 4 * 1024 * 1024;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const optionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const optionalBoolean = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

function expectObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "onesignal_invalid_response", "OneSignal returned an invalid response.");
  }
  return value;
}

function collection(value: Record<string, unknown>, key: string): unknown[] {
  if (!Array.isArray(value[key])) {
    throw failure(502, "onesignal_invalid_response", "OneSignal returned an invalid response.");
  }
  return value[key];
}

function summarizeApp(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    players: optionalNumber(item.players),
    messageablePlayers: optionalNumber(item.messageable_players),
    siteName: optionalString(item.site_name),
    chromeWebOrigin: optionalString(item.chrome_web_origin),
    safariSiteOrigin: optionalString(item.safari_site_origin),
    createdAt: optionalString(item.created_at),
    updatedAt: optionalString(item.updated_at),
  };
}

function summarizeNotification(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    headings: isPlainObject(item.headings) ? item.headings : null,
    contents: isPlainObject(item.contents) ? item.contents : null,
    successful: optionalNumber(item.successful),
    failed: optionalNumber(item.failed),
    errored: optionalNumber(item.errored),
    converted: optionalNumber(item.converted),
    remaining: optionalNumber(item.remaining),
    queuedAt: optionalNumber(item.queued_at),
    sendAfter: optionalNumber(item.send_after),
    completedAt: optionalNumber(item.completed_at),
    canceled: optionalBoolean(item.canceled),
    includedSegments: Array.isArray(item.included_segments) ? item.included_segments : [],
    excludedSegments: Array.isArray(item.excluded_segments) ? item.excluded_segments : [],
    url: optionalString(item.url),
  };
}

function summarizeSegment(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    isActive: optionalBoolean(item.is_active),
    readOnly: optionalBoolean(item.read_only),
    source: optionalString(item.source),
    status: optionalString(item.status),
    description: optionalString(item.description),
    createdAt: optionalString(item.created_at),
    updatedAt: optionalString(item.updated_at),
  };
}

function summarizeTemplate(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    name: optionalString(item.name),
    channel: optionalString(item.channel),
    createdAt: optionalString(item.created_at),
    updatedAt: optionalString(item.updated_at),
  };
}

function summarizeOutcome(raw: unknown): Record<string, unknown> {
  const item = record(raw);
  return {
    id: optionalString(item.id),
    aggregation: optionalString(item.aggregation),
    value: optionalNumber(item.value),
  };
}

function buildOffsetPage(
  body: Record<string, unknown>,
  items: Record<string, unknown>[],
  offset: number,
  limit: number,
) {
  const totalCount = optionalNumber(body.total_count);
  const nextOffsetCandidate = offset + items.length;
  const hasMore =
    totalCount !== null ? nextOffsetCandidate < totalCount && items.length > 0 : items.length === limit;
  return {
    totalCount,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? nextOffsetCandidate : null,
  };
}

export function onesignalClient(
  headers: Record<string, string>,
  request: OneSignalRequest,
  configuredAppId: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const parsedAppId = onesignalAppIdSchema.safeParse(configuredAppId);
  if (!parsedAppId.success) {
    throw failure(422, "onesignal_app_id_required", "Configure the OneSignal App ID for this connection.");
  }
  const appId = parsedAppId.data;

  const rawAuth = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  if (!rawAuth || !/^Key [^\r\n]+$/.test(rawAuth)) {
    throw failure(422, "onesignal_credential_missing", "Reconnect OneSignal to restore its REST API key.");
  }
  const sanitizeFullToken = redactorFor(rawAuth.slice(4));

  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: ONESIGNAL_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Paperclip",
    },
    errors: {
      credentialMissing: {
        code: "onesignal_credential_missing",
        message: "Reconnect OneSignal to restore its REST API key.",
        pattern: /^Key [^\r\n]+$/,
      },
      invalidEndpoint: {
        code: "onesignal_invalid_endpoint",
        message: "Unexpected OneSignal endpoint.",
      },
      deadlineExceeded: {
        code: "onesignal_deadline_exceeded",
        message: "The OneSignal request timed out. Inspect notifications before retrying.",
      },
      inputLimit: {
        code: "onesignal_input_limit",
        message: "The OneSignal request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "onesignal_output_limit",
        message: "OneSignal's response exceeded 4 MiB. Request a smaller page.",
      },
      outcomeUnknown: {
        code: "onesignal_outcome_unknown",
        transportMessage: () =>
          "OneSignal did not return a result. A submitted notification change may still complete; inspect notifications before retrying.",
        serverErrorMessage:
          "OneSignal reported an error after this write. The operation may have completed; inspect notifications before retrying.",
        interruptedMessage:
          "OneSignal's response was interrupted. Inspect notifications before retrying.",
        unparseableWriteMessage:
          "OneSignal returned an unreadable response after the write was submitted. Inspect notifications before retrying.",
      },
      invalidResponse: {
        code: "onesignal_invalid_response",
        message: "OneSignal returned an invalid response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "onesignal_request_failed",
          status === 401 || status === 403
            ? "OneSignal denied access. Check the REST API key and App ID, then reconnect."
            : status === 429
              ? "OneSignal rate limited this request. Wait before retrying."
              : status === 404
                ? "OneSignal could not find this resource in the configured app."
                : "OneSignal could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  async function sendWrite(method: "POST" | "DELETE", path: string, body?: unknown): Promise<Record<string, unknown>> {
    try {
      const res = await transport.send({ method, path, ...(body !== undefined ? { jsonBody: body } : {}) });
      if (!isPlainObject(res.body)) {
        throw failure(
          502,
          "onesignal_outcome_unknown",
          "OneSignal returned a non-object response after the write was submitted. Inspect notifications before retrying.",
        );
      }
      return res.body;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw failure(
          504,
          "onesignal_outcome_unknown",
          "OneSignal write timed out before confirmation. Inspect notifications before retrying.",
        );
      }
      throw err;
    }
  }

  const sanitize = (value: unknown) => transport.sanitize(sanitizeFullToken(value));

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: `/apps/${encodeURIComponent(appId)}` });
      const app = expectObject(sanitize(res.body));
      return {
        ok: true,
        appId: optionalString(app.id) ?? appId,
        name: optionalString(app.name),
      };
    },

    async invoke(name: string, parameters: unknown) {
      const op = onesignalOperations.find((entry) => entry.name === name);
      if (!op) throw failure(404, "onesignal_unknown_tool", `Unknown OneSignal tool: ${name}`);
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw failure(400, "onesignal_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid arguments.");
      }
      const args = parsed.data as Record<string, unknown>;

      switch (name) {
        case "onesignal_get_app": {
          const res = await transport.send({ method: "GET", path: `/apps/${encodeURIComponent(appId)}` });
          return sanitize(summarizeApp(expectObject(res.body)));
        }

        case "onesignal_list_notifications": {
          const limit = (args.limit as number | undefined) ?? 20;
          const offset = (args.offset as number | undefined) ?? 0;
          const kind = args.kind as number | undefined;
          const params = new URLSearchParams({
            app_id: appId,
            limit: String(limit),
            offset: String(offset),
          });
          if (kind !== undefined) params.set("kind", String(kind));
          const res = await transport.send({ method: "GET", path: `/notifications?${params.toString()}` });
          const body = expectObject(res.body);
          const items = collection(body, "notifications").map(summarizeNotification);
          return sanitize({
            ...buildOffsetPage(body, items, offset, limit),
            notifications: items,
          });
        }

        case "onesignal_get_notification": {
          const notificationId = args.notificationId as string;
          const params = new URLSearchParams({ app_id: appId });
          const res = await transport.send({
            method: "GET",
            path: `/notifications/${encodeURIComponent(notificationId)}?${params.toString()}`,
          });
          return sanitize(summarizeNotification(expectObject(res.body)));
        }

        case "onesignal_list_segments": {
          const limit = (args.limit as number | undefined) ?? 50;
          const offset = (args.offset as number | undefined) ?? 0;
          const params = new URLSearchParams({
            limit: String(limit),
            offset: String(offset),
          });
          const res = await transport.send({ method: "GET", path: `/apps/${encodeURIComponent(appId)}/segments?${params.toString()}` });
          const body = expectObject(res.body);
          const items = collection(body, "segments").map(summarizeSegment);
          return sanitize({
            ...buildOffsetPage(body, items, offset, limit),
            segments: items,
          });
        }

        case "onesignal_list_templates": {
          const limit = (args.limit as number | undefined) ?? 20;
          const offset = (args.offset as number | undefined) ?? 0;
          const channel = args.channel as string | undefined;
          const params = new URLSearchParams({
            app_id: appId,
            limit: String(limit),
            offset: String(offset),
          });
          if (channel !== undefined) params.set("channel", channel);
          const res = await transport.send({ method: "GET", path: `/templates?${params.toString()}` });
          const body = expectObject(res.body);
          const items = collection(body, "templates").map(summarizeTemplate);
          return sanitize({
            ...buildOffsetPage(body, items, offset, limit),
            templates: items,
          });
        }

        case "onesignal_get_outcomes": {
          const outcomeNames = args.outcomeNames as string[];
          const outcomeTimeRange = args.outcomeTimeRange as string | undefined;
          const outcomePlatforms = args.outcomePlatforms as number[] | undefined;
          const params = new URLSearchParams({
            outcome_names: outcomeNames.join(","),
          });
          if (outcomeTimeRange !== undefined) params.set("outcome_time_range", outcomeTimeRange);
          if (outcomePlatforms && outcomePlatforms.length > 0) {
            params.set("outcome_platforms", outcomePlatforms.join(","));
          }
          const res = await transport.send({ method: "GET", path: `/apps/${encodeURIComponent(appId)}/outcomes?${params.toString()}` });
          const body = expectObject(res.body);
          const items = collection(body, "outcomes").map(summarizeOutcome);
          return sanitize({ outcomes: items });
        }

        case "onesignal_create_notification": {
          const payload: Record<string, unknown> = {
            app_id: appId,
            target_channel: (args.targetChannel as string | undefined) ?? "push",
            included_segments: args.includedSegments,
            contents: args.contents,
          };
          if (args.headings) payload.headings = args.headings;
          if (args.name) payload.name = args.name;
          if (args.url) payload.url = args.url;
          if (args.sendAfter) payload.send_after = args.sendAfter;

          const body = await sendWrite("POST", "/notifications", payload);
          const id = optionalString(body.id);
          if (!id) {
            throw failure(
              502,
              "onesignal_outcome_unknown",
              "OneSignal omitted the notification id after write submission. Inspect notifications before retrying.",
            );
          }
          return sanitize({
            id,
            externalId: optionalString(body.external_id),
            errors: body.errors ?? null,
          });
        }

        case "onesignal_cancel_notification": {
          const notificationId = args.notificationId as string;
          const params = new URLSearchParams({ app_id: appId });
          const body = await sendWrite(
            "DELETE",
            `/notifications/${encodeURIComponent(notificationId)}?${params.toString()}`,
          );
          if (body.success !== true) {
            throw failure(
              502,
              "onesignal_outcome_unknown",
              "OneSignal did not confirm notification cancellation. Inspect notification status before retrying.",
            );
          }
          return sanitize({
            notificationId,
            canceled: true,
          });
        }

        default:
          throw failure(404, "onesignal_unknown_tool", `Unknown OneSignal tool: ${name}`);
      }
    },
  };
}
