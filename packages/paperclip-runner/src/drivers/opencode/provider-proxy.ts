import { randomBytes, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as requestHttp,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { Agent as HttpsAgent, request as requestHttps } from "node:https";
import { join } from "node:path";
import type { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getCACertificates } from "node:tls";

import { isOpenRouterUrl, OPENROUTER_ATTRIBUTION_HEADERS } from "../openrouter-attribution.js";
import { redactOpenCodeModelRequest } from "./output-custody.js";
import {
  createOpenCodeProviderTrafficMeter,
  type OpenCodeProviderTrafficMeter,
} from "./provider-traffic.js";
import {
  createOpenCodeResponseWatch,
  type OpenCodeProviderResponseDiagnostic,
  type OpenCodeResponsePolicy,
  type OpenCodeResponseWatch,
} from "./response-watch.js";
import { attributeUnsupportedToolMedia } from "./tool-media-attribution.js";
import { createUpstreamServedTap, type UpstreamServed } from "./upstream-served.js";

export type OpenCodeProviderProtocol =
  | "openai_compatible_gateway"
  | "google"
  | "anthropic"
  | "openai"
  | "xai"
  | "groq"
  | "opencode";

export interface OpenCodeProviderRoute {
  protocol: OpenCodeProviderProtocol;
  baseUrl: string;
  key: string;
  localBasePath: "/v1" | "/v1beta";
  overrideOpenAiCompatible?: {
    name: string;
  };
  /** OpenRouter host slugs this route never uses. */
  ignoredHosts?: readonly string[];
}

/**
 * Operator setting: comma-separated OpenRouter host slugs to leave out of
 * routing. The reserved PAPERCLIP_RUNNER_ prefix keeps it out of the agent's
 * task environment. Unset leaves OpenRouter's own routing unchanged.
 */
export const OPENROUTER_IGNORED_HOSTS_ENV = "PAPERCLIP_RUNNER_OPENROUTER_IGNORED_HOSTS";

function openRouterIgnoredHosts(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((slug) => slug.trim()).filter((slug) => /^[a-z0-9][a-z0-9/-]*$/.test(slug)))];
}

export interface OpenCodeProviderProxy {
  baseURL: string;
  token: string;
  traffic: OpenCodeProviderTrafficMeter;
  close(): Promise<void>;
}

const DIRECT_PROVIDER_DEFAULTS: Readonly<
  Record<
    Exclude<OpenCodeProviderProtocol, "openai_compatible_gateway">,
    {
      baseUrl: string;
      localBasePath: "/v1" | "/v1beta";
      envKeys: readonly string[];
    }
  >
> = {
  google: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    localBasePath: "/v1beta",
    envKeys: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com/v1",
    localBasePath: "/v1",
    envKeys: ["ANTHROPIC_API_KEY"],
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    localBasePath: "/v1",
    envKeys: ["OPENAI_API_KEY"],
  },
  xai: {
    baseUrl: "https://api.x.ai/v1",
    localBasePath: "/v1",
    envKeys: ["XAI_API_KEY"],
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    localBasePath: "/v1",
    envKeys: ["GROQ_API_KEY"],
  },
  opencode: {
    baseUrl: "https://opencode.ai/zen/v1",
    localBasePath: "/v1",
    envKeys: ["OPENCODE_API_KEY"],
  },
};

export const OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS: readonly string[] = Object.values(
  DIRECT_PROVIDER_DEFAULTS,
).flatMap((spec) => spec.envKeys);

export function resolveOpenCodeProviderRoute(
  modelProvider: string | undefined,
  explicitEnvironment: NodeJS.ProcessEnv | undefined,
  providerEnvironment: NodeJS.ProcessEnv,
): OpenCodeProviderRoute | null {
  if (!modelProvider) return null;
  if (modelProvider === "openrouter") {
    const aiProxyBaseUrl =
      providerEnvironment.PAPERCLIP_AI_PROXY_BASE_URL?.trim()
      || providerEnvironment.PAPERCLIP_OPENROUTER_PROXY_URL?.trim();
    if (aiProxyBaseUrl) {
      const aiProxyToken =
        providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN?.trim()
          ? providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN
          : providerEnvironment.PAPERCLIP_OPENROUTER_PROXY_TOKEN
            ?? providerEnvironment.PAPERCLIP_AI_PROXY_TOKEN
            ?? "";
      return {
        protocol: "openai_compatible_gateway",
        baseUrl: aiProxyBaseUrl,
        key: aiProxyToken,
        localBasePath: "/v1",
        overrideOpenAiCompatible: { name: "OpenRouter" },
      };
    }
    const ignoredHosts = openRouterIgnoredHosts(providerEnvironment[OPENROUTER_IGNORED_HOSTS_ENV]);
    return {
      protocol: "openai_compatible_gateway",
      baseUrl: "https://openrouter.ai/api/v1",
      key: providerEnvironment.OPENROUTER_API_KEY ?? "",
      localBasePath: "/v1",
      overrideOpenAiCompatible: { name: "OpenRouter" },
      ...(ignoredHosts.length > 0 ? { ignoredHosts } : {}),
    };
  }
  if (modelProvider === "paperclip" && explicitEnvironment?.PAPERCLIP_AI_PROVIDER_URL) {
    return {
      protocol: "openai_compatible_gateway",
      baseUrl: explicitEnvironment.PAPERCLIP_AI_PROVIDER_URL,
      key: explicitEnvironment.PAPERCLIP_AI_PROVIDER_KEY ?? "",
      localBasePath: "/v1",
      overrideOpenAiCompatible: { name: "Paperclip connection" },
    };
  }
  if (!explicitEnvironment) return null;
  if (!Object.hasOwn(DIRECT_PROVIDER_DEFAULTS, modelProvider)) return null;
  const protocol = modelProvider as Exclude<OpenCodeProviderProtocol, "openai_compatible_gateway">;
  const spec = DIRECT_PROVIDER_DEFAULTS[protocol];
  let key = "";
  for (const envKey of spec.envKeys) {
    const candidate = explicitEnvironment[envKey]?.trim();
    if (candidate) {
      key = candidate;
      break;
    }
  }
  if (!key) return null;
  return {
    protocol,
    baseUrl: spec.baseUrl,
    key,
    localBasePath: spec.localBasePath,
  };
}

type ProxyAuthMode = "bearer" | "x-api-key" | "x-goog-api-key";

function secretEquals(actual: string | undefined, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const left = Buffer.from(actual, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function headerString(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function verifyProxyAuth(
  protocol: OpenCodeProviderProtocol,
  headers: IncomingHttpHeaders,
  token: string,
): ProxyAuthMode | null {
  const expectedBearer = `Bearer ${token}`;
  switch (protocol) {
    case "openai_compatible_gateway":
    case "openai":
    case "xai":
    case "groq":
      return secretEquals(headerString(headers, "authorization"), expectedBearer) ? "bearer" : null;
    case "google":
      return secretEquals(headerString(headers, "x-goog-api-key"), token) ? "x-goog-api-key" : null;
    case "anthropic":
      return secretEquals(headerString(headers, "x-api-key"), token) ? "x-api-key" : null;
    case "opencode":
      if (secretEquals(headerString(headers, "authorization"), expectedBearer)) return "bearer";
      if (secretEquals(headerString(headers, "x-api-key"), token)) return "x-api-key";
      if (secretEquals(headerString(headers, "x-goog-api-key"), token)) return "x-goog-api-key";
      return null;
  }
}

interface MatchedUpstreamRequest {
  upstreamSuffix: string;
  requirePayloadModel: boolean;
  rejectGatewayOverrides: boolean;
  rewriteUnsupportedToolMedia: boolean;
  forwardAnthropicHeaders: boolean;
  forwardOpenCodeHeaders: boolean;
}

function matchProviderProxyRequest(
  protocol: OpenCodeProviderProtocol,
  rawUrl: string | undefined,
  model: string,
): MatchedUpstreamRequest | null {
  if (!rawUrl || !rawUrl.startsWith("/")) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  const encodedModel = encodeURIComponent(model);
  const { pathname, search } = parsed;
  switch (protocol) {
    case "openai_compatible_gateway":
      if (rawUrl !== "/v1/chat/completions") return null;
      return {
        upstreamSuffix: "/chat/completions",
        requirePayloadModel: true,
        rejectGatewayOverrides: true,
        rewriteUnsupportedToolMedia: true,
        forwardAnthropicHeaders: false,
        forwardOpenCodeHeaders: false,
      };
    case "google": {
      const streamPath = `/v1beta/models/${encodedModel}:streamGenerateContent`;
      const generatePath = `/v1beta/models/${encodedModel}:generateContent`;
      if (pathname === streamPath && (search === "" || search === "?alt=sse")) {
        return {
          upstreamSuffix: `/models/${encodedModel}:streamGenerateContent${search}`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      if (pathname === generatePath && search === "") {
        return {
          upstreamSuffix: `/models/${encodedModel}:generateContent`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      return null;
    }
    case "anthropic":
      if (pathname !== "/v1/messages" || search !== "") return null;
      return {
        upstreamSuffix: "/messages",
        requirePayloadModel: true,
        rejectGatewayOverrides: false,
        rewriteUnsupportedToolMedia: false,
        forwardAnthropicHeaders: true,
        forwardOpenCodeHeaders: false,
      };
    case "openai":
    case "xai":
      if (search !== "") return null;
      if (pathname === "/v1/responses") {
        return {
          upstreamSuffix: "/responses",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      if (pathname === "/v1/chat/completions") {
        return {
          upstreamSuffix: "/chat/completions",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: true,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: false,
        };
      }
      return null;
    case "groq":
      if (pathname !== "/v1/chat/completions" || search !== "") return null;
      return {
        upstreamSuffix: "/chat/completions",
        requirePayloadModel: true,
        rejectGatewayOverrides: false,
        rewriteUnsupportedToolMedia: true,
        forwardAnthropicHeaders: false,
        forwardOpenCodeHeaders: false,
      };
    case "opencode": {
      if (pathname === "/v1/chat/completions" && search === "") {
        return {
          upstreamSuffix: "/chat/completions",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: true,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      if (pathname === "/v1/responses" && search === "") {
        return {
          upstreamSuffix: "/responses",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      if (pathname === "/v1/messages" && search === "") {
        return {
          upstreamSuffix: "/messages",
          requirePayloadModel: true,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: true,
          forwardOpenCodeHeaders: true,
        };
      }
      const streamPath = `/v1/models/${encodedModel}:streamGenerateContent`;
      const generatePath = `/v1/models/${encodedModel}:generateContent`;
      if (pathname === streamPath && (search === "" || search === "?alt=sse")) {
        return {
          upstreamSuffix: `/models/${encodedModel}:streamGenerateContent${search}`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      if (pathname === generatePath && search === "") {
        return {
          upstreamSuffix: `/models/${encodedModel}:generateContent`,
          requirePayloadModel: false,
          rejectGatewayOverrides: false,
          rewriteUnsupportedToolMedia: false,
          forwardAnthropicHeaders: false,
          forwardOpenCodeHeaders: true,
        };
      }
      return null;
    }
  }
}

const OPENCODE_SESSION_HEADERS = ["x-opencode-session", "x-opencode-session-id", "x-session-id", "x-session-affinity"];

function isOpenCodeGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname;
    return url.protocol === "https:" && (hostname === "opencode.ai" || hostname.endsWith(".opencode.ai")) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function openCodeSession(headers: IncomingHttpHeaders, fallback: string): string {
  for (const name of OPENCODE_SESSION_HEADERS) {
    const value = headerString(headers, name);
    if (value) return value;
  }
  return fallback;
}

export function buildUpstreamHeaders(input: {
  route: OpenCodeProviderRoute;
  authMode: ProxyAuthMode;
  matched: MatchedUpstreamRequest;
  incomingHeaders: IncomingHttpHeaders;
  contentLength: number;
  openCodeSessionId: string;
}): Record<string, string | number> {
  const headers: Record<string, string | number> = {
    ...(isOpenRouterUrl(input.route.baseUrl) ? OPENROUTER_ATTRIBUTION_HEADERS : {}),
    "Content-Type": "application/json",
    "Content-Length": input.contentLength,
  };
  if (input.route.key) {
    if (input.authMode === "bearer") headers.Authorization = `Bearer ${input.route.key}`;
    else if (input.authMode === "x-api-key") headers["x-api-key"] = input.route.key;
    else if (input.authMode === "x-goog-api-key") headers["x-goog-api-key"] = input.route.key;
  }
  if (input.matched.forwardAnthropicHeaders) {
    for (const name of ["anthropic-version", "anthropic-beta"]) {
      const value = headerString(input.incomingHeaders, name);
      if (value) headers[name] = value;
    }
  }
  if (input.matched.forwardOpenCodeHeaders || isOpenCodeGatewayUrl(input.route.baseUrl)) {
    for (const name of ["x-opencode-client", "x-opencode-project", "x-opencode-request"]) {
      const value = headerString(input.incomingHeaders, name);
      if (value) headers[name] = value;
    }
    headers["x-opencode-session"] = openCodeSession(input.incomingHeaders, input.openCodeSessionId);
  }
  return headers;
}

/** Retain reusable gateway and direct provider API keys in the runner; the harness receives only a session-scoped capability. */
export async function startOpenCodeProviderProxy(
  route: OpenCodeProviderRoute,
  model: string,
  environment: NodeJS.ProcessEnv,
  onServed?: (served: UpstreamServed | null) => void,
  secretValues: readonly string[] = [],
  responses: {
    policy?: Partial<OpenCodeResponsePolicy>;
    onDiagnostic?: (diagnostic: OpenCodeProviderResponseDiagnostic) => void;
  } = {},
): Promise<OpenCodeProviderProxy> {
  const normalizedBaseUrl = route.baseUrl.replace(/\/+$/, "");
  const baseOriginUrl = new URL(normalizedBaseUrl);
  const token = randomBytes(32).toString("base64url");
  const openCodeSessionId = `ses_${randomBytes(16).toString("hex")}`;
  // Byte and request counts only, so a killed OpenCode can be compared with its model traffic.
  const traffic = createOpenCodeProviderTrafficMeter();
  // Agent-local settings keep one runtime's transport configuration out of other sessions.
  const proxyEnv = {
    HTTP_PROXY: environment.http_proxy ?? environment.HTTP_PROXY ?? environment.all_proxy ?? environment.ALL_PROXY,
    HTTPS_PROXY:
      environment.https_proxy ??
      environment.HTTPS_PROXY ??
      environment.http_proxy ??
      environment.HTTP_PROXY ??
      environment.all_proxy ??
      environment.ALL_PROXY,
    NO_PROXY: environment.no_proxy ?? environment.NO_PROXY,
  };
  const ca = [...getCACertificates("default")];
  if (environment.SSL_CERT_FILE) ca.push(await readFile(environment.SSL_CERT_FILE, "utf8"));
  if (environment.SSL_CERT_DIR) {
    for (const entry of await readdir(environment.SSL_CERT_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        const certificate = await readFile(join(environment.SSL_CERT_DIR, entry.name), "utf8");
        if (certificate.includes("-----BEGIN CERTIFICATE-----")) ca.push(certificate);
      }
    }
  }
  const agent =
    baseOriginUrl.protocol === "https:" ? new HttpsAgent({ proxyEnv, ca }) : new HttpAgent({ proxyEnv });
  const controllers = new Set<AbortController>();
  const server = createHttpServer((request, response) => {
    const controller = new AbortController();
    controllers.add(controller);
    response.once("close", () => controller.abort());
    void (async () => {
      const authMode = verifyProxyAuth(route.protocol, request.headers, token);
      if (!authMode) {
        response.writeHead(401).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      const matched = matchProviderProxyRequest(route.protocol, request.url, model);
      if (!matched) {
        response.writeHead(404).end();
        return;
      }
      const upstreamUrl = new URL(`${normalizedBaseUrl}${matched.upstreamSuffix}`);
      if (upstreamUrl.origin !== baseOriginUrl.origin) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      let body = Buffer.concat(chunks);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        response.writeHead(400).end();
        return;
      }
      if (matched.requirePayloadModel && payload.model !== model) {
        response.writeHead(400).end();
        return;
      }
      if (
        matched.rejectGatewayOverrides &&
        ["models", "route", "plugins", "transforms"].some((field) => Object.hasOwn(payload, field))
      ) {
        response.writeHead(400).end();
        return;
      }
      if (route.ignoredHosts?.length) {
        const preferences = payload.provider && typeof payload.provider === "object" && !Array.isArray(payload.provider)
          ? payload.provider : {};
        payload.provider = { ...preferences, ignore: [...route.ignoredHosts] };
        body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      // Keep OpenCode's unreadable-media notice attributed to the tool result
      // instead of a synthetic user message the model mistakes for the person.
      if (matched.rewriteUnsupportedToolMedia && attributeUnsupportedToolMedia(payload)) {
        body = Buffer.from(JSON.stringify(payload), "utf8");
      }
      // Defense in depth: no configured secret value leaves for the model.
      if (secretValues.length > 0) {
        const redacted = redactOpenCodeModelRequest(body, secretValues, payload);
        if (redacted) body = redacted;
      }
      let served: UpstreamServed | null = null;
      const metered = traffic.startRequest(body.length);
      // A response OpenCode stops reading (for example, because it was killed) stays visible as interrupted.
      let responseCompleted = false;
      let watch: OpenCodeResponseWatch | null = null;
      try {
        const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
          const outgoing = (upstreamUrl.protocol === "https:" ? requestHttps : requestHttp)(
            upstreamUrl,
            {
              method: "POST",
              agent,
              headers: buildUpstreamHeaders({
                route,
                authMode,
                matched,
                incomingHeaders: request.headers,
                contentLength: body.length,
                openCodeSessionId,
              }),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
            },
            resolve,
          );
          outgoing.once("error", reject);
          outgoing.end(body);
        });
        // Never forward authentication to a redirect destination.
        const status = upstream.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          upstream.destroy();
          throw new Error("Provider redirects are not supported");
        }
        const headers: Record<string, string> = {};
        for (const name of ["content-type", "content-encoding", "cache-control", "retry-after"]) {
          const value = upstream.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        response.writeHead(status, headers);
        const succeeded = status >= 200 && status < 300;
        const stages: Transform[] = [metered.counter()];
        if (onServed && succeeded) {
          stages.push(createUpstreamServedTap({
            contentType: headers["content-type"],
            contentEncoding: headers["content-encoding"],
            onServed: (value) => {
              served = value;
            },
          }));
        }
        if (succeeded && matched.upstreamSuffix === "/chat/completions") {
          watch = createOpenCodeResponseWatch({
            contentType: headers["content-type"],
            contentEncoding: headers["content-encoding"],
            policy: responses.policy,
            onDiagnostic: responses.onDiagnostic,
          });
          stages.push(watch.stream);
          const { endedEarly } = watch;
          response.once("finish", () => {
            if (endedEarly()) upstream.destroy();
          });
        }
        try {
          await pipeline([upstream, ...stages, response]);
        } catch (error) {
          if (!watch?.endedEarly() || !response.writableFinished) throw error;
        }
        responseCompleted = true;
      } finally {
        metered.end(responseCompleted);
        watch?.settle(responseCompleted);
        try {
          onServed?.(served);
        } catch {
          /* Recording never affects the response. */
        }
      }
    })()
      .catch(() => {
        if (!response.headersSent) response.writeHead(502).end("Provider request failed");
        else response.destroy();
      })
      .finally(() => controllers.delete(controller));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    agent.destroy();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    agent.destroy();
    throw new Error("Could not bind OpenCode provider proxy");
  }
  return {
    baseURL: `http://127.0.0.1:${address.port}${route.localBasePath}`,
    token,
    traffic,
    close: async () => {
      for (const controller of controllers) controller.abort();
      agent.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
