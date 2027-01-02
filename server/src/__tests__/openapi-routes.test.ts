import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { LINK_PREVIEW_BATCH_LIMIT, MUSE_ASSET_VERSION, MUSE_TASK_ACCESS_ASSET_VERSION, MUSE_PUBLIC_ROUTES } from "@paperclipai/shared";
import { COMPANY_IMPORT_TRANSFERS_ROUTE_PATH } from "@paperclipai/shared/company-import-transfer";
import { errorHandler } from "../middleware/index.js";
import { buildOpenApiSpec, openApiRoutes, applyPluginSettingsVisibility, buildOpenApiDocument } from "../routes/openapi.js";
import { mcpDiscoveryDocuments } from "../services/public-mcp/discovery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROUTES_DIR = path.resolve(__dirname, "../routes");

const apiPrefixes: Record<string, string> = {
  "access.ts": "/api",
  "activity.ts": "/api",
  "adapters.ts": "/api",
  "agents.ts": "/api",
  "agent-access-members.ts": "/api",
  "agent-project-access.ts": "/api",
  "agent-permission-grants.ts": "/api",
  "agent-interaction-permissions.ts": "/api",
  "agent-commentary.ts": "/api",
  "agent-chat-messages.ts": "/api",
  "agent-avatars.ts": "/api",
  "agent-profile-avatar.ts": "/api",
  "announcements.ts": "/api",
  "ai-connections.ts": "/api",
  "aws-agentcore.ts": "/api",
  "microsoft-foundry.ts": "/api",
  "foundry-mcp.ts": "/api",
  "decision-models.ts": "/api",
  "agent-observability.ts": "/api",
  "fast-responses.ts": "/api",
  "prompt-injection-prevention.ts": "/api",
  "attention.ts": "/api",
  "approvals.ts": "/api",
  "assets.ts": "/api",
  "auth.ts": "/api/auth",
  "browser-use.ts": "/api",
  "mcp-apps.ts": "/api",
  "mcp-skills.ts": "/api",
  "built-in-agents.ts": "/api",
  "chat-channels.ts": "/api",
  "slack-tools.ts": "/api",
  "microsoft-teams-tools.ts": "/api",
  "discord-tools.ts": "/api",
  "telegram-tools.ts": "/api",
  "email.ts": "/api",
  "cloud-inference.ts": "/api",
  "onboarding-telemetry.ts": "/api",
  "customer-success.ts": "/api/customer-success/v1",
  "companies.ts": "/api/companies",
  "company-skills.ts": "/api",
  "company-skill-policy.ts": "/api",
  "computer-file-uploads.ts": "/api",
  "connection-intents.ts": "/api",
  "connection-event-wake.ts": "/",
  "photon-link-previews.ts": "/",
  "ephemeral-enrollment.ts": "/api",
  "costs.ts": "/api",
  "dashboard.ts": "/api",
  "dot-runner.ts": "/api",
  "claude-duet.ts": "/api",
  "muse.ts": "/api",
  "muse-qualification.ts": "/api",
  "grok-bot.ts": "/api",
  "decision-queues.ts": "/api",
  "decisions.ts": "/api",
  "decision-training.ts": "/api",
  "environments.ts": "/api",
  "storage-backends.ts": "/api",
  "execution-workspaces.ts": "/api",
  "task-workspaces.ts": "/api",
  "file-resources.ts": "/api",
  "folders.ts": "/api",
  "goals.ts": "/api",
  "health.ts": "/api/health",
  "headless-channels-schemas.ts": "/api",
  "headless-identity.ts": "/api",
  "headless-queues-events.ts": "/api",
  "ready.ts": "/api/ready",
  "liveness.ts": "/api/liveness",
  "inbox-agent-policy.ts": "/api",
  "inbox-dismissals.ts": "/api",
  "instance-database-backups.ts": "/api",
  "instance-server-metrics.ts": "/api",
  "runtime-perf-diagnostics.ts": "/api",
  "instance-settings.ts": "/api",
  "issues.ts": "/api",
  "issue-document-batch.ts": "/api",
  "issue-tree-control.ts": "/api",
  "llms.ts": "/api",
  "link-previews.ts": "/api",
  "managed-agent-profiles.ts": "/api",
  "onboarding-seed.ts": "/api",
  "onboarding-chat.ts": "/api",
  "openapi.ts": "/api",
  "plugin-ui-static.ts": "/api",
  "plugins.ts": "/api",
  "projects.ts": "/api",
  "primary-agent.ts": "/api",
  "public-mcp.ts": "/api",
  "project-tools.ts": "/api",
  "resource-memberships.ts": "/api",
  "remote-agent-profiles.ts": "/api",
  "routines.ts": "/api",
  "routine-suggestions.ts": "/api",
  "routine-templates.ts": "/api",
  "routine-template-offers.ts": "/api",
  "secrets.ts": "/api",
  "sidebar-badges.ts": "/api",
  "sidebar-preferences.ts": "/api",
  "recent-tasks.ts": "/api",
  "records.ts": "/api",
  "records-document-review.ts": "/api",
  "records-export.ts": "/api",
  "records-history.ts": "/api",
  "records-trust.ts": "/api",
  "coordination.ts": "/api",
  "tailscale-connections.ts": "/api",
  "responsibilities.ts": "/api",
  "responsibility-areas.ts": "/api",
  "responsibility-bars.ts": "/api",
  "responsibility-dashboard.ts": "/api",
  "responsibility-summaries.ts": "/api",
  "responsibility-automation.ts": "/api",
  "responsibility-status-reports.ts": "/api",
  "responsibility-metrics.ts": "/api",
  "responsibility-runs.ts": "/api",
  "teams.ts": "/api",
  "teams-catalog.ts": "/api",
  "tool-access.ts": "/api",
  "voice-sessions.ts": "/api",
  "tool-gateway.ts": "/api",
  "tool-timings.ts": "/api",
  "user-profiles.ts": "/api",
  "workspace-preferences.ts": "/api",
  "workload-identity.ts": "/api",
  "agent-setup-progress.ts": "/api",
};

const ROUTE_LITERAL_PATTERN =
  /router\.(get|head|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;
const ROUTE_ARRAY_PATTERN = /router\.(get|head|post|put|patch|delete)\(\s*\[([^\]]+)\]/g;
const ROUTER_METHOD_PATTERN = /router\.(get|head|post|put|patch|delete)\(/;
const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);
const explicitOpenApiCoverageExclusions = new Set<string>([
  // Serves the board's sandboxed frame host and parser Worker, not API operations.
  "sandboxed-frame.ts",
]);

const explicitOpenApiOperationCoverageExclusions = new Set([
  // Exact Cloud-control signed action; ordinary board/agent credentials cannot invoke it.
  "POST /api/instance/connector-events/wake",
  "POST /api/instance/ephemeral-enrollment/prepare",
  "GET /api/instance/ephemeral-enrollment/eligibility",
  "POST /api/instance/ephemeral-enrollment/migrate",
  // Muse uses its closed, versioned receiver protocol and dedicated credentials,
  // documented in doc/muse-personal-agent.md and the shared protocol contract.
  // Board connection/qualification management remains in this OpenAPI document.
  ...MUSE_PUBLIC_ROUTES.map(route => `${route.method} ${route.path}`),
  // Inspection uses an operator-trusted `inspection.authority.provide` plugin
  // protocol, documented in CUSTOMER-SUCCESS-INSPECTION.md and the shared contract.
  // Ordinary board sessions and agent API keys cannot invoke these endpoints.
  "POST /api/customer-success/v1/read",
  "POST /api/customer-success/v1/read-v2",
  "POST /api/customer-success/v1/read-v3",
  "POST /api/customer-success/v1/run-liveness",
  // OAuth discovery and protocol endpoints have their own metadata contract;
  // browser connection-management operations remain documented in the board API.
  // Markdown rendering of the separately documented assistant setup page.
  "GET /api/mcp/setup.md",
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp/paperclip",
  "GET /.well-known/oauth-protected-resource/mcp/runner",
  "GET /.well-known/oauth-authorization-server",
  "POST /mcp/oauth/register",
  "POST /mcp/oauth/device_authorization",
  "GET /mcp/oauth/authorize",
  "POST /mcp/oauth/token",
  "POST /mcp/oauth/revoke",
  "GET /.well-known/oauth-authorization-server/mcp/runner/oauth",
  "POST /mcp/runner/oauth/register",
  "POST /mcp/runner/oauth/device_authorization",
  "GET /mcp/runner/oauth/authorize",
  "POST /mcp/runner/oauth/token",
  "POST /mcp/runner/oauth/revoke",
  // This endpoint is authenticated by the provider signature rather than by a
  // Paperclip board/agent credential. It intentionally stays out of the public
  // board API document, while this exact exclusion keeps route coverage honest.
  "POST /api/chat-webhooks/agentmail/{publicId}",
  "POST /api/chat-webhooks/{publicId}/{provider}",
  "POST /api/voice-webhooks/{publicId}/events",
  "POST /api/voice-webhooks/{publicId}/tools",
  "GET /p/{token}",
  "GET /p/{token}/card.png",
]);

// The set of contract-first routes whose OpenAPI document leads the mounted
// request handler. The company-and-environment Claude setup-token login routes
// now have request handlers, so the set is empty. A new contract-first route
// belongs here only until its handler lands.
const specOnlyContractFirstRoutes = new Set<string>([]);

function createApp() {
  const app = express();
  app.use("/api", openApiRoutes());
  app.use(errorHandler);
  return app;
}

// Route files may compose paths from shared path constants inside template
// literals; substitute the constants' values before normalizing.
const routePathConstantSubstitutions: Record<string, string> = {
  "${COMPANY_IMPORT_TRANSFERS_ROUTE_PATH}": COMPANY_IMPORT_TRANSFERS_ROUTE_PATH,
};

function normalizeExpressPath(routePath: string) {
  let substituted = routePath;
  for (const [placeholder, value] of Object.entries(
    routePathConstantSubstitutions,
  )) {
    substituted = substituted.split(placeholder).join(value);
  }
  return substituted
    .replace(/\*([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/:([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/\/+/g, "/");
}

function resolveMountedPath(file: string, prefix: string, routePath: string) {
  if (file === "connection-event-wake.ts") return routePath;
  if (file === "photon-link-previews.ts") return routePath;
  if (file === "workload-identity.ts" && routePath.startsWith("/oidc/")) return routePath;
  if ((file === "agent-setup-progress.ts" || file === "foundry-mcp.ts") && routePath.startsWith("/api/")) return routePath;
  if (file === "public-mcp.ts" && (routePath.startsWith("/mcp/oauth/") || routePath.startsWith("/.well-known/"))) return routePath;
  if (
    (file === "chat-channels.ts" || file === "email.ts") &&
    routePath.startsWith("/api/chat-webhooks/")
  ) {
    return routePath;
  }
  if (file === "voice-sessions.ts" && routePath.startsWith("/api/voice-webhooks/")) return routePath;
  if (file === "tool-gateway.ts" && routePath.startsWith("/mcp/gateways/")) {
    return routePath;
  }
  if (
    file === "connection-intents.ts" &&
    (routePath.startsWith("/mcp/") || routePath.startsWith("/runtime-tools/"))
  ) {
    return routePath;
  }
  if ((file === "companies.ts" || file === "health.ts" || file === "liveness.ts" || file === "ready.ts") && routePath === "/") {
    return prefix;
  }
  if (file === "companies.ts" || file === "health.ts") {
    return `${prefix}${routePath}`;
  }
  if (file === "auth.ts") {
    return `${prefix}${routePath === "/" ? "" : routePath}`;
  }
  return `${prefix}${routePath}`;
}

function loadActualRoutes() {
  const routes = new Set<string>();
  const excludedRoutes = new Set<string>();
  const unknownRouteFiles: string[] = [];

  for (const file of fs
    .readdirSync(ROUTES_DIR)
    .filter((entry) => entry.endsWith(".ts"))) {
    if (explicitOpenApiCoverageExclusions.has(file)) continue;
    const prefix = apiPrefixes[file];
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8");
    if (!prefix) {
      if (ROUTER_METHOD_PATTERN.test(source)) {
        unknownRouteFiles.push(file);
      }
      continue;
    }

    for (const match of source.matchAll(ROUTE_LITERAL_PATTERN)) {
      const method = match[1].toUpperCase();
      const routePath = match[2];
      const operation = `${method} ${normalizeExpressPath(resolveMountedPath(file, prefix, routePath))}`;
      if (explicitOpenApiOperationCoverageExclusions.has(operation)) {
        excludedRoutes.add(operation);
      } else {
        routes.add(operation);
      }
    }

    for (const match of source.matchAll(ROUTE_ARRAY_PATTERN)) {
      for (const literal of match[2].matchAll(/["'`]([^"'`]+)["'`]/g)) {
        const operation = `${match[1].toUpperCase()} ${normalizeExpressPath(resolveMountedPath(file, prefix, literal[1]))}`;
        if (explicitOpenApiOperationCoverageExclusions.has(operation)) excludedRoutes.add(operation);
        else routes.add(operation);
      }
    }

    if (file === "public-mcp.ts") {
      // The shared gateway mounts these protocol paths for each OAuth resource.
      if (source.includes("mcpDiscoveryDocuments({") && source.includes("router.get(entry.path,")) {
        for (const entry of mcpDiscoveryDocuments({ origin: "https://example.test",
          authorizationOrigin: "https://example.test", profiles: ["personal-mcp", "dot-mcp"] })) {
          const operation = `GET ${entry.path}`;
          if (explicitOpenApiOperationCoverageExclusions.has(operation)) excludedRoutes.add(operation);
          else routes.add(operation);
        }
      }
      for (const match of source.matchAll(/router\.(get|post)\(oauthPath \+ "([^"]+)"/g)) {
        for (const oauthPath of ["/mcp/oauth", "/mcp/runner/oauth"]) {
          const operation = `${match[1].toUpperCase()} ${oauthPath}${match[2]}`;
          if (explicitOpenApiOperationCoverageExclusions.has(operation)) excludedRoutes.add(operation);
          else routes.add(operation);
        }
      }
    }
    const variablePaths = file === "dot-runner.ts" || file === "claude-duet.ts" ? ["path", "invitePath"]
      : file === "grok-bot.ts" ? ["path"]
      : file === "muse.ts" ? ["path", "invite"]
      : file === "muse-qualification.ts" ? ["path"] : [];
    for (const name of variablePaths) {
      const basePath = new RegExp(`\\b${name}\\s*=\\s*"([^"]+)"`).exec(source)?.[1];
      if (!basePath) throw new Error(`${file} ${name} route prefix is missing`);
      const methods = new RegExp(`router\\.(get|post|put|delete)\\(\\s*${name}(?:\\s*\\+\\s*"([^"]+)")?\\s*,`, "g");
      for (const match of source.matchAll(methods)) {
        routes.add(`${match[1].toUpperCase()} ${normalizeExpressPath(prefix + basePath + (match[2] ?? ""))}`);
      }
    }
    if (file === "muse.ts" && /for\s*\(const route of MUSE_PUBLIC_ROUTES\)/.test(source)) {
      for (const route of MUSE_PUBLIC_ROUTES) excludedRoutes.add(`${route.method} ${route.path}`);
    }

    if (
      file === "companies.ts" &&
      source.includes("router.post(COMPANY_IMPORT_ROUTE_PATH")
    ) {
      routes.add("POST /api/companies/import");
    }
    if (
      file === "companies.ts" &&
      source.includes("router.post(COMPANY_IMPORT_TRANSFERS_ROUTE_PATH")
    ) {
      routes.add(`POST /api/companies${COMPANY_IMPORT_TRANSFERS_ROUTE_PATH}`);
    }
  }

  return {
    routes,
    excludedRoutes,
    unknownRouteFiles: unknownRouteFiles.sort(),
  };
}

function loadSpecRoutes() {
  const spec = buildOpenApiSpec();
  const routes = new Set<string>();

  for (const [routePath, pathItem] of Object.entries<
    Record<string, Record<string, unknown>>
  >(spec.paths ?? {})) {
    for (const method of Object.keys(pathItem)) {
      if (HTTP_METHODS.has(method)) {
        routes.add(`${method.toUpperCase()} ${routePath}`);
      }
    }
  }

  return { spec, routes };
}

describe("openapi routes", () => {
  it("sends a person only to controls that exist for permissions, budget approvals and CLI sign-in", () => {
    const { paths } = buildOpenApiSpec();
    for (const [path, method] of [["/api/companies/{companyId}/members", "get"], ["/api/companies/{companyId}/members/{memberId}/permissions", "patch"]] as const) {
      expect(paths[path][method].description).toContain("no control for a single permission");
      expect(paths[path][method].description).toContain("npx paperclipai member permissions <memberId> --api-base <this Paperclip URL>");
      expect(paths[path][method].description).toContain("replaces every explicit permission");
    }
    expect(paths["/api/companies/{companyId}/members/{memberId}/archive"].post.description).not.toContain("member permissions");
    for (const [path, method] of [["/api/companies/{companyId}/approvals", "get"], ["/api/approvals/{id}", "get"], ["/api/approvals/{id}/approve", "post"], ["/api/approvals/{id}/reject", "post"]] as const) {
      expect(paths[path][method].description).toContain("[Open budgets](/<prefix>/activity/budgets)");
      expect(paths[path][method].description).toContain("raise the budget or run cap, allow unpriced usage, or keep the work paused");
    }
    const signIn: string = paths["/api/cli-auth/challenges"].post.description;
    expect(signIn).toContain("context set --profile <name>");
    expect(signIn.indexOf("context set")).toBeLessThan(signIn.indexOf("auth login"));
  });

  it("documents GitHub toolset expansion and restricts advisory grant changes to board users", () => {
    const { paths } = buildOpenApiSpec();
    const toolsets = paths["/api/tool-connections/{connectionId}/github-toolsets"].patch;
    const advisory = paths["/api/tool-connections/{connectionId}/catalog/{catalogEntryId}/github-advisory-access"];

    expect(toolsets["x-paperclip-connection-management"]).toBe("connections:configure");
    expect(toolsets.requestBody.content["application/json"].schema).toMatchObject({
      required: ["mode", "additionalToolsets"],
      properties: {
        mode: { enum: ["basic", "custom", "all"] },
        additionalToolsets: { items: { enum: expect.arrayContaining(["security_advisories"]) } },
      },
    });
    expect(advisory.get.responses["200"].content["application/json"].schema.properties.grant).toMatchObject({
      type: "object", nullable: true, required: ["mode", "agentId", "repository"],
    });
    expect(advisory.put.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(advisory.put.requestBody.content["application/json"].schema.oneOf[0].properties).toMatchObject({
      mode: { enum: ["off"] },
      agentId: { nullable: true, enum: [null] },
      repository: { nullable: true, enum: [null] },
    });
  });

  it("tells agents what lifecycle controls do to running work and where a person finds them", () => {
    const { paths } = buildOpenApiSpec();
    expect(paths["/api/companies/{companyId}/archive"].post.description).toContain("stops its agents and cancels their queued and running work");
    expect(paths["/api/health/dev-server/restart"].post.description).toContain("No settings page has a restart control");
    expect(paths["/api/routines/{id}"].patch.description).toContain("A task that the routine already started keeps running");
    expect(paths["/api/issues/{id}/tree-holds"].post.description).toContain("list the parent's subtasks");
    for (const path of ["/api/companies/{companyId}/feedback-traces", "/api/issues/{id}/feedback-traces"]) {
      expect(paths[path].get.description).toContain("paperclipai feedback export");
    }
  });

  it("does not tell agents to turn on fast responses in a setting that no longer exists", () => {
    const { description } = buildOpenApiSpec().paths["/api/companies/{companyId}/fast-response"].get;
    expect(description).toContain("/<prefix>/company/settings/connections");
    expect(description).not.toMatch(/instance admin|experimental/i);
  });

  it("describes cached link results with the lookup shape and shared batch bound", () => {
    const paths = buildOpenApiSpec().paths;
    const batch = paths["/api/companies/{companyId}/link-previews/cached"].get;
    expect(batch.description).toContain(`at most ${LINK_PREVIEW_BATCH_LIMIT} URLs`);
    const lookupResult = paths["/api/companies/{companyId}/link-preview"].get.responses[200].content["application/json"].schema;
    expect(batch.responses[200].content["application/json"].schema.properties.results.additionalProperties).toEqual(lookupResult);
    expect(lookupResult.properties).toHaveProperty("preview");
    expect(lookupResult.properties).toHaveProperty("maxAgeMs");
  });
  it("tells agents that unpriced usage in cost reports is unknown cost, not zero", () => {
    const paths = buildOpenApiSpec().paths;
    for (const segment of ["summary", "by-agent", "by-agent-model", "by-project"]) {
      const description = paths[`/api/companies/{companyId}/costs/${segment}`].get.description as string;
      expect(description).toContain("unpricedEventCount is above 0");
      expect(description).toContain("never as $0.00");
      expect(description).toContain("GET /api/companies/{companyId}/heartbeat-runs?agentId=<agentId>");
      expect(description).not.toContain("costs/data-quality");
    }
    expect(paths["/api/companies/{companyId}/costs/window-spend"].get.description).toBeUndefined();
  });

  it("tells agents managed-agent profiles are created with the CLI, not a web page", () => {
    const route = buildOpenApiSpec().paths["/api/companies/{companyId}/managed-agent-profiles"];
    for (const operation of [route.get, route.post]) {
      expect(operation.description).toContain("Users only");
      expect(operation.description).toContain("There is no web page");
    }
    expect(route.post.description).toContain("paperclipai managed-agent setup --company-id <companyId>");
    expect(route.post.description).toContain("--acknowledge-retention");
  });

  it("documents the agent Mine inbox read as a person's inbox that requires their user id", () => {
    const operation = buildOpenApiSpec().paths["/api/agents/me/inbox/mine"].get;
    expect(operation.summary).not.toMatch(/current agent/i);
    expect(operation.description).toContain("/<prefix>/inbox/mine");
    expect(operation.description).toContain("not your own work queue");
    const userId = operation.parameters.find((parameter: { name: string; in: string }) => parameter.name === "userId" && parameter.in === "query");
    expect(userId).toMatchObject({ required: true });
  });

  it("documents the export include body so agents can request projects and skills", () => {
    const spec = buildOpenApiSpec();
    for (const path of ["/api/companies/{companyId}/exports", "/api/companies/{companyId}/exports/preview"]) {
      const operation = spec.paths[path].post;
      const body = operation.requestBody.content["application/json"].schema;
      expect(body.properties.include.properties).toMatchObject({ projects: expect.anything(), skills: expect.anything() });
      expect(operation.description).toMatch(/include\.projects/);
    }
  });
  it("documents the safe company import body so agents can preview and resolve agent name conflicts", () => {
    const spec = buildOpenApiSpec();
    for (const path of ["/api/companies/{companyId}/imports/preview", "/api/companies/{companyId}/imports/apply"]) {
      const operation = spec.paths[path].post;
      const body = operation.requestBody.content["application/json"].schema;
      expect(body.required).toEqual(expect.arrayContaining(["source", "target"]));
      expect(body.properties).toMatchObject({ collisionStrategy: expect.anything(), nameOverrides: expect.anything(), include: expect.anything() });
      expect(operation.description).toMatch(/replace/);
    }
  });
  it("documents generic webhook provenance headers and accepted responses without a provider-specific endpoint", () => {
    const spec = buildOpenApiSpec();
    const operation = spec.paths["/api/routine-triggers/public/{publicId}/fire"].post;
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ in: "header", name: "X-Paperclip-Source-Run-Token", required: false }),
      expect.objectContaining({ in: "header", name: "X-Paperclip-Idempotency-Scope", required: false }),
    ]));
    for (const status of ["202", "400", "401", "404", "409", "415", "422"]) expect(operation.responses).toHaveProperty(status);
    expect(operation.requestBody.content).toHaveProperty("application/json");
    expect(spec.paths).not.toHaveProperty("/api/routine-triggers/public/{publicId}/sentry-run-failures");
  });
  it("documents the agent's setup progress routes as needing the checklist's bearer token", () => {
    const spec = buildOpenApiSpec() as any;
    expect(spec.components.securitySchemes.AgentSetupTokenAuth).toMatchObject({ type: "http", scheme: "bearer" });
    for (const [path, method] of [
      ["/api/agent-setup-progress/{id}/checklist", "put"],
      ["/api/agent-setup-progress/{id}/items/{key}", "post"],
      ["/api/agent-setup-progress/{id}/finish", "post"],
      ["/api/agent-setup-progress/{id}/oauth-client", "post"],
      ["/api/agent-setup-progress/{id}/github-app", "post"],
      ["/api/agent-setup-progress/{id}/discord-bot", "post"],
    ] as const) {
      const operation = spec.paths[path][method];
      expect(operation.security, `${method} ${path}`).toEqual([{ AgentSetupTokenAuth: [] }]);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "setup_token" });
      expect(operation.responses).toHaveProperty("401");
    }
    expect(spec.paths["/api/agent-setup-progress/{id}"].get["x-paperclip-authorization"]).toEqual({ actor: "board" });
  });
  it("documents connected-app skill review as board only and file reads as agent-run only", () => {
    const spec = buildOpenApiSpec() as any;
    const files = spec.paths["/api/agents/me/mcp-skills/{skillId}/files"].get;
    expect(files["x-paperclip-authorization"]).toEqual({ actor: "agent", heartbeatBound: true });
    expect(files.security).not.toContainEqual({ BoardSessionAuth: [] });
    expect(spec.paths["/api/companies/{companyId}/mcp-skills/{skillId}/approve"].post["x-paperclip-authorization"]).toEqual({ actor: "board" });
  });

  it.each(["summary", "tasks"])("documents the compact attention %s contract for board and permitted agent reads", projection => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths[`/api/companies/{companyId}/attention/${projection}`].get;
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    expect(operation.parameters.filter((parameter: { in: string }) => parameter.in === "query").map((parameter: { name: string }) => parameter.name)).toEqual(["userId"]);
    const response = operation.responses["200"].content["application/json"].schema;
    expect(response.properties.totalCount).toMatchObject({ type: "integer", minimum: 0 });
    expect(response.properties.generatedAt).toMatchObject({ format: "date-time" });
    expect(response.properties.items).toBeUndefined();
    expect(response.properties.nextCursor).toBeUndefined();
    if (projection === "tasks") expect(response.properties.taskIds).toMatchObject({ type: "array", items: { type: "string", format: "uuid" } });
    for (const code of ["200", "401", "403"]) expect(operation.responses[code]).toBeDefined();
  });

  // Full chat cohort 4: search_api listed the cancel route as open to agents, so an agent tried it and got 403.
  it("documents question cancellation as board-only and points agents to withdraw", () => {
    const spec = buildOpenApiSpec() as any;
    const cancel = spec.paths["/api/issues/{id}/interactions/{interactionId}/cancel"].post;
    expect(cancel["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(cancel.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(cancel.summary).toContain("POST /api/issues/{id}/interactions/{interactionId}/withdraw");
    expect(spec.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"].post["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
  });

  it("points agents to resolve-from-comment to record a person's decline and keeps withdraw for an obsolete card they created or own the task of", () => {
    const spec = buildOpenApiSpec() as any;
    const interaction = "/api/issues/{id}/interactions/{interactionId}";
    for (const summary of [spec.paths[`${interaction}/cancel`].post.summary, spec.paths[`${interaction}/withdraw`].post.summary]) {
      expect(summary).toContain("only for an obsolete card that the agent created or that is on a task assigned to it");
      expect(summary).toContain(`POST ${interaction}/resolve-from-comment`);
      expect(summary).toContain("when the card's resolver policy allows");
      expect(summary).toContain("to accept or decline a confirmation card on the person's explicit instruction");
      expect(summary).toContain("not for question forms or governed approvals");
    }
    expect(spec.paths[`${interaction}/resolve-from-comment`].post.summary).toContain("including a decline of a card the person created");
  });

  it("documents the owned pending-question read as canonical attention items without client scope overrides", () => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths["/api/issues/{id}/pending-questions"].get;
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.parameters.filter((parameter: { in: string }) => parameter.in === "query")).toEqual([]);
    const response = operation.responses["200"].content["application/json"].schema;
    expect(response).toMatchObject({ type: "array", items: { type: "object", properties: {
      sourceKind: { enum: ["issue_thread_interaction"] },
      detail: { properties: { kind: { enum: ["questions"] } } },
    } } });
    for (const code of ["200", "400", "401", "403", "404"]) expect(operation.responses[code]).toBeDefined();
  });

  it.each([
    ["get", "/api/agents/{id}/runtime-state"],
    ["post", "/api/agents/{id}/runtime-state/reset-session"],
    ["get", "/api/agents/{id}/task-sessions"],
    ["post", "/api/issues/{id}/stalled-review-decision"],
  ])("documents %s %s as board-only", (method, path) => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths[path][method];
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.responses["403"]).toBeDefined();
  });

  it("documents task-tree controls as board-only and names the human page", () => {
    const spec = buildOpenApiSpec() as any;
    const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];
    for (const [path, method] of [
      ["/api/issues/{id}/tree-control/state", "get"],
      ["/api/issues/{id}/tree-control/preview", "post"],
      ["/api/issues/{id}/tree-holds", "get"],
      ["/api/issues/{id}/tree-holds", "post"],
      ["/api/issues/{id}/tree-holds/{holdId}", "get"],
      ["/api/issues/{id}/tree-holds/{holdId}/release", "post"],
    ] as const) {
      const operation = spec.paths[path][method];
      expect(operation.security).toEqual(boardSecurity);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    }
    const create = spec.paths["/api/issues/{id}/tree-holds"].post.description as string;
    expect(create).toContain("Pause subtree");
    expect(create).toContain("/{prefix}/issues/{identifier}");
  });

  it("publishes grant-gated access operations as board_or_agent and keeps member edits board-only", () => {
    const spec = buildOpenApiSpec() as any;
    for (const [path, method, grant] of [
      ["/api/companies/{companyId}/invites", "post", "users:invite"],
      ["/api/companies/{companyId}/invites", "get", "users:invite"],
      ["/api/companies/{companyId}/join-requests", "get", "joins:approve"],
      ["/api/companies/{companyId}/join-requests/{requestId}/approve", "post", "joins:approve"],
      ["/api/companies/{companyId}/join-requests/{requestId}/reject", "post", "joins:approve"],
      ["/api/companies/{companyId}/members", "get", "users:manage_permissions"],
    ] as const) {
      const operation = spec.paths[path][method];
      expect(operation["x-paperclip-authorization"], `${method} ${path}`).toEqual({ actor: "board_or_agent" });
      expect(operation.description).toContain(grant);
    }
    expect(spec.paths["/api/companies/{companyId}/invites"].post.description).toContain("inviteUrl");
    for (const path of [
      "/api/companies/{companyId}/members/{memberId}/permissions",
      "/api/companies/{companyId}/members/{memberId}/role-and-grants",
    ]) {
      expect(spec.paths[path].patch["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(spec.paths[path].patch.description).toContain("/<prefix>/company/settings/members");
    }
    expect(spec.paths["/api/companies/{companyId}/members"].get.description).toContain("/<prefix>/company/settings/members");
  });

  it("says how a person arranges their sidebar and installs a local plugin", () => {
    const paths = buildOpenApiDocument().paths as Record<string, Record<string, { description?: string }>>;
    const sidebar = "/api/companies/{companyId}/sidebar-preferences/me";
    for (const operation of [paths[sidebar].get, paths[sidebar].put, paths[`${sidebar}/pins`].get, paths[`${sidebar}/pins`].put]) {
      expect(operation.description).toContain("/<prefix>/projects");
      expect(operation.description).toContain("is not saved, and has no API operation");
    }
    const install = paths["/api/plugins/install"].post.description;
    expect(install).toContain("/<prefix>/company/settings/instance/plugins");
    expect(install).toContain("paperclipai plugin install --local <absolute path>");
  });

  it("separates a queued message from its task, and names where archived companies and routine firings are found", () => {
    const paths = (buildOpenApiSpec() as any).paths;
    expect(paths["/api/issues/{id}/queued-comments"].get.description).toContain("not a separate task");
    expect(paths["/api/issues/{id}/queued-comments"].get.description).toContain("only this queue shows that it still waits for delivery");
    expect(paths["/api/issues/{id}/queued-comments/{commentId}"].delete.description).toContain("Do not cancel the task instead");
    expect(paths["/api/issues/{id}/cancel"].post.description).toContain("/api/issues/{id}/queued-comments");
    expect(paths["/api/companies/{companyId}/archive"].post.description).toContain("/<prefix>/companies");
    expect(paths["/api/routines/{id}/runs"].get.description).toContain("not an agent run id");
  });

  it("tells agents which page to link for work they report or hand to a person", () => {
    const spec = buildOpenApiSpec() as any;
    for (const [path, method, page] of [
      ["/api/projects/{id}/access-members", "get", "/<prefix>/projects/<projectId>/configuration"],
      ["/api/projects/{id}/access-members", "post", "/<prefix>/projects/<projectId>/configuration"],
      ["/api/projects/{id}/access-members/{memberId}", "delete", "/<prefix>/projects/<projectId>/configuration"],
      ["/api/routines/{id}", "patch", "/<prefix>/routines/<routineId>"],
      ["/api/companies/{companyId}/imports/apply", "post", "/<prefix>/agents/<agentId>"],
      ["/api/agents/me/secrets", "get", "/<prefix>/company/settings/secrets"],
    ] as const) {
      expect(spec.paths[path][method].description, `${method} ${path}`).toContain(page);
    }
    expect(spec.paths["/api/routines/{id}"].patch.description).toContain("agents that report directly to them");
    expect(spec.paths["/api/routines/{id}"].patch.description).toContain("Changing who runs a routine always needs that person to be allowed to assign tasks");
  });

  it("documents owned conversation reads and exact revision access separately", () => {
    const spec = buildOpenApiSpec() as any;
    const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];
    for (const path of [
      "/api/issues/{id}/decision-receipts",
      "/api/issues/{id}/chat-handoffs",
      "/api/companies/{companyId}/attention/history",
    ]) {
      const operation = spec.paths[path].get;
      if (path.endsWith("/history")) {
        expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
      } else {
        expect(operation.security).toEqual(boardSecurity);
        expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      }
      const query = Object.fromEntries(operation.parameters
        .filter((parameter: { in: string }) => parameter.in === "query")
        .map((parameter: { name: string; schema: unknown }) => [parameter.name, parameter.schema]));
      expect(query.cursor).toMatchObject({ type: "string", maxLength: 1000 });
      expect(query.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 100 });
      if (path.endsWith("/history")) {
        expect(query.userId).toMatchObject({ type: "string" });
        expect(query.search).toMatchObject({ maxLength: 200 });
        expect(query.outcome).toMatchObject({ maxLength: 40 });
        expect(query.agentId).toMatchObject({ format: "uuid" });
        expect(query.projectId).toMatchObject({ format: "uuid" });
        expect(query.sort).toMatchObject({ enum: ["newest", "oldest"] });
        expect(query.since).toMatchObject({ format: "date-time" });
      } else {
        expect(Object.keys(query).sort()).toEqual(["cursor", "limit"]);
        expect(operation.responses["404"]).toBeDefined();
      }
      for (const code of ["200", "400", "401", "403"]) {
        expect(operation.responses[code]).toBeDefined();
      }
    }

    const revision = spec.paths["/api/issues/{id}/documents/{key}/revisions/{revisionId}"].get;
    expect(revision.security).toEqual([...boardSecurity, { AgentBearerAuth: [] }]);
    const params = Object.fromEntries(revision.parameters.map(
      (parameter: { name: string; schema: unknown }) => [parameter.name, parameter.schema],
    ));
    expect(params.key).toMatchObject({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9_-]*$" });
    expect(params.revisionId).toMatchObject({ type: "string", format: "uuid" });
    for (const code of ["200", "400", "401", "403", "404"]) {
      expect(revision.responses[code]).toBeDefined();
    }
  });

  it("removes Pipelines, Cases, and Case Workflows discovery while retaining Routines", () => {
    const spec = buildOpenApiSpec() as any;
    const paths = Object.keys(spec.paths);
    expect(paths.filter((path) => /pipelines|review-cases|case-events|\/cases(\/|$)|case-handoffs|\/workflows(\/|$)/.test(path))).toEqual([]);
    expect(spec.paths["/api/routines/{id}/run"].post).toBeDefined();
  });

  it("documents anonymous liveness separately from database readiness", () => {
    const spec = buildOpenApiSpec() as any;
    for (const method of ["get", "head"]) {
      const operation = spec.paths["/api/liveness"][method];
      expect(operation.security).toEqual([]);
      expect(operation.responses[503]).toBeDefined();
    }
    expect(Object.keys(spec.paths["/api/liveness"].get.responses[200].content["application/json"].schema.properties))
      .toEqual(["status", "commit"]);
    expect(spec.paths["/api/health"].get.responses[503]).toBeDefined();
  });
  it("documents only writable agent update fields and lifecycle status requests", () => {
    const document = buildOpenApiSpec() as any;
    const patchOperation = document.paths["/api/agents/{id}"].patch;
    const properties = patchOperation.requestBody.content["application/json"].schema.properties;
    expect(properties).not.toHaveProperty("spentMonthlyCents");
    expect(properties).not.toHaveProperty("instructionsBundle");
    expect(properties.status.enum).toEqual(["paused", "idle", "terminated"]);
    expect(properties).toHaveProperty("name");
    expect(properties).toHaveProperty("budgetMonthlyCents");
    expect(patchOperation.responses["409"]).toBeDefined();
    const createProperties =
      document.paths["/api/companies/{companyId}/agents"].post.requestBody.content["application/json"].schema.properties;
    expect(createProperties).toHaveProperty("instructionsBundle");
  });

  it("documents public Dot pairing capabilities while ordinary consent keeps board authentication", () => {
    const spec = buildOpenApiSpec() as any;
    for (const [method, path] of [
      ["get", "/api/dot-mcp/requests/{id}"],
      ["post", "/api/dot-mcp/requests/{id}/dot-pairing"],
      ["post", "/api/dot-mcp/requests/{id}/dot-pairing/preview"],
    ]) {
      expect(spec.paths[path][method].security).toEqual([]);
      expect(spec.paths[path][method].responses["404"]).toBeDefined();
    }
    expect(spec.paths["/api/mcp/requests/{id}/consent"].post.security).not.toEqual([]);
  });

  it("documents manager-only task privacy hints without protected scope identity", () => {
    const spec = buildOpenApiSpec() as any;
    const operation = spec.paths["/api/issues/{id}/privacy-constraints"].get;
    const schema = operation.responses["200"].content["application/json"].schema;
    expect(schema.properties).toEqual({
      publicBlockedBy: { type: "string", enum: ["parent", "project"], nullable: true },
      leavesPersonalProject: { type: "boolean" },
    });
    expect(schema.required).toEqual(["publicBlockedBy", "leavesPersonalProject"]);
    expect(operation.responses["403"]).toBeDefined();
    expect(operation.responses["404"]).toBeDefined();
  });

  it("documents strict run-attributed feedback and board-or-agent commentary reads", () => {
    const { spec } = loadSpecRoutes();
    const path = spec.paths["/api/companies/{companyId}/agent-commentary"];
    expect(Object.keys(path)).toEqual(["get", "post"]);
    const detail = spec.paths["/api/companies/{companyId}/agent-commentary/{id}"].get;
    for (const read of [path.get, detail]) {
      expect(read.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }, { AgentBearerAuth: [] }]);
      expect(read.responses["403"]).toBeDefined();
      expect(read.responses["404"]).toBeDefined();
    }
    expect(path.get.parameters.map((parameter: { name: string }) => parameter.name)).toEqual(
      expect.arrayContaining(["agentId", "kind", "q", "limit", "offset"]),
    );
    const operation = path.post;
    expect(operation.security).toEqual([{ AgentBearerAuth: [] }]);
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "agent", heartbeatBound: true });
    expect(operation.description).toContain("X-Paperclip-Run-Id");
    const body = operation.requestBody.content["application/json"].schema;
    expect(body.additionalProperties).toBe(false);
    expect(Object.keys(body.properties).sort()).toEqual(["body", "idempotencyKey", "kind"]);
    expect(body.properties.body.maxLength).toBe(524288);
    for (const code of ["200", "201"]) {
      const result = operation.responses[code].content["application/json"].schema;
      expect(result.additionalProperties).toBe(false);
      expect(Object.keys(result.properties).sort()).toEqual(["createdAt", "id", "kind", "replayed"]);
    }
    expect(operation.responses["409"]).toBeDefined();
    expect(operation.responses["503"]).toBeDefined();
  });

  it("documents delegated pool management with revision-checked deletion", () => {
    const { spec } = loadSpecRoutes();
    const pools = spec.paths["/api/companies/{companyId}/ai-connection-pools"];
    const remove = spec.paths["/api/companies/{companyId}/ai-connection-pools/{poolId}"].delete;
    const inspection = spec.paths["/api/companies/{companyId}/ai-connection-pools/{poolId}/inspection"].get;
    for (const operation of [pools.get, pools.post, remove, inspection]) {
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }, { AgentBearerAuth: [] }]);
    }
    expect(remove.requestBody.required).toBe(true);
    expect(remove.requestBody.content["application/json"].schema).toMatchObject({
      required: ["expectedRevision"], additionalProperties: false,
      properties: { expectedRevision: { type: "integer", minimum: 0, exclusiveMinimum: true } },
    });
    expect(Object.keys(remove.responses)).toEqual(expect.arrayContaining(["200", "400", "401", "403", "404", "409"]));
  });

  it("never requires a request body that has no fields, and keeps bodies with fields required", () => {
    const { spec } = loadSpecRoutes();
    const withoutFields: Array<{ operation: string; required: unknown }> = [];
    for (const [routePath, item] of Object.entries<Record<string, any>>(spec.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        const schema = operation?.requestBody?.content?.["application/json"]?.schema;
        if (schema?.type !== "object" || !schema.properties || Object.keys(schema.properties).length > 0 || schema.additionalProperties) continue;
        withoutFields.push({ operation: `${method.toUpperCase()} ${routePath}`, required: operation.requestBody.required });
      }
    }
    expect(withoutFields.map(({ operation }) => operation)).toEqual(expect.arrayContaining([
      "POST /api/issues/{id}/documents/{key}/revisions/{revisionId}/restore",
      "POST /api/routine-triggers/{id}/rotate-secret",
    ]));
    expect(withoutFields.filter(({ required }) => required !== false)).toEqual([]);

    for (const [method, routePath] of [
      ["patch", "/api/issues/{id}"],
      ["post", "/api/companies/{companyId}/folders/ensure-my"],
    ] as const) expect(spec.paths[routePath][method].requestBody.required).toBe(true);
  });

  it("documents masked board-only agent export settings and revision-checked writes", () => {
    const { spec } = loadSpecRoutes();
    const settings = spec.paths["/api/companies/{companyId}/observability"];
    const test = spec.paths["/api/companies/{companyId}/observability/test"].post;
    for (const operation of [settings.get, settings.put, settings.delete, test]) {
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    }
    expect(settings.delete.requestBody.content["application/json"].schema).toMatchObject({ required: ["expectedRevision"], additionalProperties: false });
    expect(test.responses["409"]).toBeDefined();
    expect(JSON.stringify(settings.get.responses)).not.toMatch(/credentialsSecretId|ciphertext|apiKey/);
    expect(test.responses["200"].content["application/json"].schema.properties.source).toMatchObject({ enum: ["control_plane"] });
  });

  it("documents personal board-only announcements and private responses", () => {
    const { spec } = loadSpecRoutes();
    const current = spec.paths["/api/announcements/current"].get;
    const image = spec.paths["/api/announcements/{id}/image"].get;
    const animation = spec.paths["/api/announcements/{id}/animation"].get;
    const dismiss = spec.paths["/api/announcements/{id}/dismiss"].post;
    for (const operation of [current, image, animation, dismiss]) {
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      const success = operation.responses["200"] ?? operation.responses["204"];
      expect(success.headers["Cache-Control"].schema.enum).toEqual(["private, no-store"]);
    }
    expect(current.responses["200"].content["application/json"].schema.nullable).toBe(true);
    expect(Object.keys(image.responses["200"].content)).toEqual(["image/png", "image/jpeg", "image/webp"]);
    expect(dismiss.requestBody.content["application/json"].schema).toMatchObject({
      required: ["companyId"], additionalProperties: false,
    });
    expect(dismiss.description).toContain("viewers may dismiss their own");
  });

  it("tells agents that Agent Chat is always on instead of advertising a retired toggle", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const experimental = res.body.paths["/api/instance/settings/experimental"];
    for (const operation of [experimental.get, experimental.patch]) {
      expect(operation.description).toContain("Agent Chat is always on");
      expect(operation.description).toContain("enableAgentChat is a retired compatibility key");
      expect(operation.description).toContain("tell them it is already on");
    }
  });

  it("names the Experimental settings page where an instance admin turns a feature on", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const experimental = res.body.paths["/api/instance/settings/experimental"];
    for (const operation of [experimental.get, experimental.patch]) {
      expect(operation.description).toContain("[Experimental settings](/<prefix>/company/settings/instance/experimental)");
      expect(operation.description).toContain("Agent credentials cannot read or change these settings");
      expect(operation.description).toContain("Status Cards via enableStatusCards");
    }
  });

  it("names the hosting operator instead of plugin install controls that are hidden", () => {
    const { description } = applyPluginSettingsVisibility(buildOpenApiDocument(), new Set(["instance.plugins"])).paths["/api/plugins/install"].post;
    expect(description).toContain("controlled by the hosting operator");
    expect(description).not.toContain("/instance/plugins");
    expect(description).not.toContain("paperclipai plugin install");
  });

  it("names the hosting operator instead of a hidden Experimental settings page", () => {
    const hidden = applyPluginSettingsVisibility(buildOpenApiDocument(), new Set(["instance.experimental"]));
    const experimental = hidden.paths["/api/instance/settings/experimental"];
    for (const operation of [experimental.get, experimental.patch]) {
      expect(operation.description).toContain("controlled by the hosting operator");
      expect(operation.description).not.toContain("/instance/experimental");
    }
  });

  it("documents exact failed-run selection and durable accepted retry responses", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const wake = res.body.paths["/api/agents/{id}/wakeup"].post;
    expect(
      wake.requestBody.content["application/json"].schema.properties
        .failedRunId,
    ).toMatchObject({ type: "string", format: "uuid" });
    expect(wake.responses["202"]).toBeDefined();
    expect(wake.responses["409"]).toBeDefined();
    expect(wake.description).toContain("durable queued/deferred receipt");
  });
  it("advertises the guarded prepared-task promotion contract to API clients", async () => {
    const res = await request(createApp()).get("/api/openapi.json");
    const patch = res.body.paths["/api/issues/{id}"].patch;
    const [ordinaryUpdate, promotion] = patch.requestBody.content["application/json"].schema.oneOf;
    expect(ordinaryUpdate.properties).not.toHaveProperty("expectedStatusVersion");
    expect(promotion).toMatchObject({
      properties: {
        status: { enum: ["todo"] },
        expectedStatusVersion: { type: "integer", minimum: 0 },
      },
      required: ["status", "expectedStatusVersion"],
      additionalProperties: false,
    });
    expect(patch.responses["409"]).toBeDefined();
    expect(patch.description).toContain("send exactly status=todo and expectedStatusVersion");
  });
  it("serves the generated OpenAPI document", async () => {
    const res = await request(createApp()).get("/api/openapi.json");

    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe("3.0.0");
    expect(res.body.info.title).toBe("Paperclip API");
    expect(res.body.paths["/api/openapi.json"].get.summary).toBe(
      "Get the generated OpenAPI document",
    );
    expect(
      res.body.paths["/api/companies/{companyId}/agents"].get.summary,
    ).toBe("List agents in a company");
    expect(res.body.paths["/api/agents/{id}/keys"].post.summary).toBe(
      "Create an agent API key",
    );
    expect(res.body.components.securitySchemes).toMatchObject({
      BoardSessionAuth: { type: "apiKey", in: "cookie" },
      BoardApiKeyAuth: { type: "http", scheme: "bearer" },
      AgentBearerAuth: { type: "http", scheme: "bearer" },
    });
    expect(res.body.paths["/api/health"].get.security).toEqual([]);
    expect(res.body.paths["/api/mcp/project-tools"].post.security).toEqual([{ AgentRunAuth: [] }]);
    expect(res.body.paths["/api/mcp/project-tools"].post["x-paperclip-authorization"]).toEqual({ actor: "agent", heartbeatBound: true, taskBound: true });
    expect(res.body.paths["/mcp/gateways/{gatewayPublicId}"].post.security).toEqual([]);
    expect(res.body.paths["/api/mcp/gateways/{gatewayPublicId}"]).toBeUndefined();
    expect(res.body.paths["/api/companies"].get.parameters).toContainEqual({
      name: "scope",
      in: "query",
      required: false,
      schema: { type: "string", enum: ["accessible"] },
    });
    expect(res.body.paths["/api/companies"].get.responses["403"]).toBeDefined();
    expect(res.body.paths["/api/companies"].get.responses["400"]).toBeDefined();
    expect(
      res.body.paths["/api/companies"].post.responses["201"],
    ).toBeDefined();
    expect(
      res.body.paths["/api/companies"].post.requestBody.content[
        "application/json"
      ].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
      },
      required: ["name"],
    });
    expect(
      JSON.stringify(res.body.paths["/api/companies"].post.responses),
    ).not.toContain("candidates");
    expect(
      res.body.paths["/api/companies/{companyId}/skills/scan-projects"].post
        .responses["200"].content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        candidates: { type: "array" },
      },
      required: expect.arrayContaining(["candidates"]),
    });
    expect(
      res.body.paths["/api/agents/{id}/keys"].post.requestBody.content[
        "application/json"
      ].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        name: { type: "string" },
      },
    });
    expect(
      res.body.paths["/api/companies/{companyId}/folders"].post.responses[
        "201"
      ],
    ).toBeDefined();
    expect(
      Object.keys(
        res.body.paths[
          "/api/issues/{id}/work-products/{workProductId}/review-document"
        ].post.responses,
      ).sort(),
    ).toEqual(["200", "201", "401", "403", "404", "409", "413", "415", "422"]);
    expect(
      res.body.paths["/api/issues/{id}/interactions/{interactionId}/withdraw"]
        .post.summary,
    ).toMatch(/^Withdraw a pending issue thread interaction\. /);
    const createInteraction =
      res.body.paths["/api/issues/{id}/interactions"].post;
    expect(createInteraction.description).toContain(
      "defaults to canonical `anyone`",
    );
    const createInteractionSchema = JSON.stringify(
      createInteraction.requestBody.content["application/json"].schema,
    );
    for (const resolverPolicy of [
      "anyone",
      "not_creator",
      "human_only",
      "board_or_agents",
      "board_only",
    ]) {
      expect(createInteractionSchema).toContain(`\"${resolverPolicy}\"`);
    }
    expect(
      res.body.paths["/api/companies/{companyId}/folders/items/move"].post
        .summary,
    ).toBe("Move an item into or out of a folder");
    const createQueue =
      res.body.paths["/api/companies/{companyId}/decision-queues"].post;
    expect(createQueue.security).toContainEqual({ AgentBearerAuth: [] });
    expect(createQueue.responses["200"]).toBeDefined();
    expect(createQueue.responses["201"]).toBeDefined();
    expect(
      createQueue.requestBody.content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      properties: {
        key: { type: "string", minLength: 1, maxLength: 80 },
        title: { type: "string", minLength: 1, maxLength: 120 },
      },
      required: ["key", "title"],
    });
    const updateTriage =
      res.body.paths[
        "/api/companies/{companyId}/decision-triage/{sourceKind}/{sourceId}"
      ].put;
    expect(updateTriage.responses["422"]).toBeDefined();
    expect(
      updateTriage.requestBody.content["application/json"].schema.properties,
    ).toMatchObject({
      decideBy: { nullable: true },
      snoozedUntil: { type: "string", format: "date-time", nullable: true },
    });
    expect(
      JSON.stringify(res.body.paths["/api/tool-gateway/tools"].get),
    ).not.toContain("sessionToken");
    expect(
      JSON.stringify(res.body.paths["/api/tool-gateway/tools/call"].post),
    ).not.toContain("sessionToken");
  });

  it("publishes delegated chat configuration and human-only confirmation boundaries", () => {
    const { spec } = loadSpecRoutes();
    const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];
    const operations = [
      ["get", "/api/companies/{companyId}/chat-endpoints"],
      ["post", "/api/companies/{companyId}/chat-endpoints"],
      ["get", "/api/chat-endpoints/{endpointId}"],
      ["get", "/api/chat-endpoints/{endpointId}/github/configuration"],
      ["put", "/api/chat-endpoints/{endpointId}/github/configuration"],
      ["post", "/api/chat-endpoints/{endpointId}/github/verify"],
      ["put", "/api/chat-endpoints/{endpointId}/github/progress"],
      ["get", "/api/chat-endpoints/{endpointId}/github/reviews"],
      ["get", "/api/chat-endpoints/{endpointId}/github/personal-connections"],
      ["post", "/api/chat-endpoints/{endpointId}/github/identity"],
      ["post", "/api/chat-endpoints/{endpointId}/github/people/lookup"],
      ["post", "/api/chat-endpoints/{endpointId}/github/registration"],
      ["post", "/api/chat-endpoints/{endpointId}/github/app"],
      ["post", "/api/chat-endpoints/{endpointId}/github/repositories/refresh"],
      ["patch", "/api/chat-endpoints/{endpointId}"],
      ["post", "/api/chat-endpoints/{endpointId}/setup"],
      ["post", "/api/chat-endpoints/{endpointId}/setup-secret"],
      ["post", "/api/chat-endpoints/{endpointId}/test"],
      ["post", "/api/chat-endpoints/{endpointId}/photon/inspect"],
      ["get", "/api/chat-endpoints/{endpointId}/resources"],
      ["put", "/api/chat-endpoints/{endpointId}/resources"],
      ["get", "/api/chat-endpoints/{endpointId}/principals"],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/principals/{principalId}/link-intent",
      ],
      [
        "delete",
        "/api/chat-endpoints/{endpointId}/principals/{principalId}/link",
      ],
      ["get", "/api/chat-identity-links/preview"],
      ["post", "/api/chat-identity-links/confirm"],
      ["get", "/api/chat-endpoints/{endpointId}/conversations"],
      ["get", "/api/chat-endpoints/{endpointId}/activity"],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/deliveries/{deliveryId}/replay",
      ],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/replay",
      ],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/resolve",
      ],
      ["post", "/api/chat-endpoints/{endpointId}/actions/{actionId}/resolve"],
      [
        "post",
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications",
      ],
      ["get", "/api/issues/{issueId}/chat-binding"],
      [
        "get",
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications/{publicationId}/status",
      ],
    ] as const;

    const humanOnly = new Set([
      "/api/chat-endpoints/{endpointId}/deliveries/{deliveryId}/replay",
      "/api/chat-endpoints/{endpointId}/publications/{publicationId}/replay",
      "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications",
      "/api/chat-endpoints/{endpointId}/github/identity", "/api/chat-identity-links/preview", "/api/chat-identity-links/confirm",
      "/api/chat-endpoints/{endpointId}/publications/{publicationId}/resolve", "/api/chat-endpoints/{endpointId}/actions/{actionId}/resolve",
    ]);
    for (const [method, routePath] of operations) {
      const operation = spec.paths[routePath]?.[method];
      expect(
        operation,
        `${method.toUpperCase()} ${routePath} is documented`,
      ).toBeDefined();
      expect(
        operation.security,
        `${method.toUpperCase()} ${routePath} retains its actor boundary`,
      ).toEqual(humanOnly.has(routePath) ? boardSecurity : [...boardSecurity, { AgentBearerAuth: [] }]);
      expect(operation["x-paperclip-authorization"]).toEqual({
        actor: humanOnly.has(routePath) ? "board" : "board_or_agent",
      });
      expect(operation.tags).toContain("chat-channels");
    }

    const create = spec.paths["/api/companies/{companyId}/chat-endpoints"].post;
    expect(create.responses["201"]).toBeDefined();
    expect(create.requestBody.content["application/json"].schema).toMatchObject(
      {
        type: "object",
        additionalProperties: false,
        properties: {
          provider: {
            type: "string",
            enum: ["slack", "github", "discord", "microsoft-teams", "telegram", "speko", "imessage-photon"],
          },
          assignedAgentId: { type: "string", format: "uuid" },
        },
        required: ["provider", "assignedAgentId"],
      },
    );

    const endpointResponse =
      spec.paths["/api/chat-endpoints/{endpointId}"].get.responses["200"]
        .content["application/json"].schema;
    expect(endpointResponse).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        assignedAgentId: { type: "string", format: "uuid" },
        status: {
          type: "string",
          enum: [
            "draft",
            "verifying",
            "active",
            "paused",
            "attention",
            "revoked",
            "archived",
          ],
        },
        capabilities: { type: "object", additionalProperties: false },
        setup: { type: "object", additionalProperties: false },
      },
    });
    expect(JSON.stringify(endpointResponse)).not.toContain('"credentials":');
    expect(JSON.stringify(endpointResponse)).not.toContain("privateKey");
    expect(JSON.stringify(endpointResponse)).not.toContain("signingSecret");
    expect(
      endpointResponse.properties.setup.properties.callbacksNeedUpdate,
    ).toEqual({ type: "boolean" });
    expect(
      endpointResponse.properties.setup.properties.callbackSurfaces.properties
        .events.properties.status.enum,
    ).toEqual(["current", "stale", "unverified"]);

    const setup = spec.paths["/api/chat-endpoints/{endpointId}/setup"].post;
    const setupResponse = setup.responses["200"].content["application/json"].schema;
    expect((setupResponse.oneOf ?? setupResponse.anyOf)[1].properties.requiredUserAction.properties.kind.enum).toEqual(["enter_credentials"]);
    expect(setup.description).toContain("without changing credentials");
    expect(
      setup.requestBody.content["application/json"].schema.properties.action
        .enum,
    ).toEqual([
      "configure",
      "verify",
      "pause",
      "resume",
      "reconnect",
      "remove",
    ]);
    expect(setup.description).toContain(
      "Discord: `applicationId`, `guildId`, `botToken`",
    );
    expect(setup.responses["409"]).toBeDefined();
    expect(setup.responses["422"]).toBeDefined();
    expect(setup.responses["502"]).toBeDefined();
    expect(setup.responses["503"]).toBeDefined();

    const photon = spec.paths["/api/chat-endpoints/{endpointId}/photon/inspect"].post;
    expect(photon.requestBody.content["application/json"].schema.required).toEqual([
      "projectId", "projectSecret",
    ]);
    const photonResponse = photon.responses["200"].content["application/json"].schema;
    expect(photonResponse.properties.allocation.enum).toEqual(["dedicated", "shared"]);
    expect(photonResponse.properties.lines.items.additionalProperties).toBe(false);
    expect(JSON.stringify(photonResponse)).not.toMatch(/projectSecret|token/);
    expect(photon.responses["422"]).toBeDefined();
    expect(photon.responses["429"]).toBeDefined();
    expect(photon.responses["502"]).toBeDefined();
    expect(photon.responses["503"]).toBeDefined();

    const setupSecret =
      spec.paths["/api/chat-endpoints/{endpointId}/setup-secret"].post;
    const secretHandoff = setupSecret.responses["200"].content["application/json"].schema;
    expect(secretHandoff.properties.requiredUserAction.properties.kind.enum).toEqual(["enter_credentials"]);
    expect(secretHandoff.properties).not.toHaveProperty("webhookSecret");
    expect(setupSecret.description).toContain("without rotating or reading");
    expect(
      setupSecret.responses["201"].content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["webhookSecret", "credentialRotationId"],
    });
    expect(setupSecret.responses["409"]).toBeDefined();
    expect(setupSecret.responses["422"]).toBeDefined();

    const resolveAction =
      spec.paths["/api/chat-endpoints/{endpointId}/actions/{actionId}/resolve"]
        .post;
    expect(
      resolveAction.requestBody.content["application/json"].schema.properties
        .action.enum,
    ).toEqual(["mark_delivered", "retry_anyway", "cancel"]);
    expect(resolveAction.responses["409"]).toBeDefined();
    expect(resolveAction.responses["422"]).toBeDefined();

    const activity =
      spec.paths["/api/chat-endpoints/{endpointId}/activity"].get.responses[
        "200"
      ].content["application/json"].schema.oneOf[0].items;
    expect(activity.properties.actionType.enum).toEqual([
      "slash_task_start",
      "provider_effect",
      "github_webhook_ingress",
      "slack_session_sync",
      "slack_session_stop",
    ]);
    const fileTransfer = activity.properties.fileTransfer;
    expect(fileTransfer).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["provider", "phase", "filename", "version"],
      properties: {
        provider: { type: "string", enum: ["microsoft-teams"] },
        version: { type: "integer", minimum: 0, exclusiveMinimum: true },
      },
    });
    expect(Object.keys(fileTransfer.properties).sort()).toEqual([
      "expiresAt",
      "filename",
      "phase",
      "provider",
      "version",
    ]);
    expect(fileTransfer.properties.phase.enum).toHaveLength(15);
    const boardSend =
      spec.paths[
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications"
      ].post;
    expect(boardSend.responses["409"]).toBeDefined();
    expect(boardSend.responses["422"]).toBeDefined();
    expect(boardSend.description).toContain(
      "chat_board_send_attachments_already_bound",
    );
    expect(boardSend.description).toContain(
      "Other errors do not establish non-delivery",
    );
    const batchStatus =
      spec.paths[
        "/api/chat-endpoints/{endpointId}/conversations/{conversationId}/publications/{publicationId}/status"
      ].get.responses["200"].content["application/json"].schema;
    expect(batchStatus.required).toEqual(
      expect.arrayContaining([
        "publication",
        "parts",
        "total",
        "published",
        "awaitingConsent",
        "declined",
        "expired",
        "cancelled",
        "settled",
        "canDismiss",
      ]),
    );
    expect(batchStatus.properties.parts.items.properties.fileTransfer).toEqual(
      fileTransfer,
    );
    expect(batchStatus.properties.publication.properties.state.enum).toContain(
      "awaiting_consent",
    );
    const resolvePublication =
      spec.paths[
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/resolve"
      ].post.requestBody.content["application/json"].schema;
    expect(resolvePublication.properties.fileTransfer).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["phase", "version"],
      properties: {
        phase: { enum: fileTransfer.properties.phase.enum },
        version: { type: "integer", minimum: 0, exclusiveMinimum: true },
      },
    });
    expect(JSON.stringify(batchStatus)).not.toMatch(
      /uploadUrl|privateState|tokenSha256|credentialFingerprint/,
    );

    const replaceResources =
      spec.paths["/api/chat-endpoints/{endpointId}/resources"].put;
    expect(
      replaceResources.requestBody.content["application/json"].schema,
    ).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["resources"],
    });
    expect(replaceResources.responses["409"]).toBeDefined();
    expect(replaceResources.responses["422"]).toBeDefined();

    expect(
      spec.paths[
        "/api/chat-endpoints/{endpointId}/principals/{principalId}/link"
      ].delete.responses["204"],
    ).toBeDefined();
    expect(
      spec.paths[
        "/api/chat-endpoints/{endpointId}/deliveries/{deliveryId}/replay"
      ].post.responses["204"],
    ).toBeDefined();
    expect(
      spec.paths[
        "/api/chat-endpoints/{endpointId}/publications/{publicationId}/replay"
      ].post.responses["204"],
    ).toBeDefined();

    const endpointScopedOperations = operations.filter(
      ([, routePath]) =>
        routePath.includes("{endpointId}") ||
        routePath === "/api/issues/{issueId}/chat-binding",
    );
    for (const [method, routePath] of endpointScopedOperations) {
      expect(
        spec.paths[routePath][method].responses["404"],
        `${method.toUpperCase()} ${routePath} preserves the non-member 404 boundary`,
      ).toBeDefined();
    }

    expect(
      spec.paths["/api/chat-webhooks/{publicId}/{provider}"],
    ).toBeUndefined();
  });

  it("documents session-bound voice authority without durable credentials", () => {
    const {spec} = loadSpecRoutes();
    const start = spec.paths["/api/companies/{companyId}/voice-sessions"].post;
    expect(start.security).toEqual([{BoardSessionAuth: []}]);
    expect(start["x-paperclip-authorization"]).toEqual({actor: "board", sessionBound: true});
    expect(start.requestBody.content["application/json"].schema.required).toEqual(expect.arrayContaining(["endpointId", "idempotencyKey"]));
    expect(start.responses["201"]).toBeDefined();
    expect(JSON.stringify(start.responses)).not.toContain("signingSecret");
    expect(spec.paths["/api/voice-webhooks/{publicId}/tools"]).toBeUndefined();
    expect(spec.paths["/api/voice-webhooks/{publicId}/events"]).toBeUndefined();
    const decision=spec.paths["/api/companies/{companyId}/voice-phone/{endpointId}/incoming/{callId}"].post;
    expect(decision.requestBody.content["application/json"].schema.required).toEqual(expect.arrayContaining(["approve", "approvalCode"]));
  });

  it("documents board-only prompt injection settings and fixed-sample testing", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/prompt-injection-prevention";
    for (const [method, suffix] of [["get", ""], ["put", ""], ["get", "/models"], ["post", "/test"]]) {
      expect(spec.paths[base + suffix][method]["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(spec.paths[base + suffix][method].security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    }
    expect(spec.paths[base].put.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: ["enabled", "connectionId", "grantId", "model"],
    });
    expect(spec.paths[base + "/test"].post.requestBody.content["application/json"].schema).toMatchObject({
      type: "object", additionalProperties: false, properties: {},
    });
  });

  it("documents Tailscale management as instance-admin operations without credential responses", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/tailscale-connections";
    for (const [path, method] of [[base, "get"], [base, "post"], [base + "/{connectionId}", "delete"],
      [base + "/{connectionId}/device-login", "post"],
      [base + "/{connectionId}/devices", "get"], [base + "/{connectionId}/pairing", "post"], ["/api/tools/oauth/tailscale/callback", "get"]]) {
      const operation = spec.paths[path]?.[method];
      expect(operation).toBeDefined();
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board", instanceAdmin: true });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["403"]).toBeDefined();
    }
    const connection = spec.paths[base].get.responses["200"].content["application/json"].schema.items;
    expect(Object.keys(connection.properties).sort()).toEqual(["companyId", "id", "name", "status"]);
    expect(connection.additionalProperties).toBe(false);
    expect(connection.properties.status.enum).toEqual(["pending", "authorizing", "connecting", "connected", "disconnected", "expired", "error"]);
    const start = spec.paths[base].post;
    expect(start.requestBody.content["application/json"].schema).toMatchObject({ additionalProperties: false,
      properties: { name: { minLength: 1, maxLength: 100 }, connectionId: { format: "uuid" } } });
    expect(start.requestBody.content["application/json"].schema.required ?? []).toEqual([]);
    const session = start.responses["201"].content["application/json"].schema;
    expect(session.required).toEqual(["connection", "expiresAt"]);
    expect(Object.keys(session.properties).sort()).toEqual(["authorizationUrl", "connection", "expiresAt", "needsApproval"]);
    expect(session.properties.expiresAt).toMatchObject({ type: "string", format: "date-time", nullable: true });
    expect(session.properties.authorizationUrl).toMatchObject({ type: "string", format: "uri" });
    expect(session.properties.needsApproval).toEqual({ type: "boolean" });
    expect(session.additionalProperties).toBe(false);
    const progress = spec.paths[base + "/{connectionId}/device-login"].post;
    expect(progress.responses["200"].content["application/json"].schema).toEqual(session);
    expect(progress.requestBody).toBeUndefined();
    for (const response of [start.responses["201"], progress.responses["200"]]) {
      expect(response.headers).toMatchObject({
        "Cache-Control": { schema: { enum: ["no-store"] } },
        "Referrer-Policy": { schema: { enum: ["no-referrer"] } },
      });
    }
    const pairing = spec.paths[base + "/{connectionId}/pairing"].post;
    expect(pairing.requestBody.content["application/json"].schema).toMatchObject({ additionalProperties: false, required: ["deviceId"],
      properties: { deviceId: { minLength: 1, maxLength: 256 }, port: { minimum: 1, maximum: 65535 } } });
    expect(Object.keys(pairing.responses["200"].content["application/json"].schema.properties).sort()).toEqual(["command", "privateKeySecretId", "publicKey"]);
    const callback = spec.paths["/api/tools/oauth/tailscale/callback"].get;
    expect(callback.responses["303"].headers).toMatchObject({ Location: { schema: { type: "string" } }, "Cache-Control": { schema: { enum: ["no-store"] } } });
    expect(callback.parameters).toContainEqual(expect.objectContaining({ in: "query", name: "state", required: true, schema: expect.objectContaining({ maxLength: 128 }) }));
  });

  it("documents board-owned onboarding chat and visible welcome operations", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/chats/{agentRef}/onboarding";
    for (const path of [base, `${base}/greeting`]) {
      const operation = spec.paths[path]?.post;
      expect(operation).toBeDefined();
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["200"]).toBeDefined();
      expect(operation.responses["403"]).toBeDefined();
      expect(operation.responses["404"]).toBeDefined();
    }
    expect(spec.paths[`${base}/greeting`].post.responses["200"].content["application/json"].schema)
      .toMatchObject({
        type: "object",
        required: ["started", "runId"],
        properties: { started: { type: "boolean" }, runId: { type: "string", nullable: true } },
      });
  });

  it("documents bounded bulk keyed document reads for native discovery", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/companies/{companyId}/issue-documents"].get;
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ in: "query", name: "key", required: true }),
      expect.objectContaining({ in: "query", name: "issueIds", required: true, schema: expect.objectContaining({ type: "string", maxLength: 8000 }) }),
      expect.objectContaining({ in: "query", name: "includeBody", required: false, schema: expect.objectContaining({ enum: ["true", "false"] }) }),
    ]));
    expect(operation.responses["413"]).toBeDefined();
    expect(operation.description).toContain("save_api_response");
  });

  it("covers the mounted server routes exactly", () => {
    const {
      routes: actualRoutes,
      excludedRoutes,
      unknownRouteFiles,
    } = loadActualRoutes();
    const { routes: specRoutes } = loadSpecRoutes();

    const missingInSpec = [...actualRoutes]
      .filter((route) => !specRoutes.has(route))
      .sort();
    const extraInSpec = [...specRoutes]
      .filter(
        (route) =>
          !actualRoutes.has(route) && !specOnlyContractFirstRoutes.has(route),
      )
      .sort();

    expect({
      unknownRouteFiles,
      missingInSpec,
      extraInSpec,
      excludedRoutes: [...excludedRoutes].sort(),
    }).toEqual({
      unknownRouteFiles: [],
      missingInSpec: [],
      extraInSpec: [],
      excludedRoutes: [...explicitOpenApiOperationCoverageExclusions].sort(),
    });
  });

  it("documents agent permission grants as Board-only with a strict request", () => {
    const operation = loadSpecRoutes().spec.paths["/api/agents/{id}/permission-grants"].patch;
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(operation.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: ["permissionKey", "enabled"],
      properties: { enabled: { type: "boolean" }, permissionKey: { enum: expect.arrayContaining(["commentary:view"]) } },
    });
  });

  it("documents additive project access as board-only with a strict request", () => {
    const { spec } = loadSpecRoutes();
    const path = spec.paths["/api/agents/{id}/project-access"];
    for (const operation of [path.get, path.post]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["200"].content["application/json"].schema.required).toEqual(["projectIds", "canManage"]);
    }
    expect(path.post.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: ["projectIds"],
      properties: { projectIds: { type: "array", items: { type: "string", format: "uuid" } } },
    });
    expect(path.post.responses["409"]).toBeDefined();
  });

  it("documents the authenticated personal primary-agent contract", () => {
    const { spec } = loadSpecRoutes();
    const path = spec.paths["/api/companies/{companyId}/primary-agent/me"];
    for (const operation of [path.get, path.put]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["200"].content["application/json"].schema.required).toEqual([
        "companyId", "userId", "primaryAgentId", "initialized",
      ]);
    }
    expect(path.put.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false,
      required: ["primaryAgentId"],
      properties: { primaryAgentId: { type: "string", format: "uuid" } },
    });
    expect(path.put.responses["422"]).toBeDefined();
  });

  it("documents Muse operator management separately from receiver credentials", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/agents/{agentId}/muse-binding";
    const operations = [
      ["get", "/api/companies/{companyId}/muse-invitations"],
      ["post", "/api/companies/{companyId}/muse-invitations"],
      ["get", base], ["post", base], ["post", `${base}/verify`],
      ["post", `${base}/revoke`], ["post", `${base}/attest-stop`],
      ["post", `${base}/attest-detector-cleanup`],
      ["get", `${base}/qualification`], ["post", `${base}/qualification`], ["delete", `${base}/qualification`],
    ];
    for (const [method, routePath] of operations) {
      const operation = spec.paths[routePath][method];
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
      expect(operation.responses["403"]).toBeDefined();
    }
    expect(spec.paths[base].post.responses["201"]).toBeDefined();
    const pickup = spec.paths[`${base}/pickup`];
    const reconcileReads = spec.paths[`${base}/reconcile-reads`].post;
    for (const operation of [pickup.get, pickup.post, reconcileReads]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board", sessionBound: true });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }]);
      expect(operation.responses["409"]).toBeDefined();
    }
    const [task, message] = pickup.post.requestBody.content["application/json"].schema.oneOf;
    expect(task.required).toContain("confirm");
    expect(task.properties.expectedChat).toBeUndefined();
    expect(message.required).toEqual(expect.arrayContaining(["kind", "expectedChat", "confirm"]));
    expect(message.properties.expectedChat.required).toEqual(expect.arrayContaining(["commentId", "digest"]));
    expect(reconcileReads.requestBody.content["application/json"].schema).toMatchObject({
      additionalProperties: false, required: expect.arrayContaining(["boundary", "expectedRevision", "reviewId", "confirm"]),
    });
    expect(reconcileReads.responses["204"]).toBeDefined();
    expect(spec.paths[base].post.responses["201"].content["application/json"].schema.properties.assetVersion.enum)
      .toEqual([MUSE_ASSET_VERSION, MUSE_TASK_ACCESS_ASSET_VERSION]);
    expect(spec.paths[base].post.requestBody.content["application/json"].schema.oneOf)
      .toContainEqual(expect.objectContaining({ required: expect.arrayContaining(["freshSetup", "confirm"]) }));
    expect(spec.paths[`${base}/revoke`].post.responses["204"]).toBeDefined();
    expect(spec.paths[`${base}/qualification`].delete.responses["204"]).toBeDefined();
    expect(spec.paths[`${base}/qualification`].get.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "bindingId", in: "query", required: true }),
      expect.objectContaining({ name: "qualificationId", in: "query", required: true }),
    ]));
    for (const route of MUSE_PUBLIC_ROUTES) expect(spec.paths[route.path]).toBeUndefined();
  });

  it("documents operator-only Duet setup and the binding required for disconnection", () => {
    const { spec } = loadSpecRoutes();
    const invitation = spec.paths["/api/companies/{companyId}/duet-invitations"];
    const binding = spec.paths["/api/companies/{companyId}/agents/{agentId}/duet-binding"];
    for (const method of [invitation.get, invitation.post, binding.get, binding.post, binding.delete]) {
      expect(method["x-paperclip-authorization"]).toEqual({ actor: "board" });
    }
    expect(invitation.post.requestBody.content["application/json"].schema.required).toContain("name");
    const response = binding.get.responses["200"].content["application/json"].schema;
    expect(response.properties.binding.properties.pairingOperatorId).toMatchObject({ type: "string" });
    expect(response.properties.binding.required).not.toContain("pairingOperatorId");
    expect(binding.delete.requestBody.content["application/json"].schema.required).toContain("bindingId");
  });

  it("documents operator Dot invitations and current pairing and event-test fields", () => {
    const { spec } = loadSpecRoutes();
    const invitations = spec.paths["/api/companies/{companyId}/dot-invitations"];
    for (const operation of [invitations.get, invitations.post]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.responses["200"]).toBeDefined();
    }
    expect(invitations.post.requestBody.content["application/json"].schema.additionalProperties).toBe(false);
    const base = "/api/companies/{companyId}/agents/{agentId}/dot-binding";
    const state = spec.paths[base].get.responses["200"].content["application/json"].schema;
    expect(state.properties.binding.properties.pairingOperatorId).toMatchObject({ type: "string" });
    expect(state.properties.binding.required).not.toContain("pairingOperatorId");
    expect(state.properties.binding.properties.setupVerification).toMatchObject({ type: "string", enum: ["available", "operator_required", "reconnect"] });
    expect(state.properties.binding.required).not.toContain("setupVerification");
    expect(state.properties.binding.properties.subscriptionRenewalOperatorId).toMatchObject({ type: "string" });
    expect(state.properties.binding.required).not.toContain("subscriptionRenewalOperatorId");
    expect(spec.paths[base].post.requestBody.content["application/json"].schema.properties.replaceBindingId).toMatchObject({ type: "string", format: "uuid" });
    expect(spec.paths[base + "/event-test"].post.requestBody.content["application/json"].schema.properties.bindingId).toMatchObject({ type: "string", format: "uuid" });
    const disconnect = spec.paths[base].delete;
    expect(disconnect.parameters).toContainEqual(expect.objectContaining({
      name: "expectedBindingId", in: "query", required: false, schema: expect.objectContaining({ type: "string", format: "uuid" }),
    }));
    expect(disconnect.responses["409"]).toBeDefined();
  });

  it("documents project environment compatibility and creation selection", () => {
    const { spec } = loadSpecRoutes();
    const operation = spec.paths["/api/companies/{companyId}/project-environments"].get;
    expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    expect(operation.responses["403"]).toBeDefined();
    expect(operation.responses["200"].content["application/json"].schema.properties).toHaveProperty("defaultEnvironmentId");
    const creation = spec.paths["/api/companies/{companyId}/projects"].post;
    expect(creation.requestBody.content["application/json"].schema.properties.environmentId).toMatchObject({ type: "string", format: "uuid" });
    expect(creation.requestBody.content["application/json"].schema.properties.expectedStorageProviderPluginId).toMatchObject({ type: "string", nullable: true });
  });

  it("documents board-only repository discovery and selection", () => {
    const { spec } = loadSpecRoutes();
    const discovery = spec.paths["/api/companies/{companyId}/project-repositories"].get;
    const replacement = spec.paths["/api/projects/{id}/repositories"].put;
    for (const operation of [discovery, replacement]) {
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: "board" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    }
    expect(replacement.requestBody.content["application/json"].schema.required).toContain("repositoryIds");
    expect(replacement.responses["422"]).toBeDefined();
  });

  it("documents delegated GitHub setup with human identity confirmation and compatible owner-aware registration", () => {
    const { spec } = loadSpecRoutes();
    for (const [suffix, method] of [["draft", "put"], ["setup", "post"], ["identity/start", "post"], ["identity/confirm", "post"]]) {
      const operation = spec.paths[`/api/chat-endpoints/{endpointId}/github/${suffix}`][method];
      expect(operation["x-paperclip-authorization"]).toEqual({ actor: suffix === "identity/confirm" ? "board" : "board_or_agent" });
      expect(operation.security).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }, ...(suffix === "identity/confirm" ? [] : [{ AgentBearerAuth: [] }])]);
    }
    const registration = spec.paths["/api/chat-endpoints/{endpointId}/github/registration"].post;
    const input = registration.requestBody.content["application/json"].schema;
    expect(input.properties.ownerType.enum).toEqual(["personal", "organization"]);
    expect(input.required).not.toContain("ownerType");
    const response = registration.responses["200"].content["application/json"].schema;
    expect(response.oneOf ?? response.anyOf).toHaveLength(2);
    const appImport = spec.paths["/api/chat-endpoints/{endpointId}/github/app"].post;
    expect(appImport.description).toContain("Only a human session");
    const appImportResponse = appImport.responses["200"].content["application/json"].schema;
    expect(appImportResponse.oneOf ?? appImportResponse.anyOf).toHaveLength(2);
  });

  it("documents GitHub recovery, draft receipts, paged repositories and old review lookups", () => {
    const { spec } = loadSpecRoutes();
    const root = "/api/chat-endpoints/{endpointId}/github/";
    const setup = spec.paths[root + "setup"].post.responses["200"].content["application/json"].schema;
    expect(setup.properties.restartableRegistrationId.format).toBe("uuid");
    const restart = spec.paths[root + "registration/restart"].post;
    expect(restart["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    const restartInput = restart.requestBody.content["application/json"].schema;
    expect(restartInput.required).toEqual(expect.arrayContaining(["registrationId", "appNotCreated"]));
    expect(restartInput.properties.appNotCreated.enum ?? [restartInput.properties.appNotCreated.const]).toEqual([true]);
    const receipt = spec.paths[root + "draft"].put.responses["200"].content["application/json"].schema;
    expect(receipt.required).toEqual(["saved"]);
    expect(receipt.properties).not.toHaveProperty("state");
    const appInput = spec.paths[root + "app"].post.requestBody.content["application/json"].schema;
    const app = (appInput.oneOf ?? appInput.anyOf).find((variant: { properties?: { appId?: unknown } }) => variant.properties?.appId);
    expect(app.properties.clientId).toBeDefined();
    expect(app.properties.clientSecret).toBeDefined();
    expect(app.required).not.toContain("clientId");
    const page = spec.paths[root + "repositories"].get;
    expect(page.parameters.map((param: { name: string }) => param.name)).toEqual(expect.arrayContaining(["endpointId", "offset", "limit", "search"]));
    expect(page.responses["200"].content["application/json"].schema.properties).toHaveProperty("totalCount");
    expect(spec.paths[root + "repositories/access"].put["x-paperclip-authorization"]).toEqual({ actor: "board_or_agent" });
    const review = spec.paths[root + "reviews/{reviewId}"].get;
    expect(review.parameters.map((param: { name: string }) => param.name)).toEqual(["endpointId", "reviewId"]);
    expect(review.responses["404"]).toBeDefined();
  });

  it("documents auth and reviewed response-code invariants", () => {
    const { spec } = loadSpecRoutes();

    expect(spec.paths["/api/openapi.json"].get.security).toEqual([
      { BoardSessionAuth: [] },
      { BoardApiKeyAuth: [] },
      { AgentBearerAuth: [] },
    ]);
    expect(spec.paths["/api/openapi.json"].get["x-paperclip-authorization"]).toEqual({
      actor: "board_or_agent",
    });
    expect(
      spec.paths["/runtime-tools/github/credentials"].post.security,
    ).toEqual([{ RuntimeToolsBearerAuth: [] }]);
    expect(spec.paths["/api/plugins/install"].post.security).toEqual([
      { BoardSessionAuth: [] },
      { BoardApiKeyAuth: [] },
    ]);
    expect(
      spec.paths["/api/plugins/install"].post["x-paperclip-authorization"],
    ).toEqual({
      actor: "board",
      instanceAdmin: true,
    });
    expect(
      spec.paths["/api/execution-workspaces/{id}/reconcile-branch"].post
        .security,
    ).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(
      spec.paths["/api/execution-workspaces/{id}/reconcile-branch"].post[
        "x-paperclip-authorization"
      ],
    ).toEqual({
      actor: "board",
    });
    expect(
      spec.paths["/api/companies/{companyId}/cost-events"].post.responses[
        "201"
      ],
    ).toBeDefined();
    expect(
      spec.paths["/api/companies/{companyId}/cost-events"].post.responses[
        "403"
      ],
    ).toBeDefined();
    expect(
      spec.paths["/api/companies/{companyId}/managed-agent-profiles"].post
        .security,
    ).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    expect(
      spec.paths["/api/companies/{companyId}/remote-agent-profiles"].get
        .security,
    ).toEqual([{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }]);
    const remoteAgentProfileBody =
      spec.paths["/api/companies/{companyId}/remote-agent-profiles"].post
        .requestBody.content["application/json"].schema;
    expect(remoteAgentProfileBody.properties.service).toMatchObject({
      type: "string",
      enum: ["aws_bedrock_agentcore_harness"],
    });
    expect(
      remoteAgentProfileBody.properties.credentialSecretId,
    ).toBeUndefined();
    expect(
      spec.paths["/api/instance/database-backups"].post.responses["201"],
    ).toBeDefined();
    expect(
      spec.paths["/api/invites/{token}/accept"].post.responses["202"],
    ).toBeDefined();
    expect(
      spec.paths["/api/board-api-keys"].post.responses["201"],
    ).toBeDefined();
    expect(
      spec.paths["/api/companies/import"].post.responses["202"],
    ).toBeDefined();
    expect(
      spec.paths["/api/routines/{id}/run"].post.responses["422"],
    ).toBeDefined();
  });

  it("publishes the Claude browser-code grammar and strict setup-token response shapes", () => {
    const { spec } = loadSpecRoutes();
    const base = "/api/companies/{companyId}/setup-token-login-sessions";

    // The submitted browser code carries the bounded printable-ASCII grammar.
    const codeBody =
      spec.paths[`${base}/{sessionId}/code`].post.requestBody.content[
        "application/json"
      ].schema;
    const browserCode = codeBody.properties.browserCode;
    expect(browserCode.minLength).toBe(1);
    expect(browserCode.maxLength).toBe(512);
    expect(typeof browserCode.pattern).toBe("string");
    expect(browserCode.pattern.length).toBeGreaterThan(0);

    // Every Claude request object forbids an unknown property.
    const startBody =
      spec.paths[base].post.requestBody.content["application/json"].schema;
    expect(startBody.additionalProperties).toBe(false);
    expect(codeBody.additionalProperties).toBe(false);

    // The four contract-first routes carry typed strict response schemas.
    const responseSchemas: Record<string, Record<string, unknown>> = {
      start:
        spec.paths[base].post.responses["201"].content["application/json"]
          .schema,
      status:
        spec.paths[`${base}/{sessionId}`].get.responses["200"].content[
          "application/json"
        ].schema,
      prompt:
        spec.paths[`${base}/{sessionId}/prompt`].get.responses["200"].content[
          "application/json"
        ].schema,
      code: spec.paths[`${base}/{sessionId}/code`].post.responses["200"]
        .content["application/json"].schema,
    };
    const forbiddenProperties = ["token", "accountId", "leaseId"];
    for (const [name, schema] of Object.entries(responseSchemas)) {
      expect(schema.type, `${name} response is a typed object`).toBe("object");
      expect(schema.additionalProperties, `${name} response is strict`).toBe(
        false,
      );
      const properties = (schema.properties ?? {}) as Record<string, unknown>;
      expect(
        Object.keys(properties).length,
        `${name} response lists properties`,
      ).toBeGreaterThan(0);
      for (const forbidden of forbiddenProperties) {
        expect(
          properties[forbidden],
          `${name} response hides ${forbidden}`,
        ).toBeUndefined();
      }
      // No property name looks like a raw prompt secret or a token.
      for (const property of Object.keys(properties)) {
        expect(
          /token|secret|accountId|leaseId/i.test(property),
          `${name}.${property} is not secret-adjacent`,
        ).toBe(false);
      }
    }

    // The status and code routes share the public response; it hides the prompt.
    expect(responseSchemas.status.properties).toEqual(
      responseSchemas.code.properties,
    );
    expect(
      (responseSchemas.status.properties as Record<string, unknown>).prompt,
    ).toBeUndefined();
    // The owner start response adds the panel mode and the one-time prompt.
    expect(
      (responseSchemas.start.properties as Record<string, unknown>).panelMode,
    ).toBeDefined();
    expect(
      (responseSchemas.start.properties as Record<string, unknown>).prompt,
    ).toBeDefined();
    const activeSchema = spec.paths[`${base}/active`].get.responses["200"].content["application/json"].schema;
    expect(activeSchema.properties.agentId).toMatchObject({ type: "string", format: "uuid" });
    expect(activeSchema.required ?? []).not.toContain("agentId");
    expect((responseSchemas.status.properties as Record<string, unknown>).agentId).toBeUndefined();
    // The prompt route returns the authorization URL and the optional transport
    // advisory. The advisory is present on a non-confidential transport, so the
    // client can show a non-blocking disclaimer.
    expect(
      Object.keys(responseSchemas.prompt.properties as Record<string, unknown>),
    ).toEqual(["authorizationUrl", "transportAdvisory"]);
  });

  it("documents the 404 non-member gate on the Claude setup-token cancel route", () => {
    const { spec } = loadSpecRoutes();
    const cancel =
      spec.paths[
        "/api/companies/{companyId}/setup-token-login-sessions/{sessionId}/cancel"
      ].post;
    // The 404 is reachable at run time. The company-access gate returns a fixed
    // 404 for a non-member before the cancel logic runs, so the spec declares
    // it. The idempotent cancel still returns 200 for an owner-scoped missing,
    // terminal, or foreign session id.
    const codes = Object.keys(cancel.responses).sort();
    expect(codes).toEqual(["200", "401", "403", "404"]);
  });
});


describe("heartbeat run ID OpenAPI contract", () => {
  it("publishes the runtime UUID constraint and 400 response on all agent-router run endpoints", async () => {
    const response = await request(createApp()).get("/api/openapi.json");
    expect(response.status).toBe(200);
    const paths = response.body.paths;
    let checked = 0;
    for (const [path, operations] of Object.entries(paths)) {
      if (!path.startsWith("/api/heartbeat-runs/{runId}") || path.endsWith("/issues")) continue;
      for (const operation of Object.values(operations as Record<string, any>)) {
        const parameter = operation.parameters.find((param: { name: string }) => param.name === "runId");
        expect(parameter.schema.pattern).toEqual(expect.any(String));
        const pattern = new RegExp(parameter.schema.pattern);
        for (const id of [
          "aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa",
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          "AAAAAAAA-AAAA-5AAA-BAAA-AAAAAAAAAAAA",
        ]) expect(pattern.test(id), id).toBe(true);
        for (const id of [
          "undefined", "not-a-uuid", " aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa ",
          "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa", "aaaaaaaa-aaaa-4aaa-0aaa-aaaaaaaaaaaa",
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n",
        ]) expect(pattern.test(id), JSON.stringify(id)).toBe(false);
        expect(operation.responses["400"]).toBeDefined();
        checked++;
      }
    }
    expect(checked).toBe(12);
  });
});


it("documents explicit owner removals in the timeline response event enum", () => {
  const spec = buildOpenApiSpec() as any;
  const schema = spec.paths["/api/companies/{companyId}/timeline"].get.responses["200"].content["application/json"].schema;
  expect(schema.properties.events.items.properties.kind.enum).toEqual([
    "created", "commented", "approved", "delegated", "assigned", "unassigned",
  ]);
});

  it("documents canonical saved-resource links in catalog team install responses", () => {
  const operation = buildOpenApiSpec().paths["/api/companies/{companyId}/teams/catalog/{catalogId}/install"].post;
  expect(operation.description).toContain("resourceLinks");
  const schema = operation.responses[201].content["application/json"].schema;
  expect(schema.required).toContain("resourceLinks");
  expect(schema.properties.resourceLinks.items.properties.kind.enum).toEqual(["agent", "project", "routine"]);
  expect(schema.properties.resourceLinks.items.required).toEqual(["kind", "id", "name", "href"]);
});

it("documents experimental routine templates and offer lifecycle endpoints with board-only human actions", () => {
  const spec = buildOpenApiSpec() as any;
  const boardSecurity = [{ BoardSessionAuth: [] }, { BoardApiKeyAuth: [] }];

  const listOp = spec.paths["/api/companies/{companyId}/routine-templates"].get;
  expect(listOp.description).toContain("enableInstallableRoutines");
  expect(listOp.parameters.map((p: { name: string }) => p.name)).toEqual(
    expect.arrayContaining(["companyId", "q", "category", "connection", "role"]),
  );

  expect(spec.paths["/api/companies/{companyId}/routine-templates/{ref}"].get.description).toContain(
    "enableInstallableRoutines",
  );
  expect(spec.paths["/api/companies/{companyId}/routine-templates/{ref}/install"].post.responses["201"]).toBeDefined();
  expect(spec.paths["/api/issues/{issueId}/routine-template-offers"].post.responses["201"]).toBeDefined();
  expect(spec.paths["/api/issues/{issueId}/routine-template-offers"].post.responses["200"]).toBeDefined();

  for (const path of [
    "/api/issues/{issueId}/routine-template-offers/{interactionId}/accept",
    "/api/issues/{issueId}/routine-template-offers/{interactionId}/decline",
    "/api/issues/{issueId}/routine-template-offers/{interactionId}/undo-decline",
  ]) {
    const op = spec.paths[path].post;
    expect(op.security).toEqual(boardSecurity);
    expect(op["x-paperclip-authorization"]).toEqual({ actor: "board" });
    expect(op.description).toContain("enableInstallableRoutines");
  }
});

it("documents runtimeConfig.aiConnection modes and hiring verification on POST /api/companies/{companyId}/agent-hires", () => {
  const operation = buildOpenApiSpec().paths["/api/companies/{companyId}/agent-hires"].post;
  expect(operation.description).toContain("runtimeConfig.aiConnection");
  expect(operation.description).toContain("shared");
  expect(operation.description).toContain("responsible_user");
  expect(operation.description).toContain("router");
  expect(operation.description).toContain("GET /api/companies/{companyId}/ai-connections");
  expect(operation.description).toContain("test-environment");
  expect(operation.description).toContain("lifecycleState");
  expect(operation.description).toContain("ready");

  const bodySchema = operation.requestBody.content["application/json"].schema;
  const aiConnectionSchema = bodySchema.properties.runtimeConfig.properties.aiConnection;
  expect(aiConnectionSchema.description).toContain("shared");
  expect(aiConnectionSchema.description).toContain("responsible_user");
  expect(aiConnectionSchema.description).toContain("router");

  const collectModeVariants = (node: any): any[] => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node.oneOf)) return node.oneOf.flatMap(collectModeVariants);
    if (node.properties?.mode?.enum?.length === 1) return [node];
    return [];
  };
  const byMode = new Map(
    collectModeVariants(aiConnectionSchema).map((variant) => [variant.properties.mode.enum[0], variant]),
  );
  expect(byMode.get("shared")?.description).toMatch(/single saved company/i);
  expect(byMode.get("responsible_user")?.description).toMatch(/personal default/i);
  expect(byMode.get("router")?.description).toMatch(/pool/i);
  expect(byMode.get("router")?.description).toMatch(/never.*single saved connection|not.*single saved connection/i);
});

describe("GET /api/openapi.json deployment-mode authentication", () => {
  it("requires an authenticated actor in authenticated mode while keeping local_trusted open", async () => {
    const buildModeApp = (
      deploymentMode: "local_trusted" | "authenticated",
      actorType?: "none" | "board" | "agent",
    ) => {
      const app = express();
      if (actorType) {
        app.use((req, _res, next) => {
          req.actor = { type: actorType } as typeof req.actor;
          next();
        });
      }
      app.use("/api", openApiRoutes({ deploymentMode }));
      app.use(errorHandler);
      return app;
    };

    await request(buildModeApp("local_trusted", "none"))
      .get("/api/openapi.json")
      .expect(200);

    await request(buildModeApp("authenticated"))
      .get("/api/openapi.json")
      .expect(401);

    await request(buildModeApp("authenticated", "none"))
      .get("/api/openapi.json")
      .expect(401);

    await request(buildModeApp("authenticated", "board"))
      .get("/api/openapi.json")
      .expect(200);

    await request(buildModeApp("authenticated", "agent"))
      .get("/api/openapi.json")
      .expect(200);
  });

  it("documents host-neutral /api/health contract fields in the OpenAPI schema", () => {
    const doc = buildOpenApiDocument() as {
      paths: Record<string, { get?: { responses?: Record<string, { content?: { "application/json"?: { schema?: { properties?: Record<string, unknown> } } } }> } }>;
    };
    const okProps = doc.paths["/api/health"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
    expect(okProps).toBeDefined();
    expect(okProps).toHaveProperty("availableHarnesses");
    expect(okProps).toHaveProperty("runtimeIdentity");
    expect(okProps).toHaveProperty("auth");
    expect(okProps).toHaveProperty("features");
    expect(okProps).toHaveProperty("connectorPolicy");
    const unavailableProps =
      doc.paths["/api/health"]?.get?.responses?.["503"]?.content?.["application/json"]?.schema?.properties;
    expect(unavailableProps).toHaveProperty("runtimeIdentity");
  });
});

it("tells agents to name the webhook key control the routine page shows", () => {
  // RoutineWebhookDialog.test.tsx proves that the dialog of a saved webhook shows this button.
  const description = buildOpenApiSpec().paths["/api/routines/{id}/triggers"].post.description as string;
  expect(description).toContain("then choose Replace key.");
  expect(description).not.toMatch(/Edit webhook|Generate new key|triggerSetup/);
});
