import pino from "pino";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import { HTTP_LOG_REDACT_PATHS, redactCredentialHeaders } from "./http-log-redaction.js";
import {
  isPrivateWebhookHttpRequest,
  isSecretSensitiveHttpRequest,
  isPrivateAgentCommentaryHttpRequest,
  isPrivateAgentObservabilityHttpRequest,
  isPrivateMuseHttpRequest,
  isPrivateDotPrincipalHttpRequest,
  isPrivateInspectionHttpRequest,
  isPrivateToolCallHttpRequest,
  shouldSilenceHttpSuccessLog,
} from "./http-log-policy.js";
import {
  redactSensitive,
  stripSecretBearingUrlParts,
} from "./redact-sensitive.js";

const sharedOpts = {
  translateTime: "SYS:HH:MM:ss",
  ignore: "pid,hostname",
  singleLine: true,
};

const isProduction = process.env.NODE_ENV === "production";

// One pretty-print transport per process, even when this module is evaluated
// more than once.
//
// `pino.transport` spawns a worker thread (thread-stream) and hands back no
// handle this module could close, so every extra evaluation leaks one worker
// thread, one MessagePort and that worker's whole V8 isolate for the life of
// the process. A server process evaluates this module once, so the cache is
// inert in production. The server test suites do not: 46 files under
// `server/src/__tests__` call `vi.resetModules()` in `beforeEach` and then
// re-import a module that reaches this one, so the module is evaluated once
// per test and a 50-test suite ends holding 50 live worker threads.
//
// Measured cost of the leak: 400 transports in one process reach 407 threads
// and 1.68 GB RSS, so a 50-test suite carries roughly 280 MB of dead workers.
// `server/vitest.config.ts` pins `maxWorkers: 1`, so those suites run one at a
// time on one runner and each pays the whole cost.
//
// The cache lives on `globalThis` on purpose: a module-scoped variable is
// discarded by the very module-registry reset this guards against.
const PRETTY_TRANSPORT_KEY = "__paperclipPinoPrettyTransport";
type PrettyTransportCache = {
  [PRETTY_TRANSPORT_KEY]?: ReturnType<typeof pino.transport>;
};

/**
 * The process's one pretty-print transport, created on first use. See the note
 * above for why it is cached rather than built per module evaluation.
 */
function prettyTransport() {
  const cache = globalThis as typeof globalThis & PrettyTransportCache;
  cache[PRETTY_TRANSPORT_KEY] ??= pino.transport({
    target: "pino-pretty",
    options: {
      ...sharedOpts,
      ignore: "pid,hostname,req,res,responseTime",
      colorize: true,
      destination: 1,
    },
  });
  return cache[PRETTY_TRANSPORT_KEY];
}

export const logger = isProduction
  ? pino({
      level: process.env.PAPERCLIP_LOG_LEVEL?.trim() || "info",
      redact: [...HTTP_LOG_REDACT_PATHS],
    })
  : pino(
      {
        level: process.env.PAPERCLIP_LOG_LEVEL?.trim() || "debug",
        redact: [...HTTP_LOG_REDACT_PATHS],
      },
      prettyTransport(),
    );

function requestClassificationUrl(req: {
  originalUrl?: unknown;
  url?: unknown;
}): string | undefined {
  return typeof req.originalUrl === "string"
    ? req.originalUrl
    : typeof req.url === "string"
      ? req.url
      : undefined;
}

function isPrivateWebhook(req: {
  method?: string;
  originalUrl?: unknown;
  url?: unknown;
}) {
  return isPrivateWebhookHttpRequest(
    req.method,
    requestClassificationUrl(req),
  );
}

function privateWebhookLogUrl(url: unknown) {
  return typeof url === "string" && /\/routine-triggers\/public(?:\/|$)/i.test(url)
    ? "/api/routine-triggers/public/:publicId/fire"
    : "/api/chat-webhooks/:publicId/:provider";
}

function requestLogUrl(req: {
  method?: string;
  originalUrl?: unknown;
  url?: unknown;
}) {
  if(isPrivateDotPrincipalHttpRequest(requestClassificationUrl(req)))return "/mcp/runner/oauth/cloud-principal";
  if(isPrivateMuseHttpRequest(requestClassificationUrl(req)))return "/api/muse/:protocol";
  if (isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req))) return "/api/companies/:companyId/observability";
  return isPrivateWebhook(req)
    ? privateWebhookLogUrl(requestClassificationUrl(req))
    : stripSecretBearingUrlParts(typeof req.url === "string" ? req.url : "");
}

function abortedRequestMessage(req: IncomingMessage, res: ServerResponse) {
  if (!req.readableAborted && res.writableFinished) return null;
  return `${req.method} ${requestLogUrl(req)} — request aborted${res.headersSent ? " during response" : " before response"}`;
}

export function createHttpLogger(baseLogger: Logger) {
  return pinoHttp({
    logger: baseLogger,
    serializers: {
      req(req: Record<string, unknown> & { url?: unknown }) {
        if (isPrivateAgentObservabilityHttpRequest(typeof req.url === "string" ? req.url : undefined)) {
          return { id: req.id, method: req.method, url: "/api/companies/:companyId/observability" };
        }
        if(isPrivateDotPrincipalHttpRequest(typeof req.url === "string" ? req.url : undefined))return {id:req.id,method:req.method,url:"/mcp/runner/oauth/cloud-principal"};
        if(isPrivateMuseHttpRequest(typeof req.url === "string" ? req.url : undefined))return {id:req.id,method:req.method,url:"/api/muse/:protocol"};
        if (isPrivateAgentCommentaryHttpRequest(typeof req.url === "string" ? req.url : undefined)) {
          return { id: req.id, method: req.method, url: stripSecretBearingUrlParts(req.url as string) };
        }
        if (isPrivateInspectionHttpRequest(typeof req.url === "string" ? req.url : undefined)) {
          return { id: req.id, method: req.method, url: stripSecretBearingUrlParts(req.url as string) };
        }
        if (
          isPrivateWebhook({
            method: typeof req.method === "string" ? req.method : undefined,
            url: req.url,
          })
        ) {
          // pino's standard request serializer has already selected originalUrl.
          // A closed projection also excludes params, arbitrary headers and any
          // parser/SDK-added body copies, including Buffer numeric byte keys.
          return {
            id: req.id,
            method: req.method,
            url: privateWebhookLogUrl(req.url),
          };
        }
        const headers = req.headers as Record<string, unknown> | undefined;
        return {
          ...req,
          ...(headers ? { headers: {
            ...redactCredentialHeaders(headers),
            ...Object.fromEntries(["referer", "referrer"].filter(key => typeof headers[key] === "string")
              .map(key => [key, stripSecretBearingUrlParts(headers[key] as string)])),
          } } : {}),
          url:
            typeof req.url === "string"
              ? stripSecretBearingUrlParts(req.url)
              : req.url,
          // The URL policy intentionally drops all query parameters. The default
          // serializer also exposes the parsed query separately, so omit that
          // duplicate path instead of letting credentials bypass the URL scrub.
          query: undefined,
        };
      },
      res(
        res: Record<string, unknown> & {
          raw?: {
            req?: { method?: string; originalUrl?: unknown; url?: unknown };
          };
        },
      ) {
        // A provider error may also be reflected in response headers. Keep the
        // same content-free contract on both sides of a webhook request.
        return res.raw?.req && (isPrivateWebhook(res.raw.req) || isPrivateMuseHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateDotPrincipalHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateInspectionHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateAgentCommentaryHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(res.raw.req)))
          ? { statusCode: res.statusCode }
          : res.headers && typeof res.headers === "object"
            ? { ...res, headers: redactCredentialHeaders(res.headers as Record<string, unknown>) }
            : res;
      },
    },
    customLogLevel(_req, res, err) {
      if (err || (res as ServerResponse & { err?: unknown }).err || res.statusCode >= 500) return "error";
      if (_req.readableAborted || !res.writableFinished) return "warn";
      if (shouldSilenceHttpSuccessLog(_req.method, _req.url, res.statusCode)) {
        return "silent";
      }
      if (res.statusCode >= 400) return "warn";
      return "info";
    },
    customSuccessMessage(req, res) {
      return abortedRequestMessage(req, res) ?? `${req.method} ${requestLogUrl(req)} ${res.statusCode}`;
    },
    customErrorMessage(req, res, err) {
      const abortedMessage = abortedRequestMessage(req, res);
      if (abortedMessage) return abortedMessage;
      if (
        isSecretSensitiveHttpRequest(req.method, requestClassificationUrl(req))
      ) {
        return `${req.method} ${requestLogUrl(req)} ${res.statusCode} — request failed`;
      }
      const ctx = (res as any).__errorContext;
      const errMsg =
        ctx?.error?.message ||
        err?.message ||
        (res as any).err?.message ||
        "unknown error";
      return `${req.method} ${stripSecretBearingUrlParts(req.url ?? "")} ${res.statusCode} — ${errMsg}`;
    },
    customErrorObject(req, _res, _err, value) {
      if (isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req))) {
        return { ...value, err: { type: "Error", message: "Agent observability request failed" } };
      }
      if(isPrivateDotPrincipalHttpRequest(requestClassificationUrl(req)))return {...value,err:{type:"Error",message:"Dot principal request failed"}};
      if (isPrivateMuseHttpRequest(requestClassificationUrl(req)))return {...value,err:{type:"Error",message:"External agent request failed"}};
      if (isPrivateAgentCommentaryHttpRequest(requestClassificationUrl(req))) {
        return { ...value, err: { type: "Error", message: "Feedback request failed" } };
      }
      if (isPrivateInspectionHttpRequest(requestClassificationUrl(req))) {
        return { ...value, err: { type: "Error", message: "Inspection request failed" } };
      }
      // pino-http serializes res.err independently of customProps/errorContext.
      // Do not rely on a particular error handler having sanitized an SDK Error.
      return isPrivateWebhook(req)
        ? {
            ...value,
            err: { type: "Error", message: "Chat webhook request failed" },
          }
        : value;
    },
    customProps(req, res) {
      if (res.statusCode >= 400) {
        const ctx = (res as any).__errorContext;
        if (/^\/mcp\/(?:oauth|paperclip)(?:\/|$)/.test(requestClassificationUrl(req) ?? "")) {
          return { reqBody: "[REDACTED]", ...(ctx ? { errorContext: { name: "Error" } } : {}) };
        }
        if (isPrivateWebhook(req) || isPrivateMuseHttpRequest(requestClassificationUrl(req)) || isPrivateDotPrincipalHttpRequest(requestClassificationUrl(req)) || isPrivateInspectionHttpRequest(requestClassificationUrl(req)) || isPrivateAgentCommentaryHttpRequest(requestClassificationUrl(req)) || isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req))) {
          // Omit, rather than recursively redact, the entire provider payload.
          // This applies equally before/after parsing and with/without context.
          return {
            reqBody: "[REDACTED]",
            ...(ctx || (res as any).err
              ? { errorContext: { name: "Error" } }
              : {}),
          };
        }
        const toolCall = isPrivateToolCallHttpRequest(requestClassificationUrl(req));
        if (ctx) {
          const secretSensitiveRoute = isSecretSensitiveHttpRequest(
            req.method,
            requestClassificationUrl(req),
          );
          return {
            // Provider SDK and validation errors sometimes echo the supplied
            // credential in their prose. Keep only a non-sensitive type marker
            // for setup routes; the status, route, and redacted body remain.
            errorContext: secretSensitiveRoute
              ? { name: "Error" }
              : redactSensitive(ctx.error),
            reqBody: toolCall ? "[REDACTED]" : redactSensitive(ctx.reqBody),
            reqParams: redactSensitive(ctx.reqParams), ...httpLogProps(req),
            ...(toolCall && (req as any).route?.path ? { routePath: (req as any).route.path } : {}),
          };
        }
        const props: Record<string, unknown> = { ...httpLogProps(req) };
        const { body, params } = req as any;
        if (toolCall) {
          props.reqBody = "[REDACTED]";
        } else if (body && typeof body === "object" && Object.keys(body).length > 0) {
          props.reqBody = redactSensitive(body);
        }
        if (
          params &&
          typeof params === "object" &&
          Object.keys(params).length > 0
        ) {
          props.reqParams = redactSensitive(params);
        }
        if ((req as any).route?.path) {
          props.routePath = (req as any).route.path;
        }
        return props;
      }
      return {};
    },
  });
}

export const httpLogger = createHttpLogger(logger);


export type HttpLogActor = {
  type?: string;
  agentId?: string;
  companyId?: string;
  runId?: string;
  userId?: string;
  source?: string;
  keyId?: string;
};

export type HttpLogRefusal = {
  status: number;
  code?: string;
  message?: string;
};

const httpLogActors = new WeakMap<object, HttpLogActor>();
const httpLogRefusals = new WeakMap<object, HttpLogRefusal>();

function cappedHttpLogString(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function projectHttpLogActor(actor: HttpLogActor): HttpLogActor {
  return Object.fromEntries(
    Object.entries(actor)
      .map(([key, value]) => [key, cappedHttpLogString(value)] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
  ) as HttpLogActor;
}

export function recordVerifiedHttpCaller(req: object, actor: HttpLogActor): void {
  if (!req || typeof req !== "object") return;
  const projected = projectHttpLogActor(actor);
  if (Object.keys(projected).length > 0) httpLogActors.set(req, projected);
}

export function recordHttpRefusal(req: object, refusal: HttpLogRefusal): void {
  if (!req || typeof req !== "object") return;
  const code = cappedHttpLogString(refusal.code);
  const message = cappedHttpLogString(
    refusal.message?.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"),
    500,
  );
  httpLogRefusals.set(req, {
    status: refusal.status,
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  });
}

const BOARD_HTTP_LOG_SOURCES = new Set([
  "session",
  "board_key",
  "local_implicit",
  "cloud_tenant",
  "cloud_tenant_auth",
]);

function boardHttpLogActor(req: object): HttpLogActor | undefined {
  const actor = (req as { actor?: Record<string, unknown> }).actor;
  if (
    !actor ||
    actor.type !== "board" ||
    typeof actor.source !== "string" ||
    !BOARD_HTTP_LOG_SOURCES.has(actor.source)
  ) {
    return undefined;
  }
  // Whitelist only: req.actor also carries sessionId, userEmail and an
  // unverified run-id header, none of which may reach the log line.
  const projected = projectHttpLogActor({
    type: "board",
    source: actor.source,
    userId: typeof actor.userId === "string" ? actor.userId : undefined,
    keyId: typeof actor.keyId === "string" ? actor.keyId : undefined,
    companyId:
      typeof actor.keyCompanyId === "string" ? actor.keyCompanyId : undefined,
  });
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function httpLogProps(req: object): { actor?: HttpLogActor; refusal?: HttpLogRefusal } {
  const actor = httpLogActors.get(req) ?? boardHttpLogActor(req);
  const refusal = httpLogRefusals.get(req);
  return {
    ...(actor ? { actor } : {}),
    ...(refusal ? { refusal } : {}),
  };
}
