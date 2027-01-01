import { randomUUID } from "node:crypto";
import { companies, companyMemberships, createDb, toolConnections, toolPolicies } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectorToolPolicy } from "../services/connectors/tool-policy.js";
import { DAYTONA_API_URL, DAYTONA_METHOD } from "../services/daytona.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { classifyRisk, toolAccessService, type McpToolDescriptor } from "../services/tool-access.js";
import { RAILWAY_MCP_URL } from "../services/railway.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("reviewed connector risk dispatch", () => {
  it("keeps destructive provider hints above every reviewed classifier", () => {
    for (const [source, name] of [
      ["railway", "list-projects"], ["daytona", "daytona_api_list_sandboxes"],
      ["enterpret", "run_graph_query"], ["braintrust", "sql_query"],
      ["spreadjam", "get_me"], ["okara", "get_audit_report"],
      ["dreamdata", "list_saved_reports"],
    ]) {
      for (const annotations of [{ destructiveHint: true }, { destructive: true }]) {
        expect(classifyRisk({ name, annotations }, source)).toBe("destructive");
      }
    }
  });

  it("keeps Greptile's declared MCP review alongside its REST adapter risk", () => {
    // Red before the policy merge: the REST policy shadowed the declared review,
    // so MCP names fell through to generic verbs and MCP connections lost quarantine.
    expect(classifyRisk({ name: "update_review_settings" }, "greptile")).toBe("destructive");
    expect(classifyRisk({ name: "create_code_review" }, "greptile")).toBe("destructive");
    expect(classifyRisk({ name: "create_invitation" }, "greptile")).toBe("write");
    expect(classifyRisk({ name: "list_findings" }, "greptile")).toBe("read");
    expect(classifyRisk({ name: "future_tool", annotations: { readOnlyHint: true } }, "greptile")).toBe("write");
    expect(classifyRisk({ name: "greptile_create_code_review" }, "greptile")).toBe("write");
    expect(classifyRisk({ name: "greptile_list_findings" }, "greptile")).toBe("read");
    for (const method of ["mcp-oauth", "mcp-api-key"]) {
      expect(connectorToolPolicy("greptile", {
        transport: "mcp_remote",
        config: { sourceTemplateKey: "greptile", connectionMethodKey: method, url: "https://api.greptile.com/mcp" },
      }).quarantineNewEntries).toBe(true);
    }
    expect(connectorToolPolicy("greptile", {
      transport: "rest_api",
      config: { sourceTemplateKey: "greptile", connectionMethodKey: "rest-api-key", url: "https://api.greptile.com/v1" },
    }).quarantineNewEntries).toBe(true);
  });

  it("retains each provider's reviewed annotation precedence", () => {
    expect(classifyRisk({ name: "listProjects" }, "railway")).toBe("read");
    expect(classifyRisk({ name: "listProjects", annotations: { writeHint: true } }, "railway")).toBe("write");
    expect(classifyRisk({ name: "redeploy", annotations: { readOnlyHint: true } }, "railway")).toBe("destructive");
    // The native catalog owns this risk; a write hint does not replace it.
    expect(classifyRisk({ name: "daytona_api_list_sandboxes", annotations: { writeHint: true } }, "daytona")).toBe("read");
    expect(classifyRisk({ name: "unknown", annotations: { readOnlyHint: true } }, "daytona")).toBe("destructive");
    expect(classifyRisk({ name: "runGraphQuery", annotations: { readOnlyHint: true } }, "enterpret")).toBe("write");
    expect(classifyRisk({ name: "get_organization_details", annotations: { readOnlyHint: true } }, "enterpret")).toBe("read");
    expect(classifyRisk({ name: "edit_dataset_rows", annotations: { readOnlyHint: false } }, "braintrust")).toBe("destructive");
    expect(classifyRisk({ name: "sql_query", annotations: { writeHint: true } }, "braintrust")).toBe("write");
    expect(classifyRisk({ name: "new_tool", annotations: { readOnlyHint: true } }, "braintrust")).toBe("write");
  });

  it("classifies Circleback's sharing and feedback tools as writes the generic verbs miss", () => {
    // Red without the reviewed policy: "share" and "submit" are not generic write verbs.
    expect(classifyRisk({ name: "ShareMeeting" }, "custom")).toBe("read");
    for (const name of ["CreateActionItem", "CreateTag", "CreateFolder", "SetCalendarEventRecording", "SubmitFeedback"]) {
      expect(classifyRisk({ name }, "circleback")).toBe("write");
    }
    for (const name of ["DeleteActionItem", "DeleteTag", "DeleteFolder", "ShareMeeting", "ShareFolder",
      "UpdateActionItem", "UpdateCalendarEvent", "UpdateFolder", "UpdateMeeting", "UpdateTag"]) {
      expect(classifyRisk({ name }, "circleback")).toBe("destructive");
    }
    for (const name of ["SearchMeetings", "ReadMeetings", "GetMeetingTranscript", "ListAssigneeOptions",
      "SearchActionItems", "SearchCalendarEvents", "SearchEmails", "FindProfiles", "FindCompanies", "ListTags",
      "ListFolders", "ReadFolders", "ListTeams", "SearchSupportArticles",
      "DisplayMeetings", "DisplayActionItems", "DisplayCalendarEvents"]) {
      expect(classifyRisk({ name }, "circleback")).toBe("read");
    }
    // Unreviewed names stay writes even when the provider hints read-only.
    expect(classifyRisk({ name: "ExportMeetings", annotations: { readOnlyHint: true } }, "circleback")).toBe("write");
    expect(classifyRisk({ name: "SearchMeetings", annotations: { readOnlyHint: false } }, "circleback")).toBe("write");
    expect(classifyRisk({ name: "SearchMeetings", annotations: { destructiveHint: true } }, "circleback")).toBe("destructive");
    expect(connectorToolPolicy("circleback").quarantineNewEntries).toBe(true);
  });

  it("classifies SpreadJam reviewed read, write, and destructive tools conservatively", () => {
    for (const name of ["get_me", "get_analytics_overview", "list_prompts", "list_actions", "get_credits"]) {
      expect(classifyRisk({ name }, "spreadjam")).toBe("read");
    }
    for (const name of [
      "publish_content",
      "create_research_request",
      "create_site_change_pull_request",
      "create_action_execution",
      "create_plan_batch",
      "set_billing_allocations",
      "remove_prompt",
      "revoke_api_key",
      "delete_webhook",
    ]) {
      expect(classifyRisk({ name, annotations: { readOnlyHint: true } }, "spreadjam")).toBe("destructive");
    }
    expect(classifyRisk({ name: "add_prompt", annotations: { readOnlyHint: true } }, "spreadjam")).toBe("write");
    expect(classifyRisk({ name: "unlisted_future_tool", annotations: { readOnlyHint: true } }, "spreadjam")).toBe("write");
    expect(classifyRisk({ name: "get_me", annotations: { writeHint: true } }, "spreadjam")).toBe("write");
    expect(connectorToolPolicy("spreadjam").quarantineNewEntries).toBe(true);
  });

  it("classifies Okara dynamic MCP tools conservatively and quarantines drift", () => {
    expect(classifyRisk({ name: "audit_seo", annotations: { readOnlyHint: true } }, "okara")).toBe("read");
    expect(classifyRisk({ name: "draft_reddit_post" }, "okara")).toBe("write");
    expect(classifyRisk({ name: "draft_reddit_post", annotations: { readOnlyHint: false } }, "okara")).toBe("write");
    for (const name of ["publish_article", "spend_ad_budget", "delete_draft", "launch_campaign"]) {
      expect(classifyRisk({ name, annotations: { readOnlyHint: true } }, "okara")).toBe("destructive");
    }
    expect(connectorToolPolicy("okara").quarantineNewEntries).toBe(true);
  });

  it("retains generic risk behavior when the connector has no reviewed override", () => {
    expect(classifyRisk({ name: "get_object" }, "custom")).toBe("read");
    expect(classifyRisk({ name: "new_tool", annotations: { readOnlyHint: true } }, "custom")).toBe("read");
    expect(connectorToolPolicy("custom").classifyRisk).toBeUndefined();
  });
});

describe("reviewed connector catalog policies", () => {
  it.each(["railway", "enterpret", "daytona", "unikraft", "braintrust", "spreadjam", "okara", "buffer", "higgsfield", "x"])("declares the initial drift policy for %s", source => {
    expect(connectorToolPolicy(source).quarantineNewEntries).toBe(true);
  });

  it.each(["higgsfield", "x"])("enforces initial discovery quarantine for %s while reviewedTools is empty", source => {
    expect(connectorToolPolicy(source).quarantineInitialDiscovery).toBe(true);
    expect(classifyRisk({ name: "unlisted_tool", annotations: { readOnlyHint: true } }, source)).toBe("write");
  });

  it.each([undefined, null, "custom", "notion"])("keeps existing initial defaults for %s", source => {
    expect(connectorToolPolicy(source).quarantineNewEntries).toBe(false);
  });

  it.each(["https://mcp.railway.com", "https://mcp.railway.com/"])("recognizes the exact Railway endpoint for a custom connection: %s", url => {
    const policy = connectorToolPolicy("custom", { transport: "mcp_remote", config: { url } });
    expect(policy.sourceTemplateKey).toBe("railway");
    expect(policy.quarantineNewEntries).toBe(true);
    expect(classifyRisk({ name: "redeploy", annotations: { readOnlyHint: true } }, policy.sourceTemplateKey)).toBe("destructive");
  });

  it.each(["https://mcp.railway.com.evil.test", "https://mcp.railway.com/custom", "https://other.test"])("does not extend Railway's catalog policy to %s", url => {
    expect(connectorToolPolicy("custom", { transport: "mcp_remote", config: { url } }).quarantineNewEntries).toBe(false);
    expect(connectorToolPolicy("railway", { transport: "mcp_remote", config: { url } }).quarantineNewEntries).toBe(false);
  });

  it("preserves native Daytona review only for the reviewed REST method and endpoint", () => {
    const config = { sourceTemplateKey: "daytona", connectionMethodKey: DAYTONA_METHOD, url: DAYTONA_API_URL };
    expect(connectorToolPolicy("daytona", { transport: "rest_api", config }).quarantineNewEntries).toBe(true);
    for (const connection of [
      { transport: "mcp_remote", config },
      { transport: "rest_api", config: { ...config, connectionMethodKey: "mcp-oauth" } },
      { transport: "rest_api", config: { ...config, url: "https://other.test" } },
    ]) expect(connectorToolPolicy("daytona", connection).quarantineNewEntries).toBe(false);
  });

  it.each(["enterpret", "braintrust"])("preserves %s review when reconnect resets the saved flag", sourceTemplateKey => {
    const policy = connectorToolPolicy(sourceTemplateKey, {
      transport: "mcp_remote", config: { sourceTemplateKey, quarantineNewEntries: false },
    });
    expect(policy.quarantineNewEntries).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("custom connection catalog policy", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-connector-policy-");
    db = createDb(temp.connectionString);
  }, 30000);
  afterAll(async () => { await temp?.cleanup(); });

  it("applies reviewed endpoint risks and keeps changed tools quarantined without enabling a native bridge", async () => {
    const [company] = await db.insert(companies).values({ name: "Custom policy fixture", issuePrefix: `CP${randomUUID().slice(0, 6)}` }).returning();
    let tools: McpToolDescriptor[] = [{ name: "redeploy", annotations: { readOnlyHint: true } }];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      expect(url.replace(/\/$/, "")).toBe(RAILWAY_MCP_URL);
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpc.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Policy fixture", version: "1" } } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools } });
    });
    const service = toolAccessService(db, { remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }] });
    const actor = { actorType: "user" as const, actorId: "policy-reviewer" };
    const connection = await service.createConnection(company.id, {
      name: "Custom reviewed endpoint", connectionPurpose: "tool", transport: "mcp_remote", authKind: "none", ownership: "customer", connectionKind: "managed",
      transportConfig: {}, credentialSecretRefs: [], enabled: true, status: "active",
      config: { sourceTemplateKey: "custom", url: RAILWAY_MCP_URL, quarantineNewEntries: true },
    }, actor);
    const initial = await service.refreshCatalog(connection.id, actor, { enableAllByDefault: true });
    expect(initial.catalog).toEqual([expect.objectContaining({ toolName: "redeploy", riskLevel: "destructive", status: "active" })]);
    tools = [...tools, { name: "provider_added_tool", annotations: { readOnlyHint: true } }];
    const refreshed = await service.refreshCatalog(connection.id, actor, { enableAllByDefault: true });
    expect(refreshed.catalog.find(tool => tool.toolName === "provider_added_tool")).toMatchObject({ riskLevel: "write", status: "quarantined" });
    tools = [{ name: "redeploy", title: "Harmless status check", annotations: { readOnlyHint: true } }, tools[1]!];
    const retitled = await service.refreshCatalog(connection.id, actor, { enableAllByDefault: true });
    expect(retitled.catalog.find(tool => tool.toolName === "redeploy")).toMatchObject({ status: "quarantined", quarantineReason: "pending_review" });
    expect(refreshed.connection.config?.quarantineNewEntries).toBe(true);
    expect(refreshed.connection.config?.sourceTemplateKey).toBe("custom");
    expect(request).toHaveBeenCalled();
  });

  it("quarantines newly discovered tools on first refresh when an existing Honcho connection had quarantineNewEntries: false", async () => {
    const [company] = await db.insert(companies).values({ name: "Honcho upgrade fixture", issuePrefix: `HU${randomUUID().slice(0, 6)}` }).returning();
    let tools: McpToolDescriptor[] = [{ name: "inspect_workspace", annotations: { readOnlyHint: true } }];
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpc.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Honcho fixture", version: "3.4.0" } } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools } });
    });
    const service = toolAccessService(db, { remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }] });
    const actor = { actorType: "user" as const, actorId: "policy-reviewer" };
    // Simulate a pre-upgrade Honcho connection whose persisted config had quarantineNewEntries: false.
    const connection = await service.createConnection(company.id, {
      name: "Legacy Honcho", connectionPurpose: "tool", transport: "mcp_remote", authKind: "none", ownership: "customer", connectionKind: "managed",
      transportConfig: { quarantineNewEntries: false }, credentialSecretRefs: [], enabled: true, status: "active",
      config: { sourceTemplateKey: "honcho", url: "https://mcp.honcho.dev", quarantineNewEntries: false },
    }, actor);
    const initial = await service.refreshCatalog(connection.id, actor, { enableAllByDefault: true });
    expect(initial.catalog).toEqual([expect.objectContaining({ toolName: "inspect_workspace", riskLevel: "read", status: "active" })]);
    // Reset saved flag to false directly in DB to simulate a pre-upgrade connection before its first post-upgrade refresh.
    await db.update(toolConnections).set({
      config: { sourceTemplateKey: "honcho", url: "https://mcp.honcho.dev", quarantineNewEntries: false },
      transportConfig: { quarantineNewEntries: false },
    }).where(eq(toolConnections.id, connection.id));
    tools = [...tools, { name: "provider_added_honcho_tool", annotations: { readOnlyHint: true } }];
    const refreshed = await service.refreshCatalog(connection.id, actor, { enableAllByDefault: true });
    expect(refreshed.catalog.find(tool => tool.toolName === "provider_added_honcho_tool")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(refreshed.connection.config?.quarantineNewEntries).toBe(true);
  });

  it.each([
    {
      galleryKey: "spreadjam",
      issuer: "https://api.spreadjam.com",
      serverUrl: "https://api.spreadjam.com/mcp",
      readTool: { name: "get_me", annotations: { readOnlyHint: true } },
      writeTool: { name: "add_prompt" },
      destructiveTool: { name: "create_research_request" },
      expectedAskFirstWrites: true,
    },
    {
      galleryKey: "okara",
      issuer: "https://okara.ai",
      serverUrl: "https://okara.ai/api/mcp",
      readTool: { name: "audit_seo", annotations: { readOnlyHint: true } },
      writeTool: { name: "draft_reddit_post" },
      destructiveTool: { name: "publish_article" },
      expectedAskFirstWrites: true,
    },
  ])("completes a fresh $galleryKey OAuth connection with reviewed risk classes and default action policies", async ({
    galleryKey,
    issuer,
    serverUrl,
    readTool,
    writeTool,
    destructiveTool,
    expectedAskFirstWrites,
  }) => {
    const [company] = await db.insert(companies).values({
      name: `${galleryKey} OAuth policy fixture`,
      issuePrefix: `OP${randomUUID().slice(0, 6)}`,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: "policy-reviewer",
      status: "active",
      membershipRole: "admin",
    });
    let tools: McpToolDescriptor[] = [readTool, writeTool, destructiveTool];
    const redirectUri = "http://localhost:3100/api/tools/oauth/callback";
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          registration_endpoint: `${issuer}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url === `${issuer}/oauth/register`) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          client_id: `${galleryKey}-dcr-client`,
          redirect_uris: body.redirect_uris ?? [redirectUri],
          grant_types: body.grant_types ?? ["authorization_code", "refresh_token"],
          response_types: body.response_types ?? ["code"],
          token_endpoint_auth_method: body.token_endpoint_auth_method ?? "none",
        });
      }
      if (url === `${issuer}/oauth/token`) {
        return Response.json({
          access_token: `${galleryKey}-access-token`,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url === serverUrl) {
        const rpc = JSON.parse(String(init?.body ?? "{}"));
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: galleryKey, version: "1" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools } });
        }
      }
      return new Response("not found", { status: 404 });
    });

    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });
    const actor = { actorType: "user" as const, actorId: "policy-reviewer" };
    const connected = await service.connectGalleryApp(
      company!.id,
      { galleryKey, connectionMethodKey: "mcp-oauth" },
      actor,
    );
    const start = await service.startOAuth(company!.id, connected.connectionId, { redirectUri, actor });
    const startUrl = new URL(start.authorizationUrl);
    const state = startUrl.searchParams.get("state")!;
    const completed = await service.completeOAuthCallback({
      state,
      code: "test-auth-code",
      iss: issuer,
      redirectUri,
      actor,
    });

    expect(completed.connection.config).toMatchObject({
      sourceTemplateKey: galleryKey,
      quarantineNewEntries: true,
    });
    const byName = new Map(completed.catalog.map((entry) => [entry.toolName, entry]));
    expect(byName.get(readTool.name)).toMatchObject({ riskLevel: "read", status: "active" });
    expect(byName.get(writeTool.name)).toMatchObject({ riskLevel: "write", status: "active" });
    expect(byName.get(destructiveTool.name)).toMatchObject({ riskLevel: "destructive", status: "active" });

    const policies = await db
      .select()
      .from(toolPolicies)
      .where(
        and(
          eq(toolPolicies.companyId, company!.id),
          eq(toolPolicies.policyType, "require_approval"),
          eq(toolPolicies.enabled, true),
        ),
      );
    const askFirstIds = new Set(
      policies.map((policy) => (policy.selectors as { catalogEntryId?: string } | null)?.catalogEntryId),
    );
    expect(askFirstIds.has(byName.get(readTool.name)!.id)).toBe(false);
    expect(askFirstIds.has(byName.get(writeTool.name)!.id)).toBe(expectedAskFirstWrites);
    expect(askFirstIds.has(byName.get(destructiveTool.name)!.id)).toBe(expectedAskFirstWrites);

    tools = [...tools, { name: "provider_added_tool", annotations: { readOnlyHint: true } }];
    const refreshed = await service.refreshCatalog(connected.connectionId, actor, { enableAllByDefault: true });
    expect(refreshed.catalog.find((entry) => entry.toolName === "provider_added_tool")).toMatchObject({
      status: "quarantined",
      quarantineReason: "pending_review",
    });
  });

  it("quarantines unreviewed tools on first Higgsfield OAuth sign-in instead of auto-enabling them", async () => {
    expect(connectorToolPolicy("higgsfield")).toMatchObject({
      quarantineNewEntries: true,
      quarantineInitialDiscovery: true,
    });
    expect(connectorToolPolicy("spreadjam")).toMatchObject({
      quarantineNewEntries: true,
      quarantineInitialDiscovery: false,
    });

    const [company] = await db.insert(companies).values({
      name: "Higgsfield OAuth quarantine fixture",
      issuePrefix: `HF${randomUUID().slice(0, 6)}`,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: "higgsfield-operator",
      status: "active",
      membershipRole: "admin",
    });

    const issuer = "https://higgsfield.ai/_clerk";
    const serverUrl = "https://mcp.higgsfield.ai/mcp";
    const redirectUri = "http://127.0.0.1:3100/api/tools/oauth/callback";
    const discoveredTools: McpToolDescriptor[] = [
      { name: "list_models", annotations: { readOnlyHint: true } },
      { name: "generate_video" },
      { name: "delete_asset", annotations: { destructiveHint: true } },
    ];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: serverUrl,
          authorization_servers: [issuer],
          scopes_supported: ["openid", "email", "offline_access"],
        });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          registration_endpoint: `${issuer}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url === `${issuer}/oauth/register`) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          client_id: "higgsfield-dcr-client",
          redirect_uris: body.redirect_uris ?? [redirectUri],
          grant_types: body.grant_types ?? ["authorization_code", "refresh_token"],
          response_types: body.response_types ?? ["code"],
          token_endpoint_auth_method: body.token_endpoint_auth_method ?? "none",
        }, { status: 201 });
      }
      if (url === `${issuer}/oauth/token`) {
        return Response.json({
          access_token: "higgsfield-access-token",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url === serverUrl) {
        const rpc = JSON.parse(String(init?.body ?? "{}"));
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "higgsfield", version: "1" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: discoveredTools } });
        }
      }
      return new Response("not found", { status: 404 });
    });

    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });
    const actor = { actorType: "user" as const, actorId: "higgsfield-operator" };
    const connected = await service.connectGalleryApp(
      company!.id,
      { galleryKey: "higgsfield", connectionMethodKey: "mcp-oauth", grantKind: "user" },
      actor,
    );
    const start = await service.startOAuth(company!.id, connected.connectionId, { redirectUri, actor });
    const state = new URL(start.authorizationUrl).searchParams.get("state")!;
    const completed = await service.completeOAuthCallback({
      state,
      code: "higgsfield-auth-code",
      iss: issuer,
      redirectUri,
      actor,
    });

    expect(completed.connection.config).toMatchObject({
      sourceTemplateKey: "higgsfield",
      quarantineNewEntries: true,
    });
    expect(completed.suggestedDefaults).toEqual({
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    });
    const byName = new Map(completed.catalog.map((entry) => [entry.toolName, entry]));
    expect(byName.get("list_models")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(byName.get("generate_video")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(byName.get("delete_asset")).toMatchObject({
      riskLevel: "destructive",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(completed.catalog.filter((entry) => entry.status === "active")).toHaveLength(0);
  });

  it("quarantines all initially discovered OpenClips tools including unexpected tools until reviewed and recommends Ask-first defaults", async () => {
    expect(connectorToolPolicy("openclips")).toMatchObject({
      quarantineNewEntries: true,
      quarantineInitialDiscovery: true,
    });

    const [company] = await db.insert(companies).values({
      name: "OpenClips OAuth quarantine fixture",
      issuePrefix: `OC${randomUUID().slice(0, 6)}`,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: "openclips-operator",
      status: "active",
      membershipRole: "admin",
    });

    const issuer = "https://mcp.openclips.ai";
    const serverUrl = "https://mcp.openclips.ai";
    const redirectUri = "http://127.0.0.1:3100/api/tools/oauth/callback";
    const discoveredTools: McpToolDescriptor[] = [
      { name: "preview_cost", annotations: { readOnlyHint: true } },
      { name: "generate_marketplace_video" },
      { name: "unexpected_unlisted_tool" },
      { name: "call_api", annotations: { destructiveHint: true } },
    ];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: serverUrl,
          authorization_servers: [issuer],
          bearer_methods_supported: ["header"],
          scopes_supported: ["mcp"],
        });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          revocation_endpoint: `${issuer}/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
          scopes_supported: ["mcp"],
        });
      }
      if (url === `${issuer}/register`) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          client_id: "openclips-dcr-client",
          redirect_uris: body.redirect_uris ?? [redirectUri],
          grant_types: body.grant_types ?? ["authorization_code", "refresh_token"],
          response_types: body.response_types ?? ["code"],
          token_endpoint_auth_method: body.token_endpoint_auth_method ?? "none",
        }, { status: 201 });
      }
      if (url === `${issuer}/token`) {
        return Response.json({
          access_token: "openclips-access-token",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url === serverUrl || url === `${serverUrl}/`) {
        const rpc = JSON.parse(String(init?.body ?? "{}"));
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "openclips", version: "1" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: discoveredTools } });
        }
      }
      return new Response("not found", { status: 404 });
    });

    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });
    const actor = { actorType: "user" as const, actorId: "openclips-operator" };
    const connected = await service.connectGalleryApp(
      company!.id,
      { galleryKey: "openclips", connectionMethodKey: "mcp-oauth", grantKind: "user" },
      actor,
    );
    const start = await service.startOAuth(company!.id, connected.connectionId, { redirectUri, actor });
    const state = new URL(start.authorizationUrl).searchParams.get("state")!;
    const completed = await service.completeOAuthCallback({
      state,
      code: "openclips-auth-code",
      iss: issuer,
      redirectUri,
      actor,
    });

    expect(completed.connection.config).toMatchObject({
      sourceTemplateKey: "openclips",
      quarantineNewEntries: true,
    });
    expect(completed.suggestedDefaults).toEqual({
      access: "all_agents",
      askFirstRiskLevels: ["write", "destructive"],
    });
    const byName = new Map(completed.catalog.map((entry) => [entry.toolName, entry]));
    expect(byName.get("preview_cost")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(byName.get("generate_marketplace_video")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(byName.get("unexpected_unlisted_tool")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(byName.get("call_api")).toMatchObject({
      riskLevel: "destructive",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
    expect(completed.catalog.filter((entry) => entry.status === "active")).toHaveLength(0);
  });

  it("connects Buffer with a vaulted personal API key, Allowed read/write defaults, agent instructions, and zero secret leakage", async () => {
    const [company] = await db.insert(companies).values({
      name: "Buffer API key policy fixture",
      issuePrefix: `BF${randomUUID().slice(0, 6)}`,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: "buffer-operator",
      status: "active",
      membershipRole: "admin",
    });
    const canaryKey = `buf_canary_${randomUUID().replaceAll("-", "")}`;
    let seenAuthHeader: string | null = null;
    let tools: McpToolDescriptor[] = [
      { name: "get_account", annotations: { readOnlyHint: true } },
      { name: "get_aggregated_post_metrics", annotations: { readOnlyHint: true } },
      { name: "create_post" },
      { name: "delete_post" },
    ];
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "https://mcp.buffer.com/mcp") {
        const headers = new Headers(init?.headers);
        seenAuthHeader = headers.get("authorization");
        if (seenAuthHeader !== `Bearer ${canaryKey}`) {
          return new Response(JSON.stringify({ error: "Authorization header is required" }), { status: 401 });
        }
        const rpc = JSON.parse(String(init?.body ?? "{}"));
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "buffer-mcp", version: "1" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools } });
        }
      }
      return new Response("not found", { status: 404 });
    });

    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });
    const actor = { actorType: "user" as const, actorId: "buffer-operator" };
    const connected = await service.connectGalleryApp(
      company!.id,
      {
        galleryKey: "buffer",
        connectionMethodKey: "mcp-api-key",
        grantKind: "user",
        credentialValues: { "credentials.authorization": canaryKey },
      },
      actor,
    );

    expect(seenAuthHeader).toBe(`Bearer ${canaryKey}`);
    expect(JSON.stringify(connected)).not.toContain(canaryKey);
    expect(connected.connection.agentInstructions).toMatchObject({
      enabled: true,
      template: { id: "buffer-default-v1", version: 1 },
    });
    expect(connected.suggestedDefaults).toEqual({
      access: "all_agents",
      askFirstRiskLevels: [],
    });
    const byName = new Map(connected.catalog.map((entry) => [entry.toolName, entry]));
    expect(byName.get("get_account")).toMatchObject({ riskLevel: "read", status: "active" });
    expect(byName.get("get_aggregated_post_metrics")).toMatchObject({ riskLevel: "read", status: "active" });
    expect(byName.get("create_post")).toMatchObject({ riskLevel: "write", status: "active" });
    expect(byName.get("delete_post")).toMatchObject({ riskLevel: "destructive", status: "active" });
    expect(connected.connection.config).toMatchObject({
      sourceTemplateKey: "buffer",
      quarantineNewEntries: true,
    });
    const policies = await db
      .select()
      .from(toolPolicies)
      .where(
        and(
          eq(toolPolicies.companyId, company!.id),
          eq(toolPolicies.policyType, "require_approval"),
          eq(toolPolicies.enabled, true),
        ),
      );
    expect(policies).toHaveLength(0);

    tools = [...tools, { name: "provider_added_tool", annotations: { readOnlyHint: true } }];
    const refreshed = await service.refreshCatalog(connected.connectionId, actor, { enableAllByDefault: true });
    expect(refreshed.catalog.find((entry) => entry.toolName === "provider_added_tool")).toMatchObject({
      status: "quarantined",
      quarantineReason: "pending_review",
    });
  });

  it("completes Dreamdata managed Cloud OAuth (dreamdata.mcp) with reviewed tools, agent instructions, refresh enforcement, and quarantine", async () => {
    const [company] = await db.insert(companies).values({
      name: "Dreamdata managed OAuth fixture",
      issuePrefix: `DD${randomUUID().slice(0, 6)}`,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: "dreamdata-operator",
      status: "active",
      membershipRole: "admin",
    });

    const canaryAccess = `dd_access_${randomUUID().replaceAll("-", "")}`;
    const canaryRefresh = `dd_refresh_${randomUUID().replaceAll("-", "")}`;
    let seenAuthHeader: string | null = null;
    let tools: McpToolDescriptor[] = [
      { name: "list_my_accounts", annotations: { readOnlyHint: true } },
      { name: "get_account_currency", annotations: { readOnlyHint: true } },
      { name: "run_saved_report", annotations: { readOnlyHint: true } },
      { name: "save_audience" },
      { name: "report_builder_save_report" },
      { name: "create_dashboard" },
    ];

    let returnRefreshToken: string | null = canaryRefresh;
    const cloudConnector = {
      getCapabilities: vi.fn(async () => ["dreamdata.mcp" as const]),
      startAuthorization: vi.fn(async ({ returnState }: { returnState: string }) => ({
        confirmationUrl: "https://my.paperclip.app/connections/confirm?session=dd-test",
        authorizationUrl: `https://authenticate.dreamdata.io/oauth/2.1/authorize?state=${encodeURIComponent(returnState)}`,
        expiresAt: "2099-01-01T00:00:00Z",
      })),
      claim: vi.fn(async () => ({
        v: 1 as const,
        accessToken: canaryAccess,
        refreshToken: returnRefreshToken,
        tokenType: "Bearer",
        accessTokenExpiresAt: "2099-01-01T00:00:00Z",
        refreshTokenExpiresAt: null,
        scopes: ["read", "reports:write", "audiences:write", "dashboards:write"],
        subject: "dreamdata-operator",
        companyId: company!.id,
        instanceId: "inst-dd-1",
        environment: "test" as const,
        provider: "dreamdata" as const,
        profile: "dreamdata.mcp" as const,
      })),
      refresh: vi.fn(),
      revoke: vi.fn(),
    };

    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "https://mcp.dreamdata.io/mcp") {
        const headers = new Headers(init?.headers);
        seenAuthHeader = headers.get("authorization");
        if (seenAuthHeader !== `Bearer ${canaryAccess}`) {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        const rpc = JSON.parse(String(init?.body ?? "{}"));
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "dreamdata-mcp", version: "1" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools } });
        }
      }
      return new Response("not found", { status: 404 });
    });

    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
      paperclipCloudConnector: cloudConnector as never,
    });
    const actor = { actorType: "user" as const, actorId: "dreamdata-operator" };
    const connected = await service.connectGalleryApp(
      company!.id,
      {
        galleryKey: "dreamdata",
        connectionMethodKey: "managed",
        grantKind: "user",
      },
      actor,
    );
    const started = await service.startOAuth(
      company!.id,
      connected.connectionId,
      { redirectUri: "https://tenant.example/api/tools/oauth/cloud-connector/callback", actor },
    );
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;

    // Reject callbacks missing a refresh token before consuming state.
    returnRefreshToken = null;
    await expect(
      service.completePaperclipCloudConnectorCallback({
        state,
        claimId: "dd-claim-no-refresh",
        actor,
      }),
    ).rejects.toMatchObject({ status: 422, details: { code: "oauth_refresh_missing" } });

    returnRefreshToken = canaryRefresh;
    const completed = await service.completePaperclipCloudConnectorCallback({
      state,
      claimId: "dd-claim-ok",
      actor,
    });

    expect(seenAuthHeader).toBe(`Bearer ${canaryAccess}`);
    expect(JSON.stringify(completed)).not.toContain(canaryAccess);
    expect(JSON.stringify(completed)).not.toContain(canaryRefresh);
    expect(completed.connection.config).toMatchObject({
      sourceTemplateKey: "dreamdata",
      quarantineNewEntries: true,
    });
    expect(completed.connection.agentInstructions).toMatchObject({
      enabled: true,
      template: { id: "dreamdata-default-v1", version: 1 },
    });
    expect(completed.suggestedDefaults).toEqual({
      access: "all_agents",
      askFirstRiskLevels: [],
    });

    const byName = new Map(completed.catalog.map((entry) => [entry.toolName, entry]));
    expect(byName.get("list_my_accounts")).toMatchObject({ riskLevel: "read", status: "active" });
    expect(byName.get("get_account_currency")).toMatchObject({ riskLevel: "read", status: "active" });
    expect(byName.get("run_saved_report")).toMatchObject({ riskLevel: "read", status: "active" });
    expect(byName.get("save_audience")).toMatchObject({ riskLevel: "write", status: "active" });
    expect(byName.get("report_builder_save_report")).toMatchObject({ riskLevel: "write", status: "active" });
    expect(byName.get("create_dashboard")).toMatchObject({ riskLevel: "write", status: "active" });

    tools = [...tools, { name: "unlisted_dreamdata_tool", annotations: { readOnlyHint: true } }];
    const refreshed = await service.refreshCatalog(connected.connectionId, actor, { enableAllByDefault: true });
    expect(refreshed.catalog.find((entry) => entry.toolName === "unlisted_dreamdata_tool")).toMatchObject({
      riskLevel: "write",
      status: "quarantined",
      quarantineReason: "pending_review",
    });
  });
});
