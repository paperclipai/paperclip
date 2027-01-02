import { isCloudSupportSession, SUPPORT_SESSION_CREDENTIALS_MESSAGE } from "../services/cloud-support-session.js";
import {cloudEventAuthoritySchema} from "../services/public-mcp/cloud-event-authority.js";
import { HttpError } from "../errors.js";
import { verifyMcpDeviceMintContext } from "../services/public-mcp/device-mint-authority.js";
import { mcpDiscoveryDocuments } from "../services/public-mcp/discovery.js";
import express, { Router, type ErrorRequestHandler, type RequestHandler } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type PublicMcpEvents } from "../services/public-mcp/events.js";
import type { PublicMcpToolExtension } from "../services/public-mcp/dot-runner.js";
import { withAgentMcpRequest, withAgentMcpSpan } from "../services/public-mcp/agent-mcp-timing.js";
import { McpEventError } from "../services/public-mcp/event-webhooks.js";
import { DOT_RUNNER_MCP_PATH, DOT_RUNNER_MCP_SCOPES, mcpConsentSchema, mcpInvitation, mcpSetupUrl } from "@paperclipai/shared";
import { renderMcpSetup, mcpSetupMarkdown } from "../services/public-mcp/setup.js";
import { McpOAuthError, type PublicMcpOAuth } from "../services/public-mcp/oauth.js";
import { McpApiError, McpCapabilityError, publicMcpCapabilities, type createPublicMcpExecutor } from "../services/public-mcp/capabilities.js";

const oauthErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) { next(error); return; }
  const known = error instanceof McpOAuthError;
  res.status(known ? error.status : 500).json({
    error: known ? error.code : "server_error",
    error_description: known ? error.message : "Paperclip could not complete the connection request.",
  });
};

/** Bounded in-process abuse guard; public deployments must also rate limit at their edge. */
export function authRateLimit(options?: { maxRequests?: number; windowMs?: number; maxEntries?: number; now?: () => number }): RequestHandler {
  const maxRequests = options?.maxRequests ?? 60;
  const windowMs = options?.windowMs ?? 60_000;
  const maxEntries = options?.maxEntries ?? 10_000;
  const clock = options?.now ?? Date.now;
  const retryAfter = String(Math.ceil(windowMs / 1000));
  const windows = new Map<string, { count: number; until: number }>();
  return (req, res, next) => {
    const now = clock();
    for (const [key, value] of windows) if (value.until <= now) windows.delete(key);
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    let entry = windows.get(key);
    if (entry) {
      windows.delete(key);
      windows.set(key, entry);
    } else {
      while (windows.size >= maxEntries) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) break;
        windows.delete(oldest);
      }
      entry = { count: 0, until: now + windowMs };
      windows.set(key, entry);
    }
    if (++entry.count > maxRequests) { res.setHeader("Retry-After", retryAfter); res.status(429).json({ error: "temporarily_unavailable" }); return; }
    next();
  };
}

export function publicMcpIngressRoutes(oauth: PublicMcpOAuth, execute: ReturnType<typeof createPublicMcpExecutor>, events?: PublicMcpEvents, extension?: PublicMcpToolExtension) {
  const router = Router();
  const endpoint = new URL(oauth.config.resource).pathname;
  const agentConnection = endpoint === DOT_RUNNER_MCP_PATH;
  const oauthPath = agentConnection ? endpoint + "/oauth" : "/mcp/oauth";
  const metadataPath = "/.well-known/oauth-authorization-server" + (agentConnection ? oauthPath : "");
  const resourceMetadata = () => oauth.config.origin + "/.well-known/oauth-protected-resource" + endpoint;
  if (!agentConnection) router.get(["/mcp/setup", "/mcp/setup.md"], async (req, res) => {
    await oauth.assertEnabled();
    const company = z.uuid().optional().safeParse(req.query.company);
    if (!company.success) throw new McpOAuthError("invalid_request", "Invalid organization hint.");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.vary("Accept");
    if (req.path.endsWith(".md") || req.accepts(["html", "text/markdown"]) === "text/markdown") {
      res.type("text/markdown").send(mcpSetupMarkdown(oauth.config.resource, company.data));
    } else res.type("html").send(renderMcpSetup(oauth.config.resource, company.data));
  });
  router.use([oauthPath, endpoint], (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  if (agentConnection) router.post(endpoint, (_req, _res, next) => withAgentMcpRequest(next));
  router.use(["/.well-known/oauth-protected-resource", metadataPath, endpoint, oauthPath + "/register", oauthPath + "/authorize", oauthPath + "/token"], async (_req, _res, next) => {
    await oauth.assertEnabled();
    next();
  });
  const discoveryProfile = agentConnection ? "dot-mcp" : "personal-mcp";
  let cachedDiscovery: { key: string; entries: ReturnType<typeof mcpDiscoveryDocuments>; byPath: Map<string, Record<string, unknown>> } | null = null;
  const loadDiscovery = () => {
    const origin = oauth.config.origin;
    const authorizationOrigin = oauth.config.authorizationOrigin ?? origin;
    const key = `${origin}\0${authorizationOrigin}`;
    if (cachedDiscovery?.key === key) return cachedDiscovery;
    const entries = mcpDiscoveryDocuments({ origin, authorizationOrigin, profiles: [discoveryProfile] });
    cachedDiscovery = { key, entries, byPath: new Map(entries.map((entry) => [entry.path, entry.document])) };
    return cachedDiscovery;
  };
  for (const entry of loadDiscovery().entries) {
    router.get(entry.path, (_req, res) => {
      const document = loadDiscovery().byPath.get(entry.path);
      if (!document) { res.status(404).end(); return; }
      res.json(document);
    });
  }
  router.use(oauthPath, authRateLimit(), express.urlencoded({ extended: false, limit: "16kb" }));
  router.post(oauthPath + "/register", authRateLimit({ maxRequests: 10 }), async (req, res) => res.status(201).json(await oauth.register(req.body, req.ip ?? req.socket.remoteAddress ?? "unknown")));
  router.post(oauthPath + "/device_authorization", async (req, res) => {
    try {
      const brokerInstanceId = agentConnection && typeof oauth.resolveBrokerInstanceId === "function"
        ? await oauth.resolveBrokerInstanceId()
        : undefined;
      const mint = verifyMcpDeviceMintContext(
        req,
        oauth.config.resource,
        req.body,
        brokerInstanceId !== undefined ? { instanceId: brokerInstanceId } : undefined,
      );
      res.json(await oauth.deviceAuthorize(req.body, req.ip ?? req.socket.remoteAddress ?? "unknown", mint));
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new McpOAuthError("access_denied", "Cloud device authorization failed.", 401);
      }
      throw error;
    }
  });
  router.get(oauthPath + "/authorize", authRateLimit({ maxRequests: 20 }), async (req, res) => res.redirect(303, await oauth.authorize(req.query, req.ip ?? req.socket.remoteAddress ?? "unknown")));
  router.post(oauthPath + "/token", async (req, res) => res.json(await oauth.token(req.body ?? {})));
  router.post(oauthPath + "/revoke", async (req, res) => {
    if (typeof req.body?.token !== "string" || typeof req.body?.client_id !== "string") throw new McpOAuthError("invalid_request", "A token and client_id are required.");
    await oauth.revokeToken(req.body.token, req.body.client_id); res.status(200).end();
  });
  router.all(endpoint, async (req, res) => {
    if (req.headers.origin && req.headers.origin !== oauth.config.origin) { res.status(403).json({ error: "Invalid origin" }); return; }
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    let principal;
    try {
      if (!token) throw new Error();
      principal = agentConnection
        ? await withAgentMcpSpan("authenticate", () => oauth.authenticate(token))
        : await oauth.authenticate(token);
    }
    catch {
      res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadata()}", scope="${agentConnection ? DOT_RUNNER_MCP_SCOPES.join(" ") : "paperclip:read paperclip:write paperclip:configure"}", error="invalid_token"`);
      res.status(401).json({ error: "invalid_token" }); return;
    }
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); res.status(405).end(); return; }
    const listTools = async () => ({
      tools: [...(agentConnection ? [] : publicMcpCapabilities).map((c) => ({
        name: c.name, description: c.description, inputSchema: z.toJSONSchema(c.schema) as { type: "object"; properties: Record<string, unknown> },
        annotations: { readOnlyHint: !c.write && !c.configure, destructiveHint: !!c.destructive, idempotentHint: true, openWorldHint: !!c.write || !!c.configure },
      })), ...await extension?.listTools(principal!) ?? []],
    });
    const callTool = async (request: z.infer<typeof CallToolRequestSchema>) => {
      try {
        const { name, arguments: args = {} } = request.params;
        const resolveTool = async () => {
          if (agentConnection && extension?.resolveAgentTool) {
            return withAgentMcpSpan("resolve", () => extension.resolveAgentTool!(principal, name), principal.grant.agentId);
          }
          if (extension && (await extension.listTools(principal)).some(t => t.name === name)) {
            return (input: unknown) => extension.callTool(principal, name, input);
          }
          return null;
        };
        const call = await resolveTool();
        if (!call && agentConnection) throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection.");
        const result = call ? await call(args) : await execute(token, name, args);
        return { isError: result.outcome === "unknown" || result.outcome === "rejected", content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        if (error instanceof z.ZodError) {
          const issues = error.issues.slice(0, 12).map(issue => ({
            path: issue.path.slice(0, 8).filter(part => typeof part === "number" || (typeof part === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,80}$/.test(part))).join("."),
            code: issue.code,
            message: issue.code === "invalid_format" && issue.format === "uuid"
              ? "Use a valid UUID: 8-4-4-4-12 hex digits; the fourth group starts with 8, 9, a or b."
              : issue.code === "unrecognized_keys" ? "Remove unsupported fields."
              : "Check this field against the operation's input schema.",
          }));
          const result = { outcome: "rejected", phase: "validation", message: "Invalid tool arguments. No action was executed. Correct the indicated fields before trying again.", issues };
          return { isError: true, content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
        }
        const message = error instanceof McpApiError || error instanceof McpCapabilityError || error instanceof McpOAuthError ? error.message
          : "Paperclip could not confirm this operation. Before retrying a write, inspect the task and comments and keep the same requestId.";
        return { isError: true, content: [{ type: "text", text: message }] };
      }
    };
    const protocolHeader = req.headers["mcp-protocol-version"];
    const protocolMeta = req.body?.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    const eventsMethod = String(req.body?.method).startsWith("events/");
    const initializedEvents = eventsMethod && protocolMeta === undefined
      && (protocolHeader === undefined || SUPPORTED_PROTOCOL_VERSIONS.includes(String(protocolHeader)));
    const modern = protocolHeader === "2026-07-28" || protocolMeta === "2026-07-28"
      || req.body?.method === "server/discover" || eventsMethod;
    if (modern) {
      if (initializedEvents && req.body.params === undefined) req.body.params = {};
      const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number().int()]), method: z.string(), params: z.record(z.string(), z.unknown()) }).safeParse(req.body);
      const fail = (code: number, message: string, data?: unknown) => res.status(initializedEvents ? 200 : code === -32601 ? 404 : code === -32603 ? 500 : 400)
        .json({ jsonrpc: "2.0", id: envelope.success ? envelope.data.id : null, error: { code, message, ...(data ? { data } : {}) } });
      if (!envelope.success) { fail(-32600, "Invalid MCP request."); return; }
      const { method, params } = envelope.data;
      const meta = params._meta as Record<string, unknown> | undefined;
      if (!initializedEvents) {
        if (!meta || typeof meta["io.modelcontextprotocol/protocolVersion"] !== "string"
          || !meta["io.modelcontextprotocol/clientCapabilities"] || typeof meta["io.modelcontextprotocol/clientCapabilities"] !== "object"
          || Array.isArray(meta["io.modelcontextprotocol/clientCapabilities"])) { fail(-32602, "Required per-request MCP metadata is missing."); return; }
        const decodeHeader = (value: unknown) => typeof value === "string" && /^=\?base64\?.*\?=$/.test(value)
          ? Buffer.from(value.slice(9, -2), "base64").toString("utf8") : value;
        if (req.headers["mcp-protocol-version"] !== meta["io.modelcontextprotocol/protocolVersion"] || req.headers["mcp-method"] !== method
          || (method === "tools/call" && decodeHeader(req.headers["mcp-name"]) !== params.name)) { fail(-32020, "MCP headers must match the request body."); return; }
        if (meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") { fail(-32022, "Unsupported protocol version.", { supportedVersions: ["2026-07-28"] }); return; }
      }
      if (!req.is("application/json")) { fail(-32600, "Use application/json."); return; }
      try {
        let result: Record<string, unknown>;
        const eventMethod = method === "server/discover" || method.startsWith("events/");
        const availableEvents = eventMethod && events && await events.availableTo(principal) ? events : undefined;
        switch (method) {
          case "server/discover": result = { supportedVersions: ["2026-07-28"], capabilities: { tools: {}, ...(availableEvents ? { events: {} } : {}) } }; break;
          case "tools/list": result = await listTools(); break;
          case "tools/call": result = await callTool(CallToolRequestSchema.parse(envelope.data)); break;
          case "events/list":
            if (!availableEvents) { fail(-32601, "Events are unavailable."); return; }
            if (params.cursor != null) { fail(-32602, "Invalid event catalog cursor."); return; }
            result = { events: availableEvents.definitions }; break;
          case "events/subscribe": {
            if (!availableEvents) { fail(-32601, "Events are unavailable."); return; }
            // The broker supplies its original access proof only for hosted subscriptions.
            // It is validated against the selected verified issuer before being retained encrypted.
            const rawAuthority=meta?.["ai.paperclip/cloudAuthority"],authority = cloudEventAuthoritySchema.safeParse(rawAuthority);
            if(rawAuthority!==undefined&&!authority.success)throw new McpEventError(-32602,"Invalid hosted subscription authority.");
            result = await availableEvents.subscribe(principal!, params, authority.success ? authority.data : undefined); break;
          }
          case "events/unsubscribe":
            if (!availableEvents) { fail(-32601, "Events are unavailable."); return; }
            result = await availableEvents.unsubscribe(principal!, params); break;
          default: fail(-32601, "Method not found."); return;
        }
        if (initializedEvents) { res.json({ jsonrpc: "2.0", id: envelope.data.id, result }); return; }
        res.json({ jsonrpc: "2.0", id: envelope.data.id, result: { ...result, resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "paperclip", version: "0.1.0" } } } });
      } catch (error) {
        if (error instanceof McpEventError) fail(error.code, error.message, error.reason ? { reason: error.reason } : undefined);
        else if (error instanceof z.ZodError || error instanceof McpApiError || error instanceof McpOAuthError) fail(-32602, "Invalid arguments or unavailable authority.");
        else fail(-32603, "Paperclip could not complete the request.");
      }
      return;
    }
    const server = new Server({ name: "paperclip", version: "0.1.0" }, { capabilities: { tools: {}, ...(events ? { events: {} } : {}) } });
    server.setRequestHandler(ListToolsRequestSchema, listTools);
    server.setRequestHandler(CallToolRequestSchema, callTool);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  router.use(oauthErrors);
  return router;
}

export function publicMcpManagementRoutes(oauth: PublicMcpOAuth, agentOAuth?: PublicMcpOAuth) {
  const router = Router();
  const requestOAuth = async (id: string, dotOnly = false) => {
    if (agentOAuth && await agentOAuth.ownsRequest(id)) return agentOAuth;
    if (dotOnly) throw new McpOAuthError("invalid_request", "Dot connection request is expired or unavailable.", 404);
    return oauth;
  };
  const deviceOAuth = async (code: string) => agentOAuth && await agentOAuth.ownsDevice(code) ? agentOAuth : oauth;
  const realUser: RequestHandler = (req, _res, next) => {
    if (req.actor.type !== "board" || !req.actor.userId || !["session", "cloud_tenant"].includes(req.actor.source ?? "")) {
      throw new McpOAuthError("access_denied", "Sign in to manage assistant connections.", 401);
    }
    next();
  };
  const sameOrigin: RequestHandler = (req, _res, next) => {
    let origin = "";
    if (typeof req.headers.origin === "string") {
      origin = req.headers.origin;
    } else if (typeof req.headers.referer === "string") {
      try { origin = new URL(req.headers.referer).origin; } catch { origin = ""; }
    }
    if (origin !== oauth.config.origin && origin !== oauth.config.authorizationOrigin) throw new McpOAuthError("access_denied", "Connection changes require the Paperclip browser origin.", 403);
    next();
  };
  router.use(["/mcp", "/dot-mcp"], (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/mcp/device", authRateLimit(), async (req, res) => {
    const code = z.string().regex(/^[A-Za-z0-9 -]{8,12}$/).safeParse(req.query.user_code);
    if (!code.success) throw new McpOAuthError("invalid_request", "Enter the code shown by your assistant.");
    res.json(await (await deviceOAuth(code.data)).describeDevice(code.data, req.actor));
  });
  router.post("/mcp/device/consent", realUser, sameOrigin, authRateLimit(), async (req, res) => {
    const parsed = mcpConsentSchema.extend({ userCode: z.string().regex(/^[A-Za-z0-9 -]{8,12}$/) }).safeParse(req.body);
    if (!parsed.success) throw new McpOAuthError("invalid_request", "Enter your code and choose the requested access.");
    res.json(await (await deviceOAuth(parsed.data.userCode)).consentDevice(parsed.data.userCode, req.actor, parsed.data));
  });
  router.get(["/mcp/requests/:id", "/dot-mcp/requests/:id"], async (req, res) => {
    let setupUrl: string | null = null;
    if (process.env.PAPERCLIP_CLOUD_API_ORIGIN) {
      const base = new URL(process.env.PAPERCLIP_CLOUD_API_ORIGIN);
      if (base.protocol === "https:") setupUrl = new URL("/orgs/new", base).toString();
    }
    res.json(await (await requestOAuth(String(req.params.id), req.path.startsWith("/dot-mcp/"))).describeRequest(String(req.params.id), req.actor, setupUrl));
  });
  router.post(["/mcp/requests/:id/dot-pairing/preview", "/dot-mcp/requests/:id/dot-pairing/preview"], sameOrigin, authRateLimit(), async (req, res) => {
    const parsed = z.object({ pairingCode: z.string().regex(/^[A-Za-z0-9_-]{32}$/) }).strict().safeParse(req.body);
    if (!parsed.success) throw new McpOAuthError("invalid_request", "Enter the one-use code from the agent setup page.");
    res.json(await (await requestOAuth(String(req.params.id), req.path.startsWith("/dot-mcp/"))).describeDotPairing(String(req.params.id), parsed.data.pairingCode));
  });
  router.post(["/mcp/requests/:id/dot-pairing", "/dot-mcp/requests/:id/dot-pairing"], sameOrigin, authRateLimit(), async (req, res) => {
    // The code itself approves the connection, so the service never sees who opened the page.
    if (isCloudSupportSession(req.actor)) throw new McpOAuthError("access_denied", SUPPORT_SESSION_CREDENTIALS_MESSAGE, 403);
    const parsed = z.object({ pairingCode: z.string().regex(/^[A-Za-z0-9_-]{32}$/) }).strict().safeParse(req.body);
    if (!parsed.success) throw new McpOAuthError("invalid_request", "Enter the one-use code from the agent setup page.");
    res.json(await (await requestOAuth(String(req.params.id), req.path.startsWith("/dot-mcp/"))).consentDotPairing(String(req.params.id), parsed.data.pairingCode));
  });
  router.post("/mcp/requests/:id/consent", realUser, sameOrigin, async (req, res) => {
    const parsed = mcpConsentSchema.safeParse(req.body);
    if (!parsed.success) throw new McpOAuthError("invalid_request", "Choose a company and the requested access.");
    res.json(await (await requestOAuth(String(req.params.id))).consent(String(req.params.id), req.actor, parsed.data));
  });
  router.get("/mcp/setup", realUser, async (_req, res) => res.json({
    enabled: await oauth.isEnabled(), serverUrl: oauth.config.resource,
    invitationUrl: mcpSetupUrl(oauth.config.resource), invitation: mcpInvitation(oauth.config.resource),
  }));
  router.get("/mcp/connections", realUser, async (req, res) => res.json(await oauth.listConnections(req.actor.userId!)));
  router.delete("/mcp/connections/:id", realUser, sameOrigin, async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw new McpOAuthError("invalid_request", "Invalid connection ID.");
    await oauth.revokeConnection(String(req.params.id), req.actor.userId!); res.status(204).end();
  });
  router.use(["/mcp", "/dot-mcp"], oauthErrors);
  return router;
}
